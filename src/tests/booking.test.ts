import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { collection, closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday, weekdayOf } from "../lib/dates.ts";
import {
  autoClosePastAppointments,
  countActive,
  findAppointment,
  listDayAppointments,
  nextToken,
  savePrescription,
  updateHold,
  updatePayment,
  updatePriority,
  updateVitals,
} from "../repositories/appointment.repository.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { deleteLeave, insertLeave, listDoctors, listSchedules, replaceSchedules } from "../repositories/doctor.repository.ts";
import { countTemplates, enqueueOutbound, findOutbound } from "../repositories/message.repository.ts";
import { searchPatients } from "../repositories/patient.repository.ts";
import { createBookingService, orderedActive, queueTurnAlerts } from "../services/booking.service.ts";
import { createBotService } from "../services/bot.service.ts";
import { createNotificationService } from "../services/notification.service.ts";
import { createMockProvider } from "../whatsapp/mock.ts";
import type { Document } from "mongodb";

const notifications = createNotificationService(createMockProvider(), "http://localhost:3000", {
  enqueue: async () => undefined,
});
const booking = createBookingService(notifications);
const bot = createBotService(booking, notifications);

let clinicId = "";
let doctorId = "";
const today = kolkataToday();

after(async () => {
  await closeDatabase();
});

before(async () => {
  await openDatabase({ ephemeral: true });
  await seedIfEmpty();
  const clinic = await findClinicBySlug("city-clinic");
  assert.ok(clinic);
  clinicId = clinic.id;
  const doctor = (await listDoctors(clinic.id)).find((row) => row.name.includes("Mehta"));
  assert.ok(doctor);
  doctorId = doctor.id;
  await replaceSchedules(
    doctorId,
    [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "09:00", endTime: "13:00", maxTokens: 40 })),
  );
});

function book(name: string, phone: string) {
  return booking.book({
    clinicId,
    doctorId,
    visitDate: today,
    name,
    phone,
    age: 30,
    guardianName: null,
    source: "whatsapp",
    consent: true,
  });
}

