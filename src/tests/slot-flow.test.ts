import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules, setDoctorDuty } from "../repositories/doctor.repository.ts";
import { getClinicTimeParts } from "../lib/dates.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createDoctorService } from "../services/clinic/doctor.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";

/** "1:05 PM" from minutes after midnight: the format time slots are saved in. */
function label(total: number) {
  const hours = Math.floor(total / 60) % 24;
  const minutes = total % 60;
  return `${hours % 12 === 0 ? 12 : hours % 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}
const slot = (start: number) => `${label(start)} - ${label(start + 15)}`;
const hhmm = (total: number) => `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;

const now = getClinicTimeParts("Asia/Kolkata");
// The slots are built around the current time, so the day needs room on both sides.
const roomToday = now.minutes >= 90 && now.minutes <= 21 * 60;

describe("appointments, walk-ins, late patients and a stopped clinic, end to end", { skip: roomToday ? false : "too close to midnight" }, () => {
  const notifications = createNotificationService({ async send() { return { id: `mock_${crypto.randomUUID()}` }; } }, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const queue = createQueueService(booking, notifications);
  const doctors = createDoctorService(notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  let owner: Awaited<ReturnType<typeof auth.requireStaff>>;
  let clinicId = "";
  let doctorId = "";
  const today = now.date;
  const allDay = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 80 }));
  const sent = (to: string, template: string) => collection("messages").countDocuments({ to, template } as never);
  let phoneNo = 0;
  const nextPhone = () => `98333${String(++phoneNo).padStart(5, "0")}`;
  const e164 = (phone: string) => `+91${phone}`;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    doctorId = (await listDoctors(clinicId)).find((row) => row.name.includes("Shah"))!.id;
    await updateClinic(clinicId, { turnAlertAhead: 2, clinicWeeklyHours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, closed: false, open24Hours: true, shifts: [] })), clinicHoursConfigured: true });
    await setDoctorDuty(clinicId, doctorId, true);
    owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
  });
  after(async () => closeDatabase());

  // Every test starts with an empty line for this doctor and a working clinic.
  beforeEach(async () => {
    await replaceSchedules(doctorId, allDay);
    await collection("appointments").updateMany({ doctorId, visitDate: today, status: { $in: ["booked", "arrived", "in_consultation"] } } as never, { $set: { status: "cancelled" } } as never);
    await updateClinic(clinicId, { status: "active", subscriptionStatus: "active", orgFrozen: false } as never);
  });

  const walkIn = (name: string) => queue.walkIn(owner, { doctorId, firstName: name, lastName: "Walk", phone: nextPhone(), age: 30, consent: true, paymentStatus: "pending" });
  const appointment = async (name: string, start: number) => {
    const phone = nextPhone();
    const visit = await queue.bookAppointment(owner, { doctorId, visitDate: today, firstName: name, lastName: "Appt", phone, age: 30, source: "whatsapp", consent: true, timeSlot: slot(start) });
    return { ...visit, phone };
  };
  const line = async () => (await queue.queue(owner, doctorId, today)).waiting;

  const daily = (phone: string, firstName: string) => queue.bookAppointment(owner, {
    doctorId, visitDate: today, firstName, lastName: "Walk", phone, age: 30, source: "whatsapp", consent: true,
  });

  test("walk-in and advance token share a line, checked-in patients go first", async () => {
    const reserved = await daily(nextPhone(), "Reserved");
    const present = await walkIn("Present");
    assert.ok(present.tokenNo > reserved.tokenNo);
    assert.deepEqual((await line()).map(row => row.id), [present.id, reserved.id]);
    await queue.setStatus(owner, reserved.id, "arrived");
    assert.deepEqual((await line()).map(row => row.id), [reserved.id, present.id]);
    await queue.setStatus(owner, reserved.id, "in_consultation");
    await assert.rejects(queue.setStatus(owner, reserved.id, "arrived", "booked"), /already moved/);
    assert.equal((await queue.queue(owner, doctorId, today)).nowServing?.id, reserved.id);
  });

  test("simultaneous booking and walk-in for one patient leave one active token", async () => {
    const phone = nextPhone();
    const results = await Promise.allSettled([
      daily(phone, "Same"),
      queue.walkIn(owner, { doctorId, firstName: "Same", lastName: "Walk", phone, age: 30, consent: true, paymentStatus: "pending" }),
    ]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal((await line()).length, 1);
  });

  test("different patients racing for the last token cannot overfill the day", async () => {
    await replaceSchedules(doctorId, allDay.map(row => ({ ...row, maxTokens: 1 })));
    const results = await Promise.allSettled([daily(nextPhone(), "Booked"), walkIn("Present")]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal((await line()).length, 1);
    assert.ok(!(await booking.getAvailableDays(clinicId, doctorId)).some(day => day.date === today));
    await booking.cancel(clinicId, (await line())[0]!.id);
    assert.equal((await booking.getAvailableDays(clinicId, doctorId)).find(day => day.date === today)?.remaining, 1);
  });

  test("1. a patient on time for their appointment goes in before the walk-ins", async () => {
    const first = await walkIn("First");
    const second = await walkIn("Second");
    const appt = await appointment("OnTime", now.minutes + 10);
    await queue.setStatus(owner, appt.id, "arrived");

    const waiting = await line();
    assert.deepEqual(waiting.map((card) => card.id), [appt.id, first.id, second.id], "booked time first, then walk-ins by number");
    assert.equal(waiting[0]!.slotState, "due");

    const called = await queue.nextPatient(owner, doctorId);
    assert.equal(called.appointmentId, appt.id);
    assert.equal(called.called?.patientName, "OnTime Appt");
    // Next finishes the visit in the room and calls the first walk-in.
    assert.equal((await queue.nextPatient(owner, doctorId)).appointmentId, first.id);
  });

  test("2. a later appointment is never called in early, and hears no 'almost your turn'", async () => {
    const later = await appointment("Later", now.minutes + 120);
    const empty = await queue.nextPatient(owner, doctorId);
    assert.equal(empty.appointmentId, null, "nobody is due, so nobody is called");
    assert.equal(empty.nextAt, slot(now.minutes + 120), "the doctor is told when the next one is due");
    assert.equal(await sent(e164(later.phone), "your_turn"), 0);

    // A walk-in goes in; the 2-hours-away patient is now next in line but must not be told to come.
    const walk = await walkIn("Busy");
    await queue.setStatus(owner, walk.id, "in_consultation");
    assert.equal(await sent(e164(later.phone), "turn_alert"), 0);
    const card = (await line()).find((row) => row.id === later.id)!;
    assert.equal(card.slotState, "early");
    assert.match(card.waitLabel ?? "", /^At /);
  });

  test("3. a low number booked for later does not jump the line when they come early", async () => {
    const early = await appointment("Early", now.minutes + 120);
    await queue.setStatus(owner, early.id, "arrived");
    const walk = await walkIn("Morning");
    assert.deepEqual((await line()).map((card) => card.id), [walk.id, early.id]);
    assert.equal((await queue.nextPatient(owner, doctorId)).appointmentId, walk.id);
  });

  test("4. a patient more than 15 minutes late loses the booked time", async () => {
    const late = await appointment("Late", now.minutes + 80);
    // Their time was 40 minutes ago.
    await collection("appointments").updateOne({ _id: late.id } as never, { $set: { timeSlot: slot(now.minutes - 40) } } as never);
    const waitingCard = (await line()).find((row) => row.id === late.id)!;
    assert.equal(waitingCard.slotState, "late");
    assert.equal(waitingCard.waitLabel, "Late");

    const walk = await walkIn("Waiting");
    await queue.setStatus(owner, late.id, "arrived");
    const waiting = await line();
    assert.deepEqual(waiting.map((card) => card.id), [walk.id, late.id], "the late patient waits behind the walk-in");
    assert.equal(waiting[1]!.slotState, "late");
  });

  test("5. a late patient not checked in can still be called by the desk", async () => {
    const late = await appointment("Gone", now.minutes + 100);
    await collection("appointments").updateOne({ _id: late.id } as never, { $set: { timeSlot: slot(now.minutes - 40) } } as never);
    assert.equal((await queue.nextPatient(owner, doctorId)).appointmentId, late.id, "the desk can still call them; it is their choice");
  });

  test("6. shorter hours that leave a booking outside them tell the desk", async () => {
    const stranded = await appointment("Stranded", now.minutes + 120);
    const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
    const shorter = allDay.map((row) => (row.weekday === weekday ? { ...row, endTime: hhmm(now.minutes + 60) } : row));
    const before = await collection("inbox_items").countDocuments({ clinicId } as never);
    const result = await doctors.saveSchedule(owner, doctorId, shorter);
    assert.equal(result.outsideHours, 1);
    assert.equal(result.patientsTold, 0, "the doctor still works that day, so the patient is not told 'not available'");
    const notice = await collection<{ title: string; body: string }>("inbox_items").findOne({ clinicId, title: { $regex: "now outside hours" } } as never, { sort: { createdAt: -1 } });
    assert.ok(notice, "the desk sees it in the inbox");
    assert.match(notice!.body, /Stranded Appt/);
    assert.equal((await collection("inbox_items").countDocuments({ clinicId } as never)) - before >= 1, true);
    // The visit itself is untouched: the desk picks the new time.
    assert.equal((await collection<{ status: string }>("appointments").findOne({ _id: stranded.id } as never))?.status, "booked");
  });

  test("7. a suspended, archived or lapsed clinic sends patients nothing", async () => {
    const phone = e164(nextPhone());
    const queued = await notifications.queueTemplate({ clinicId, appointmentId: null, template: "general", params: ["Hi"], to: phone });
    assert.ok(queued.id, "queued while the clinic is active");

    for (const change of [{ status: "suspended" }, { status: "inactive", deletedAt: new Date().toISOString() }, { subscriptionStatus: "past_due" }, { orgFrozen: true }]) {
      await updateClinic(clinicId, { status: "active", subscriptionStatus: "active", orgFrozen: false } as never);
      await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { deletedAt: null, ...change } } as never);
      const blocked = await notifications.queueTemplate({ clinicId, appointmentId: null, template: "general", params: ["Again"], to: e164(nextPhone()) });
      assert.equal(blocked.skipped, "inactive", `nothing new is queued (${JSON.stringify(change)})`);
      const desk = await notifications.queueText({ clinicId, to: phone, text: "From the desk", author: "desk" });
      assert.equal(desk.created, false, "the desk cannot start a chat either");
    }

    // A message queued before the clinic stopped does not go out later, and says why.
    await assert.rejects(notifications.sendOne(queued.id!), /not active/);
    const row = await collection<{ status: string; error: string }>("messages").findOne({ _id: queued.id } as never);
    assert.equal(row?.status, "failed");
    assert.match(row?.error ?? "", /clinic is not active/);

    // A reply to a patient who wrote in still goes: it tells them the clinic is paused.
    const reply = await notifications.queueText({ clinicId, to: phone, text: "This clinic is paused. Please call." });
    assert.equal(reply.created, true);
    await notifications.sendOne(reply.id!);
    assert.equal((await collection<{ status: string }>("messages").findOne({ _id: reply.id } as never))?.status, "sent");

    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { deletedAt: null } } as never);
  });

  test("8. booking is refused for a stopped clinic, and the desk cannot move the line", async () => {
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { status: "suspended" } } as never);
    await assert.rejects(appointment("Blocked", now.minutes + 30), /suspended/);
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { status: "active", subscriptionStatus: "past_due" } } as never);
    await assert.rejects(queue.nextPatient(owner, doctorId));
  });
});
