import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules, setDoctorDuty } from "../repositories/doctor.repository.ts";
import { addDays, getClinicTimeParts } from "../lib/dates.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService, slotStartMinutes } from "../services/clinic/booking.service.ts";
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

  test("a moved visit keeps the patient's no-WhatsApp choice and who referred them", async () => {
    const phone = nextPhone();
    const visit = await queue.walkIn(owner, { doctorId, firstName: "Quiet", lastName: "Walk", phone, age: 30, consent: false, paymentStatus: "pending" });
    await collection("appointments").updateOne({ _id: visit.id } as never, { $set: { referredBy: { name: "Dr Rao", phone: null } } } as never);
    const movedId = await booking.reschedule(clinicId, visit.id, addDays(today, 1), undefined, null, { byDesk: true });
    const moved = (await collection("appointments").findOne({ _id: movedId } as never)) as unknown as { noWhatsApp?: boolean; referredBy?: { name: string } };
    assert.equal(moved.noWhatsApp, true);
    assert.equal(moved.referredBy?.name, "Dr Rao");
    assert.equal(await collection("messages").countDocuments({ to: e164(phone) } as never), 0);
  });

  test("a doctor who leaves hands over the day: checked-in stays checked in, a later time stays later", async () => {
    const other = (await listDoctors(clinicId)).find((row) => row.id !== doctorId && row.isActive)!;
    await replaceSchedules(other.id, allDay);
    await collection("appointments").updateMany({ doctorId: other.id, visitDate: today } as never, { $set: { status: "cancelled" } } as never);
    const sitting = await walkIn("Sitting");
    const quiet = await queue.walkIn(owner, { doctorId, firstName: "Quiet", lastName: "Walk", phone: nextPhone(), age: 30, consent: false, paymentStatus: "pending" });
    const start = Math.ceil((now.minutes + 90) / 15) * 15;
    const later = await appointment("Later", start);
    const theirs = await queue.walkIn(owner, { doctorId: other.id, firstName: "Theirs", lastName: "Walk", phone: nextPhone(), age: 30, consent: true, paymentStatus: "pending" });
    const came = ((await collection("appointments").findOne({ _id: sitting.id } as never)) as unknown as { arrivedAt: string }).arrivedAt;
    await collection("messages").deleteMany({ to: { $in: [e164(later.phone)] } } as never);

    assert.equal((await queue.handoffDay(owner, doctorId, other.id)).moved, 3);
    const rows = (await collection("appointments").find({ doctorId: other.id, visitDate: today, status: { $ne: "cancelled" } } as never).toArray()) as unknown as Array<{ _id: string; patientId: string; status: string; priority: string; timeSlot: string | null; arrivedAt: string | null; noWhatsApp?: boolean }>;
    const of = (patientId: string) => rows.find((row) => row.patientId === patientId)!;
    assert.deepEqual([of(sitting.patientId).status, of(sitting.patientId).priority, of(sitting.patientId).arrivedAt], ["arrived", "high", came]);
    assert.deepEqual([of(quiet.patientId).status, of(quiet.patientId).noWhatsApp], ["arrived", true]);
    const moved = rows.find((row) => row.timeSlot)!;
    assert.deepEqual([moved.status, moved.priority, moved.timeSlot], ["booked", "normal", slot(start)]);
    // The patient who comes later is last, behind the new doctor's own waiting patient.
    const order = (await queue.queue(owner, other.id, today)).waiting.map((row) => row.id);
    assert.deepEqual(order.slice(-2), [theirs.id, moved._id]);
    // Told the new doctor and time, not "go to the consultation room now".
    assert.equal(await collection("messages").countDocuments({ to: e164(later.phone), template: /^chamber/ } as never), 0);
    assert.equal(await collection("messages").countDocuments({ to: e164(later.phone), template: /^visit_booked/ } as never), 1);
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

  const moveSlot = (id: string, start: number) => collection("appointments").updateOne({ _id: id } as never, { $set: { timeSlot: slot(start) } } as never);
  const order = async () => (await line()).map((card) => card.id);

  test("4b. a no-show's time goes to a walk-in; coming later, they join from when they arrive", async () => {
    const missed = await appointment("Missed", now.minutes + 80);
    await moveSlot(missed.id, now.minutes - 40);
    const first = await walkIn("First");
    assert.equal((await queue.nextPatient(owner, doctorId)).appointmentId, first.id, "the doctor never waits for a no-show");
    const waiting = await walkIn("Waiting");
    await queue.setStatus(owner, missed.id, "arrived");
    const after = await walkIn("After");
    assert.deepEqual(await order(), [waiting.id, missed.id, after.id]);
  });

  test("4c. a long visit before them never costs a patient their place", async () => {
    const long = await appointment("Long", now.minutes + 60);
    const next = await appointment("NextUp", now.minutes + 90);
    await moveSlot(long.id, now.minutes - 50);
    await moveSlot(next.id, now.minutes - 35);
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    await collection("appointments").updateOne({ _id: long.id } as never, { $set: { status: "in_consultation", arrivedAt: ago(55), startedAt: ago(45) } } as never);
    const walk = await walkIn("Walk");
    await queue.setStatus(owner, next.id, "arrived");
    assert.deepEqual(await order(), [next.id, walk.id]);
    assert.equal((await line())[0]!.slotState, "due");
  });

  test("4d. told the doctor is 45 minutes late, a patient keeps the time, also once the doctor catches up", async () => {
    const appt = await appointment("Told", now.minutes + 80);
    await moveSlot(appt.id, now.minutes - 35);
    await queue.delay(owner, doctorId, 45);
    const walk = await walkIn("Walk");
    await queue.setStatus(owner, appt.id, "arrived");
    assert.deepEqual(await order(), [appt.id, walk.id]);
    await queue.delay(owner, doctorId, 0);
    assert.deepEqual(await order(), [appt.id, walk.id]);
  });

  test("4e. sent back to the waiting room, a patient keeps the time they really came", async () => {
    const appt = await appointment("Back", now.minutes + 10);
    await queue.setStatus(owner, appt.id, "arrived");
    const came = (await line())[0]!.arrivedAt;
    await queue.setStatus(owner, appt.id, "in_consultation");
    await queue.setStatus(owner, appt.id, "arrived");
    assert.equal((await line())[0]!.arrivedAt, came);
  });

  test("4f. today's times start after the waiting line, and one time is never given twice", async () => {
    const free = async () => (await booking.freeSlots(clinicId, doctorId, today)).filter((row) => row.free);
    const empty = slotStartMinutes((await free())[0]!.slot)!;
    for (const name of ["Aa", "Bb", "Cc", "Dd"]) await walkIn(name);
    const wait = (await queue.queue(owner, doctorId, today)).walkInWaitMinutes;
    assert.ok(wait > 10);
    const first = (await free())[0]!.slot;
    assert.ok(slotStartMinutes(first)! > empty, "a new booking cannot jump the waiting room");

    const input = { doctorId, lastName: "Back", age: 30, consent: true, timeSlot: first };
    const results = await Promise.allSettled([
      queue.walkIn(owner, { ...input, firstName: "One", phone: nextPhone() }),
      queue.bookAppointment(owner, { ...input, visitDate: today, firstName: "Two", phone: nextPhone() }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.ok(!(await free()).some((row) => row.slot === first));
    const timed = (await line()).find((card) => card.timeSlot === first)!;
    assert.equal(timed.status, "booked", "coming back later: not in the waiting room yet");
    // Cancelled: the time is free again for the next patient.
    await booking.cancel(clinicId, timed.id);
    assert.ok((await free()).some((row) => row.slot === first));
  });

  test("4g. a late patient is given a new time today at the desk", async () => {
    const late = await appointment("NewTime", now.minutes + 80);
    await moveSlot(late.id, now.minutes - 40);
    const pick = (await booking.freeSlots(clinicId, doctorId, today)).filter((row) => row.free).at(-1)!.slot;
    const id = await booking.reschedule(clinicId, late.id, today, undefined, pick, { byDesk: true });
    assert.deepEqual((await line()).map((card) => [card.id, card.timeSlot]), [[id, pick]]);
  });

  test("4h. marked missed, then they come: same number and payment, in line from when they arrive", async () => {
    const paid = await queue.walkIn(owner, { doctorId, firstName: "Paid", lastName: "Walk", phone: nextPhone(), age: 30, consent: true, paymentStatus: "paid", paymentMode: "cash", consultationFee: 300 });
    const second = await walkIn("Second");
    const ids = async () => (await line()).map((row) => row.id);
    const missedAgo = (minutes: number) => collection("appointments").updateOne({ _id: paid.id } as never, { $set: { completedAt: new Date(Date.now() - minutes * 60_000).toISOString() } } as never);

    // Tapped by mistake: straight back to their own place.
    await queue.setStatus(owner, paid.id, "no_show");
    assert.deepEqual(await ids(), [second.id]);
    await queue.setStatus(owner, paid.id, "arrived");
    assert.deepEqual(await ids(), [paid.id, second.id]);

    // Really missed, back 20 minutes later: after those already waiting, ahead of the next to come.
    await queue.setStatus(owner, paid.id, "no_show");
    await missedAgo(20);
    await queue.setStatus(owner, paid.id, "arrived");
    const third = await walkIn("Third");
    assert.deepEqual(await ids(), [second.id, paid.id, third.id]);
    const card = (await line()).find((row) => row.id === paid.id)!;
    assert.deepEqual([card.tokenNo, card.paymentStatus, card.consultationFee], [paid.tokenNo, "paid", 300]);
    assert.ok(card.cameBackAt);
    const row = (await collection("appointments").findOne({ _id: paid.id } as never)) as unknown as { completedAt: string | null };
    assert.equal(row.completedAt, null);

    // The rest of the visit works as usual.
    await queue.setStatus(owner, paid.id, "in_consultation");
    await queue.setStatus(owner, paid.id, "done");
    await assert.rejects(queue.setStatus(owner, paid.id, "arrived"), { statusCode: 400 });
  });

  test("4i. a missed patient with a time still to come keeps it; one refunded, re-added or from another day does not come back", async () => {
    const missed = (id: string, set: Record<string, unknown> = {}) => collection("appointments").updateOne({ _id: id } as never, { $set: { status: "no_show", completedAt: new Date(Date.now() - 20 * 60_000).toISOString(), ...set } } as never);
    const early = await appointment("Early", Math.ceil((now.minutes + 60) / 15) * 15);
    await missed(early.id);
    await queue.setStatus(owner, early.id, "arrived");
    assert.equal((await line()).find((row) => row.id === early.id)!.slotState, "early");

    const refunded = await walkIn("Refunded");
    await missed(refunded.id, { refundOutsideAt: new Date().toISOString() });
    await assert.rejects(queue.setStatus(owner, refunded.id, "arrived"), /refunded/);

    const phone = nextPhone();
    const first = await queue.walkIn(owner, { doctorId, firstName: "Twice", lastName: "Walk", phone, age: 30, consent: true, paymentStatus: "pending" });
    await missed(first.id);
    await queue.walkIn(owner, { doctorId, firstName: "Twice", lastName: "Walk", phone, age: 30, consent: true, paymentStatus: "pending" });
    await assert.rejects(queue.setStatus(owner, first.id, "arrived"), /another open visit/);

    const old = await walkIn("Old");
    await missed(old.id, { visitDate: addDays(today, -1) });
    await assert.rejects(queue.setStatus(owner, old.id, "arrived"), /another day/);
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