test("booking rules", async () => {
  const first = await book("Asha Rao", "+919811110001");
  const second = await book("Kiran Rao", "+919811110002");
  const firstRow = await findAppointment(clinicId, first);
  const secondRow = await findAppointment(clinicId, second);
  assert.equal(secondRow?.tokenNo, (firstRow?.tokenNo ?? 0) + 1);
  await booking.cancel(clinicId, first);
  const third = await book("Meera Rao", "+919811110003");
  const thirdRow = await findAppointment(clinicId, third);
  assert.notEqual(thirdRow?.tokenNo, firstRow?.tokenNo);

  const [left, right] = await Promise.all([book("Concurrent A", "+919811110021"), book("Concurrent B", "+919811110022")]);
  const leftRow = await findAppointment(clinicId, left);
  const rightRow = await findAppointment(clinicId, right);
  assert.notEqual(leftRow?.tokenNo, rightRow?.tokenNo);

  const byShortPhone = await searchPatients(clinicId, "9800000001");
  const byFullPhone = await searchPatients(clinicId, "+919800000001");
  assert.equal(byShortPhone.some((patient) => patient.name === "Anita Shah"), true);
  assert.equal(byFullPhone.some((patient) => patient.name === "Anita Shah"), true);

  // Test rich patient fields: firstName, lastName, gender
  const richBooking = await booking.book({
    clinicId,
    doctorId,
    visitDate: today,
    firstName: "Rohan",
    lastName: "Kapoor",
    gender: "male",
    phone: "+919811110055",
    age: 29,
    guardianName: null,
    source: "walkin",
    consent: true,
  });
  const richAppointment = await findAppointment(clinicId, richBooking);
  assert.equal(richAppointment?.patientFirstName, "Rohan");
  assert.equal(richAppointment?.patientLastName, "Kapoor");
  assert.equal(richAppointment?.patientGender, "male");
  const richPatients = await searchPatients(clinicId, "Rohan");
  assert.equal(richPatients.length >= 1, true);
  assert.equal(richPatients[0].gender, "male");

  const otherClinicId = crypto.randomUUID();
  const otherAppointmentId = crypto.randomUUID();
  await collection<Document & { _id: string }>("clinics").insertOne({
    _id: otherClinicId,
    slug: "other-clinic",
    name: "Other Clinic",
    address: null,
    phone: null,
    timezone: "Asia/Kolkata",
    defaultLanguage: "en",
    turnAlertAhead: 2,
    retentionDays: 365,
    createdAt: new Date().toISOString(),
  });
  await collection<Document & { _id: string }>("patients").insertOne({
    _id: crypto.randomUUID(),
    clinicId: otherClinicId,
    name: "Other Patient",
    nameKey: "other patient",
    phoneE164: "+919811119999",
    age: 40,
    language: "en",
    consentAt: new Date().toISOString(),
    consentVersion: "2026-10-17",
    guardianName: null,
    deletedAt: null,
    createdAt: new Date().toISOString(),
  });
  await collection<Document & { _id: string }>("appointments").insertOne({
    _id: otherAppointmentId,
    clinicId: otherClinicId,
    doctorId: crypto.randomUUID(),
    patientId: crypto.randomUUID(),
    visitDate: today,
    tokenNo: 1,
    priority: "normal",
    source: "walkin",
    status: "booked",
    arrivedAt: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date().toISOString(),
  });
  assert.equal((await searchPatients(clinicId, "Other Patient")).length, 0);
  assert.equal(await findAppointment(clinicId, otherAppointmentId), undefined);

  const beforeAlerts = await countTemplates("turn_alert");
  await queueTurnAlerts(notifications, clinicId, doctorId, today);
  const once = await countTemplates("turn_alert");
  assert.ok(once >= beforeAlerts);
  await queueTurnAlerts(notifications, clinicId, doctorId, today);
  assert.equal(await countTemplates("turn_alert"), once);

  const openDay = (await booking.getAvailableDays(clinicId, doctorId)).find((day) => day.date !== today);
  assert.ok(openDay);
  await insertLeave(doctorId, openDay.date, "Leave");
  assert.equal(
    (await booking.getAvailableDays(clinicId, doctorId)).some((day) => day.date === openDay.date),
    false,
  );

  const active = await countActive(doctorId, today);
  const schedules = await listSchedules(doctorId);
  await replaceSchedules(
    doctorId,
    schedules.map((row) => ({
      weekday: row.weekday,
      startTime: row.startTime,
      endTime: row.endTime,
      maxTokens: row.weekday === weekdayOf(today) ? active : row.maxTokens,
    })),
  );
  await assert.rejects(() => book("Full Day", "+919811110004"), /full/);

  await assert.rejects(
    () =>
      booking.book({
        clinicId,
        doctorId,
        visitDate: today,
        name: "No Consent",
        phone: "+919811110009",
        age: 22,
        guardianName: null,
        source: "whatsapp",
        consent: false,
      }),
    /Consent/,
  );

  const reply = await bot.handle("919822220001", "BOOK city-clinic", "wa-1");
  // A new number is asked its language once, as three buttons.
  assert.match(reply, /Choose your language|doctor|name|day/i);
  assert.equal(await bot.handle("919822220001", "BOOK city-clinic", "wa-1"), "");

  await updateClinic(clinicId, {
    whatsappChannelType: "dedicated",
    whatsappPhoneNumberId: "meta_phone_city_clinic",
    whatsappDisplayPhone: "+919822220000",
  });
  const dedicatedReply = await bot.handle("919822220099", "Hi", "wa-dedicated-1", {
    phoneNumberId: "meta_phone_city_clinic",
  });
  assert.match(dedicatedReply, /Choose your language|doctor|name|day|reply/i);
  assert.doesNotMatch(dedicatedReply, /Send BOOK and the clinic code/);

  // Test Time Range Slot Conflict Checking (Zero double-booking)
  const slotVisitDate = addDays(today, 2);
  await replaceSchedules(
    doctorId,
    [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "08:00", endTime: "20:00", maxTokens: 40 })),
  );

  const slotApptId1 = await booking.book({
    clinicId,
    doctorId,
    visitDate: slotVisitDate,
    timeSlot: "10:00 AM - 10:30 AM",
    name: "Slot Patient 1",
    phone: "+919811110071",
    age: 32,
    guardianName: null,
    source: "whatsapp",
    consent: true,
  });
  assert.ok(slotApptId1);

  // Overlapping slot must be rejected with 409 conflict
  await assert.rejects(
    () =>
      booking.book({
        clinicId,
        doctorId,
        visitDate: slotVisitDate,
        timeSlot: "10:15 AM - 10:45 AM",
        name: "Conflicting Patient",
        phone: "+919811110072",
        age: 28,
        guardianName: null,
        source: "whatsapp",
        consent: true,
      }),
    /overlaps with an existing booking|cannot be assigned/i,
  );

  // Non-overlapping adjacent slot (10:30 AM - 11:00 AM) must succeed
  const slotApptId2 = await booking.book({
    clinicId,
    doctorId,
    visitDate: slotVisitDate,
    timeSlot: "10:30 AM - 11:00 AM",
    name: "Slot Patient 2",
    phone: "+919811110073",
    age: 35,
    guardianName: null,
    source: "whatsapp",
    consent: true,
  });
  assert.ok(slotApptId2);

  // Test Daily Token Counter Reset on New Day
  const newDay = addDays(today, 3);
  const firstTokenNewDay = await nextToken(doctorId, newDay);
  assert.equal(firstTokenNewDay, 1); // Must reset to Token #1 on new day!

  // Test Auto-Close of Past Appointments
  const pastDate = "2020-01-01";
  const pastApptId = crypto.randomUUID();
  await collection<Document & { _id: string }>("appointments").insertOne({
    _id: pastApptId,
    clinicId,
    doctorId,
    patientId: crypto.randomUUID(),
    visitDate: pastDate,
    tokenNo: 99,
    priority: "normal",
    source: "walkin",
    status: "booked",
    arrivedAt: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date().toISOString(),
  });
  await autoClosePastAppointments(clinicId, today);
  const updatedPastAppt = await collection<Document & { _id: string; status: string }>("appointments").findOne({ _id: pastApptId });
  assert.equal(updatedPastAppt?.status, "no_show"); // Past uncompleted visit rolled over!

  // Test Outbound Message 'to' Phone Stored and Retrieved
  const queuedMsg = await enqueueOutbound({
    clinicId,
    appointmentId: null,
    template: null,
    body: "Test WhatsApp message",
    to: "+919876543210",
  });
  const foundMsg = await findOutbound(queuedMsg.id);
  assert.equal(foundMsg?.to, "+919876543210");

  // Test Delete Leave Date
  const leaveTestDate = addDays(today, 5);
  await insertLeave(doctorId, leaveTestDate, "Vacation");
  await deleteLeave(doctorId, leaveTestDate);
  const availableDays = await booking.getAvailableDays(clinicId, doctorId, leaveTestDate);
  assert.ok(availableDays.some((d) => d.date === leaveTestDate)); // Day is available after deleteLeave!

  // Test Multi-Shift Schedules Capacity Aggregation
  const multiShiftWeekday = weekdayOf(addDays(today, 6));
  await replaceSchedules(doctorId, [
    { weekday: multiShiftWeekday, startTime: "09:00", endTime: "13:00", maxTokens: 15 },
    { weekday: multiShiftWeekday, startTime: "17:00", endTime: "21:00", maxTokens: 20 },
  ]);
  const multiShiftDays = await booking.getAvailableDays(clinicId, doctorId, addDays(today, 6));
  const targetDay = multiShiftDays.find((d) => d.date === addDays(today, 6));
  assert.equal(targetDay?.remaining, 35); // 15 + 20 = 35 total aggregated tokens!

  // Restore active schedule for today
  await replaceSchedules(
    doctorId,
    [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "09:00", endTime: "13:00", maxTokens: 40 })),
  );

  // --- Clinical OPD Features Verification ---
  // 1. Walk-in Registration with Fee & Payment
  const opdApptId = await booking.book({
    clinicId,
    doctorId,
    visitDate: today,
    name: "Vikram Malhotra",
    firstName: "Vikram",
    lastName: "Malhotra",
    gender: "male",
    phone: "+919811119999",
    age: 42,
    source: "walkin",
    consent: true,
    consultationFee: 500,
    paymentStatus: "paid",
    paymentMode: "upi",
    priority: "normal",
    vitals: { bpSystolic: 120, bpDiastolic: 80, pulse: 72, temperatureF: 98.6, weightKg: 70, spo2: 99 },
  });
  const opdAppt = await findAppointment(clinicId, opdApptId);
  assert.equal(opdAppt?.consultationFee, 500);
  assert.equal(opdAppt?.paymentStatus, "paid");
  assert.equal(opdAppt?.paymentMode, "upi");
  assert.equal(opdAppt?.vitals?.bpSystolic, 120);
  assert.equal(opdAppt?.vitals?.spo2, 99);

  // 2. Emergency Priority Bump Ahead of Regular Tokens
  const emergencyApptId = await booking.book({
    clinicId,
    doctorId,
    visitDate: today,
    name: "Critical Patient",
    phone: "+919811118888",
    source: "walkin",
    consent: true,
    priority: "emergency",
  });
  const dayRows = await listDayAppointments(doctorId, today);
  const activeQueue = orderedActive(dayRows);
  const emergencyIndex = activeQueue.findIndex((row) => row.id === emergencyApptId);
  const normalIndex = activeQueue.findIndex((row) => row.id === opdApptId);
  assert.ok(emergencyIndex < normalIndex, "Emergency priority must rank ahead of normal token");

  // 3. Hold and Resume Functionality
  await updateHold(opdApptId, true, "Lab tests pending");
  const heldAppt = await findAppointment(clinicId, opdApptId);
  assert.equal(heldAppt?.isHold, true);
  assert.equal(heldAppt?.holdReason, "Lab tests pending");
  await updateHold(opdApptId, false, null);
  const resumedAppt = await findAppointment(clinicId, opdApptId);
  assert.equal(resumedAppt?.isHold, false);

  // 4. Update Vitals and Payment
  await updateVitals(opdApptId, { bpSystolic: 130, bpDiastolic: 85, pulse: 78, temperatureF: 99.1, weightKg: 71, spo2: 98 });
  const updatedVitalsAppt = await findAppointment(clinicId, opdApptId);
  assert.equal(updatedVitalsAppt?.vitals?.bpSystolic, 130);
  assert.equal(updatedVitalsAppt?.vitals?.temperatureF, 99.1);

  await updatePayment(opdApptId, { consultationFee: 800, paymentStatus: "paid", paymentMode: "cash" });
  const updatedPaymentAppt = await findAppointment(clinicId, opdApptId);
  assert.equal(updatedPaymentAppt?.consultationFee, 800);
  assert.equal(updatedPaymentAppt?.paymentMode, "cash");

  // 5. Digital Prescription Save
  await savePrescription(opdApptId, {
    rxId: "RX-101",
    doctorId,
    doctorName: "Dr. Mehta",
    complaints: "Fever and sore throat",
    diagnosis: "Acute URI",
    medicines: [
      { medicineName: "Paracetamol 650mg", dosage: "1-0-1 After Food", duration: "3 Days", instruction: "For fever" },
    ],
    advice: "Drink warm fluids",
    followUpDays: 5,
  });
  const rxAppt = await findAppointment(clinicId, opdApptId);
  assert.equal(rxAppt?.digitalRx?.diagnosis, "Acute URI");
  assert.equal(rxAppt?.digitalRx?.medicines.length, 1);
  assert.equal(rxAppt?.digitalRx?.medicines[0].medicineName, "Paracetamol 650mg");

  // 6. Clinic Inactive & Suspended Verification
  await updateClinic(clinicId, { status: "inactive", statusReason: "Maintenance mode" });
  await assert.rejects(
    async () => {
      await booking.book({
        clinicId,
        doctorId,
        visitDate: today,
        name: "Blocked Booking",
        phone: "+919811117777",
        source: "walkin",
        consent: true,
      });
    },
    /inactive/,
    "Booking must be blocked when clinic is inactive",
  );

  // Restore clinic to active
  await updateClinic(clinicId, { status: "active", statusReason: null });
  const restoredApptId = await booking.book({
    clinicId,
    doctorId,
    visitDate: today,
    name: "Allowed Booking",
    phone: "+919811117777",
    source: "walkin",
    consent: true,
  });
  assert.ok(restoredApptId, "Booking must succeed after clinic is restored to active");
});



