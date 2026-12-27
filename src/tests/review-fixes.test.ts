import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday, weekdayOf } from "../lib/dates.ts";
import { updateStatus } from "../repositories/appointment.repository.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { findDoctor, listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { createAdminClinicService } from "../services/admin/admin-clinic.service.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { newlyClosedDates, noticeNewlyClosedDays, previewHoursChange } from "../services/clinic/closure-notice.service.ts";
import { createDoctorService } from "../services/clinic/doctor.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createBotService } from "../services/whatsapp/bot.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

describe("patients are never left stranded", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const doctors = createDoctorService(notifications);
  const bot = createBotService(booking, notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const today = kolkataToday();
  let clinicId = "";
  let mehtaId = "";
  let counter = 0;
  const phone = () => `+9196${String(30000000 + ++counter)}`;
  const allWeek = (maxTokens = 60) => [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens }));
  const book = (visitDate: string, name: string, number = phone()) =>
    booking.book({ clinicId, doctorId: mehtaId, visitDate, name, phone: number, age: 30, source: "whatsapp", consent: true });
  const leaveNoticeFor = (appointmentId: string) =>
    collection("messages").countDocuments({ appointmentId, template: { $in: ["leave_notice", "leave_notice_pro"] } } as never);
  const owner = async () => auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
  const profile = (doctor: NonNullable<Awaited<ReturnType<typeof findDoctor>>>, isActive: boolean) => ({
    name: doctor.name,
    specialty: doctor.specialty ?? null,
    avgConsultMinutes: doctor.avgConsultMinutes,
    isActive,
  });

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    mehtaId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
    await replaceSchedules(mehtaId, allWeek());
  });
  after(async () => closeDatabase());

  test("a doctor cannot put themselves back on the roster; only the owner can", async () => {
    const doctor = await auth.requireStaff(`Bearer ${(await auth.login("doctor@cityclinic.test", "doctor12345")).token}`);
    const own = (await findDoctor(clinicId, doctor.doctorId!))!;
    // The owner took this doctor off the roster.
    await collection("doctors").updateOne({ _id: own.id } as never, { $set: { isActive: false } });
    await doctors.update(doctor, own.id, profile(own, true));
    assert.equal((await findDoctor(clinicId, own.id))!.isActive, false, "the owner's choice stands");
    await doctors.update(await owner(), own.id, profile(own, true));
    assert.equal((await findDoctor(clinicId, own.id))!.isActive, true, "the owner can put them back");
  });

  test("a patient in the doctor's room cannot cancel the visit on WhatsApp", async () => {
    const number = phone();
    const id = await book(today, "Room Patient", number);
    await updateStatus(id, "in_consultation", { startedAt: new Date().toISOString() }, "booked");
    const reply = await bot.handle(number.slice(1), "cancel", `wamid.${crypto.randomUUID()}`);
    assert.match(JSON.stringify(reply), /with the doctor right now/);
    const row = await collection<{ status: string }>("appointments").findOne({ _id: id } as never);
    assert.equal(row?.status, "in_consultation");
  });

  test("closing a booked day for the clinic tells the booked patients", async () => {
    const day = addDays(today, 4);
    const id = await book(day, "Holiday Patient");
    const before = (await findClinicById(clinicId))!;
    const after = { ...before, clinicHolidays: [...(before.clinicHolidays ?? []), { date: day, closed: true }] } as typeof before;
    assert.deepEqual(newlyClosedDates(before, after, today), [day]);
    const result = await noticeNewlyClosedDays(notifications, before, after);
    assert.equal(result.told, 1);
    assert.equal(await leaveNoticeFor(id), 1);
    assert.deepEqual(newlyClosedDates(after, after, today), [], "a day already closed is not announced again");
  });

  test("before the hours change, the owner sees which booked visits it touches", async () => {
    const day = addDays(today, 9);
    const at = (timeSlot: string, name: string) =>
      booking.book({ clinicId, doctorId: mehtaId, visitDate: day, name, phone: phone(), age: 30, source: "web", consent: true, timeSlot });
    await at("9:00 AM - 9:15 AM", "Early Patient");
    await at("11:00 AM - 11:15 AM", "Late Morning Patient");
    const before = (await findClinicById(clinicId))!;
    const names = async (holiday: object) =>
      (await previewHoursChange(before, { ...before, clinicHolidays: [{ date: day, ...holiday }] } as typeof before))
        .map((visit) => `${visit.patientName}:${visit.dayClosed}`);
    assert.deepEqual(await names({ closed: false, shifts: [{ openTime: "10:00", closeTime: "13:00" }] }), ["Early Patient:false"]);
    assert.deepEqual((await names({ closed: true })).sort(), ["Early Patient:true", "Late Morning Patient:true"]);
    assert.deepEqual(await names({ closed: false, open24Hours: true }), []);
  });

  test("a doctor with booked visits cannot be taken off the roster", async () => {
    await book(addDays(today, 6), "Roster Patient");
    const mehta = (await findDoctor(clinicId, mehtaId))!;
    await assert.rejects(doctors.update(await owner(), mehtaId, profile(mehta, false)), { statusCode: 409, message: /booked visit/ });
    // ClinicTurn support follows the same rule from the admin panel.
    const admin = { ...(await owner()), role: "superadmin" as const, clinicId: null };
    await assert.rejects(createAdminClinicService(doctors).updateDoctor(admin, clinicId, mehtaId, profile(mehta, false)), { statusCode: 409 });
  });

  test("dropping a working day from the hours tells the patients booked on it", async () => {
    const day = addDays(today, 8);
    const id = await book(day, "Hours Patient");
    const result = await doctors.saveSchedule(await owner(), mehtaId, allWeek().filter((row) => row.weekday !== weekdayOf(day)));
    assert.equal(result.patientsTold, 1);
    assert.equal(await leaveNoticeFor(id), 1);
    await replaceSchedules(mehtaId, allWeek());
  });

  test("support cannot give a clinic the shared ClinicTurn number", async () => {
    await updateClinic(clinicId, { plan: "pro" });
    const admin = { ...(await owner()), role: "superadmin" as const, clinicId: null };
    const adminService = createAdminClinicService(doctors);
    const base = { name: "City Clinic", address: null, phone: null, turnAlertAhead: 2 };
    const previous = process.env.WHATSAPP_PHONE_NUMBER_ID;
    process.env.WHATSAPP_PHONE_NUMBER_ID = "999000111";
    try {
      await assert.rejects(
        adminService.updateClinic(admin, clinicId, { ...base, whatsappChannelType: "dedicated", whatsappPhoneNumberId: "999000111" }),
        { statusCode: 409, message: /shared ClinicTurn/ },
      );
      await assert.rejects(
        adminService.updateClinic(admin, clinicId, { ...base, whatsappChannelType: "dedicated", whatsappPhoneNumberId: null }),
        { statusCode: 400, message: /Phone number ID/ },
      );
    } finally {
      process.env.WHATSAPP_PHONE_NUMBER_ID = previous;
    }
  });

  test("when a leave is taken back, the desk gets the patients to call", async () => {
    await updateClinic(clinicId, { plan: "pro" });
    const day = addDays(today, 10);
    await book(day, "Leave Back Patient");
    const boss = await owner();
    await doctors.addLeave(boss, mehtaId, day, "Conference");
    await doctors.deleteLeave(boss, mehtaId, day);
    const alert = await collection<{ title: string; body: string }>("inbox_items").findOne({ clinicId, title: { $regex: "is back on" } } as never);
    assert.ok(alert, "the desk is told");
    assert.match(alert!.body, /Leave Back Patient/);
  });

  test("a visit cannot be booked years ahead by a typo", async () => {
    await assert.rejects(book(addDays(today, 400), "Typo Year"), { statusCode: 400, message: /days ahead/ });
    assert.ok(await book(addDays(today, 90), "Follow-up In Three Months"), "a follow-up months out is fine");
  });

  test("a paused clinic's public queue does not show why it was paused", async () => {
    const queue = createQueueService(booking, notifications);
    await updateClinic(clinicId, { status: "suspended", statusReason: "Billing overdue" });
    try {
      await assert.rejects(queue.publicQueue("city-clinic", mehtaId, undefined), (error: Error) => {
        assert.doesNotMatch(error.message, /Billing/);
        return true;
      });
    } finally {
      await updateClinic(clinicId, { status: "active", statusReason: null });
    }
  });
});
