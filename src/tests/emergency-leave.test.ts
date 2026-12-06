import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday, weekdayOf } from "../lib/dates.ts";
import { autoClosePastAppointments, insertAppointment } from "../repositories/appointment.repository.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { deleteLeave, findDoctor, insertLeave, listDoctors, listSchedules, replaceSchedules, setDoctorDuty } from "../repositories/doctor.repository.ts";
import { insertPatient } from "../repositories/patient.repository.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createDoctorService } from "../services/clinic/doctor.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

describe("emergency doctor leave with patients booked", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const notifications = createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const doctors = createDoctorService(notifications);
  const queue = createQueueService(booking, notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const today = kolkataToday();
  let clinicId = "";
  let mehtaId = "";
  let shahId = "";
  let phone = 9822277000;
  const owner = async () => auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);

  /** One open visit for a new patient, straight in the database. */
  async function visit(doctorId: string, visitDate: string, tokenNo: number, status: "booked" | "arrived" | "in_consultation" = "booked") {
    phone += 1;
    const patientId = crypto.randomUUID();
    await insertPatient({
      id: patientId,
      clinicId,
      name: `Leave Patient ${tokenNo}`,
      phoneE164: `+91${phone}`,
      age: 30,
      guardianName: null,
      consentAt: new Date().toISOString(),
      consentVersion: "v1",
    });
    const id = crypto.randomUUID();
    await insertAppointment({ id, clinicId, doctorId, patientId, visitDate, tokenNo, source: "web", createdAt: new Date().toISOString() });
    if (status !== "booked") await collection("appointments").updateOne({ _id: id } as never, { $set: { status } } as never);
    return id;
  }
  const statusOf = async (id: string) => (await collection<{ status: string }>("appointments").findOne({ _id: id } as never))?.status;
  const openToday = async (doctorId: string) =>
    collection("appointments").countDocuments({ doctorId, visitDate: today, status: { $in: ["booked", "arrived", "in_consultation"] } } as never);

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    const list = await listDoctors(clinicId);
    mehtaId = list.find((row) => row.name.includes("Mehta"))!.id;
    shahId = list.find((row) => row.name.includes("Shah"))!.id;
    // Both doctors work all of today, so nothing here depends on the time the tests run.
    for (const id of [mehtaId, shahId]) {
      const rows = (await listSchedules(id)).filter((row) => row.weekday !== weekdayOf(today));
      await replaceSchedules(id, [...rows, { weekday: weekdayOf(today), startTime: "00:00", endTime: "23:59", maxTokens: 40 }]);
    }
    await collection("appointments").deleteMany({ doctorId: { $in: [mehtaId, shahId] } } as never);
  });
  after(async () => closeDatabase());

  test("before saving, the leave shows who is booked and which doctor can take today's patients", async () => {
    const boss = await owner();
    await visit(mehtaId, today, 1);
    await visit(mehtaId, today, 2, "arrived");
    await visit(mehtaId, addDays(today, 1), 1);
    const impact = await doctors.leaveImpact(boss, mehtaId, [today, addDays(today, 1), addDays(today, 2)]);
    assert.equal(impact.today, today);
    assert.deepEqual(impact.days.map((day) => day.visits.length), [2, 1, 0]);
    assert.ok(impact.takers.some((row) => row.id === shahId && row.free > 0));
    assert.ok(!impact.takers.some((row) => row.id === mehtaId));
  });

  test("moving today's patients first: each goes to the other doctor, and the leave notice only goes to later days", async () => {
    const boss = await owner();
    const moved = await queue.handoffDay(boss, mehtaId, shahId);
    assert.equal(moved.moved, 2);
    assert.deepEqual(moved.left, []);
    assert.equal(await openToday(mehtaId), 0);
    assert.equal(await openToday(shahId), 2);

    await setDoctorDuty(clinicId, mehtaId, true);
    const result = await doctors.addLeaves(boss, mehtaId, [today, addDays(today, 1)], "Emergency");
    assert.equal(result.sent, 1, "only tomorrow's booked patient is asked to pick another day");
    assert.equal(result.inClinic, 0);
    assert.equal((await findDoctor(clinicId, mehtaId))?.onDuty, false, "leave today takes the doctor off duty");
    await deleteLeave(mehtaId, today);
    await deleteLeave(mehtaId, addDays(today, 1));
    await setDoctorDuty(clinicId, mehtaId, true);
  });

  test("leave today without moving: booked patients get the notice, the one already at the clinic is left to the desk", async () => {
    const boss = await owner();
    await collection("appointments").deleteMany({ doctorId: { $in: [mehtaId, shahId] } } as never);
    const booked = await visit(mehtaId, today, 5);
    const waiting = await visit(mehtaId, today, 6, "arrived");
    const result = await doctors.addLeaves(boss, mehtaId, [today], null);
    assert.equal(result.sent, 1);
    assert.equal(result.inClinic, 1);
    const notices = await collection<{ appointmentId: string }>("messages").find({ template: "leave_notice", appointmentId: { $in: [booked, waiting] } } as never).toArray();
    assert.ok(!notices.some((row) => row.appointmentId === waiting), "no 'pick another day' message to someone sitting in the waiting room");
    const inbox = await collection<{ title: string; body: string }>("inbox_items").find({ clinicId, title: /on leave/ } as never).toArray();
    assert.ok(inbox.some((row) => /already at the clinic/.test(row.body)), "the desk is told who is already at the clinic");
    // The desk can still move the waiting patient afterwards.
    const later = await queue.handoffDay(boss, mehtaId, shahId);
    assert.equal(later.moved, 2);
    await deleteLeave(mehtaId, today);
    await setDoctorDuty(clinicId, mehtaId, true);
  });

  test("a booking left on a leave day closes as cancelled, not as a missed visit", async () => {
    const yesterday = addDays(today, -1);
    await insertLeave(mehtaId, yesterday, "Emergency");
    const onLeave = await visit(mehtaId, yesterday, 1);
    const missed = await visit(shahId, yesterday, 1);
    await autoClosePastAppointments(clinicId, today);
    assert.equal(await statusOf(onLeave), "cancelled");
    assert.equal(await statusOf(missed), "no_show");
    await deleteLeave(mehtaId, yesterday);
  });
});