test("a time that has already passed today cannot be booked; a moved visit drops a kept time that has passed", async () => {
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const nowMin = Number(clock.find((part) => part.type === "hour")!.value) * 60 + Number(clock.find((part) => part.type === "minute")!.value);
  // Needs room for a slot an hour back and an hour ahead today.
  if (nowMin < 90 || nowMin > 22 * 60) return;
  const label = (min: number) => `${Math.floor(min / 60) % 12 || 12}:${String(min % 60).padStart(2, "0")} ${min < 720 ? "AM" : "PM"}`;
  const slot = (start: number) => `${label(start)} - ${label(start + 10)}`;
  const pastStart = Math.floor((nowMin - 60) / 10) * 10;
  const nextStart = Math.ceil((nowMin + 60) / 10) * 10;
  await replaceSchedules(doctorId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 60 })));
  await updateClinic(clinicId, { clinicWeeklyHours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, closed: false, open24Hours: true, shifts: [] })), clinicHoursConfigured: true });
  const base = { clinicId, doctorId, visitDate: today, age: 40, source: "whatsapp" as const, consent: true };
  await assert.rejects(booking.book({ ...base, name: "Past Time", phone: "+919811110601", timeSlot: slot(pastStart) }), /already passed today/);
  assert.ok(await booking.book({ ...base, name: "Later Time", phone: "+919811110602", timeSlot: slot(nextStart) }));
  // A visit on another day with an early time, moved to today: that time has passed, so queue order.
  const tomorrowId = await booking.book({ ...base, visitDate: addDays(today, 3), name: "Moved Early", phone: "+919811110603", timeSlot: slot(pastStart) });
  const movedId = await booking.reschedule(clinicId, tomorrowId, today);
  const moved = await collection<Document>("appointments").findOne({ _id: movedId } as never);
  assert.equal(moved?.timeSlot ?? null, null);
});
