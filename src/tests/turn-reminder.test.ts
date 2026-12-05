import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";

describe("waiting patients hear their turn, and the desk sees it", () => {
  const notifications = createNotificationService({ async send() { return { id: `mock_${crypto.randomUUID()}` }; } }, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const queue = createQueueService(booking, notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  let owner: Awaited<ReturnType<typeof auth.requireStaff>>;
  let clinicId = "";
  let doctorId = "";
  const sent = (to: string, template: string) => collection("messages").countDocuments({ to, template } as never);

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    // A doctor of its own, open all day, so other seeded visits never sit in this line.
    doctorId = (await listDoctors(clinicId)).find((row) => row.name.includes("Shah"))!.id;
    await replaceSchedules(doctorId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 80 })));
    await updateClinic(clinicId, { turnAlertAhead: 1, clinicWeeklyHours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, closed: false, open24Hours: true, shifts: [] })), clinicHoursConfigured: true });
    owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
  });
  after(async () => closeDatabase());

  // A desk walk-in starts as "at the clinic"; these patients stand for ones still on their way.
  const stillAway = async <T extends { id: string }>(visit: T) => {
    await collection("appointments").updateOne({ _id: visit.id } as never, { $set: { status: "booked", arrivedAt: null } } as never);
    return visit;
  };
  const walkIn = async (name: string, phone: string, consent = true) =>
    stillAway(await queue.walkIn(owner, { doctorId, firstName: name, lastName: "Turn", phone, age: 30, consent, paymentStatus: "pending" }));

  test("Remind asks the next patient to come in, once, and the waiting list shows the alert and the reminder", async () => {
    const first = await walkIn("First", "9822200001");
    const second = await walkIn("Second", "9822200002");
    const third = await walkIn("Third", "9822200003");
    await queue.setStatus(owner, first.id, "in_consultation");
    // Second is next: the turn alert went out on its own (1 ahead).
    assert.equal(await sent("+919822200002", "turn_alert"), 1);

    const result = await queue.remindNext(owner, second.id);
    assert.equal(result.alreadySent, false);
    assert.equal(await sent("+919822200002", "turn_reminder"), 1);
    assert.equal((await queue.remindNext(owner, second.id)).alreadySent, true, "a second tap does not message again");
    assert.equal(await sent("+919822200002", "turn_reminder"), 1);

    const today = (await queue.queue(owner, doctorId, new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })));
    const row = today.waiting.find((card) => card.id === second.id)!;
    assert.ok(row.alertedAt, "alerted time on the desk");
    assert.ok(row.remindedAt, "reminded time on the desk");
    assert.equal(row.hasWhatsApp, true);

    // A patient already at the clinic needs no message.
    await queue.setStatus(owner, third.id, "arrived");
    await assert.rejects(queue.remindNext(owner, third.id), /already at the clinic/);
  });

  test("Pay reminder asks a Due patient once, and skips when already paid", async () => {
    const due = await queue.walkIn(owner, {
      doctorId,
      firstName: "Due",
      lastName: "Pay",
      phone: "9822200055",
      age: 35,
      consent: true,
      consultationFee: 500,
      paymentStatus: "pending",
    });
    const first = await queue.remindPayment(owner, due.id);
    assert.equal(first.alreadySent, false);
    assert.ok(first.delivery === "sent" || first.delivery === "queued", "delivery status returned");
    assert.equal(await sent("+919822200055", "visit_payment_due"), 1);
    assert.equal((await queue.remindPayment(owner, due.id)).alreadySent, true);
    assert.equal(await sent("+919822200055", "visit_payment_due"), 1);

    await queue.setPayment(owner, due.id, { paymentStatus: "paid", paymentMode: "cash", consultationFee: 500 });
    await assert.rejects(queue.remindPayment(owner, due.id), /already paid/);
  });

  test("Pay reminder asks only for the remaining fee after advance, and refuses cancelled visits", async () => {
    const { updatePayment } = await import("../repositories/appointment.repository.ts");
    const visit = await queue.walkIn(owner, {
      doctorId,
      firstName: "Adv",
      lastName: "Due",
      phone: "9822200056",
      age: 40,
      consent: true,
      consultationFee: 500,
      paymentStatus: "pending",
    });
    await updatePayment(visit.id, {
      paymentStatus: "pending",
      paymentMode: "upi",
      advancePaidInr: 500,
      paymentSource: "razorpay",
    });
    await assert.rejects(queue.remindPayment(owner, visit.id), /Nothing left to collect/);

    const other = await queue.walkIn(owner, {
      doctorId,
      firstName: "Cancel",
      lastName: "Pay",
      phone: "9822200057",
      age: 41,
      consent: true,
      consultationFee: 300,
      paymentStatus: "pending",
    });
    await queue.setStatus(owner, other.id, "cancelled");
    await assert.rejects(queue.remindPayment(owner, other.id), /closed/);
  });

  test("a walk-in with the WhatsApp ticket off still gets a token, and no message at all", async () => {
    const quiet = await walkIn("Quiet", "9822200009", false);
    assert.ok(quiet.tokenNo > 0, "the token is issued");
    assert.equal(await collection("messages").countDocuments({ to: "+919822200009" } as never), 0, "no ticket");
    await assert.rejects(queue.remindNext(owner, quiet.id), /no WhatsApp messages/);
    const today = await queue.queue(owner, doctorId, new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }));
    assert.equal(today.waiting.find((card) => card.id === quiet.id)?.hasWhatsApp, false);
  });

  test("a pause tells everyone still away; a second tap does not repeat it; resuming asks the front of the line in", async () => {
    // A doctor of its own, so the visits above do not mix in.
    const mehta = (await listDoctors(clinicId)).find((row) => row.name.includes("Mehta"))!.id;
    await replaceSchedules(mehta, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 80 })));
    await updateClinic(clinicId, { turnAlertAhead: 2 });
    const visit = async (name: string, phone: string, consent = true) =>
      stillAway(await queue.walkIn(owner, { doctorId: mehta, firstName: name, lastName: "Pause", phone, age: 40, consent, paymentStatus: "pending" }));
    const a = await visit("Aman", "9833300001");
    const b = await visit("Bela", "9833300002");
    await visit("Chirag", "9833300003", false);
    const d = await visit("Dev", "9833300004");
    await queue.setStatus(owner, d.id, "arrived");
    const pausedCount = (phone: string) => collection("messages").countDocuments({ to: phone, template: "queue_paused" } as never);

    const paused = await queue.pauseQueue(owner, mehta, { paused: true, note: "Rounds", backInMinutes: 30 });
    // The seeded day has its own waiting patients too; these four show who is told.
    assert.ok(paused.told >= 2);
    assert.equal(await pausedCount("+919833300001"), 1, "Aman, away");
    assert.equal(await pausedCount("+919833300002"), 1, "Bela, away");
    assert.equal(await pausedCount("+919833300003"), 0, "Chirag asked for no WhatsApp");
    assert.equal(await pausedCount("+919833300004"), 0, "Dev is already at the clinic");
    const notice = await collection<{ templateParams: string[] }>("messages").findOne({ to: "+919833300001", template: "queue_paused" } as never);
    assert.equal(notice?.templateParams[3], "about 30 minutes");
    assert.equal((await queue.pauseQueue(owner, mehta, { paused: true, note: "Rounds", backInMinutes: 30 })).told, 0, "already paused: no second message");
    assert.equal(await pausedCount("+919833300001"), 1);

    const resumed = await queue.pauseQueue(owner, mehta, { paused: false });
    assert.ok(resumed.told >= 1, "the front of the line is asked to come in");
    // Exactly the front of the line (as far as the turn alert reaches) is asked in, and nobody further back.
    const line = (await queue.queue(owner, mehta, new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }))).waiting;
    const front = line.slice(0, 2).filter((card) => card.status === "booked" && card.hasWhatsApp).map((card) => card.id);
    const asked = await collection<{ appointmentId: string }>("messages").find({ template: "turn_reminder", appointmentId: { $in: line.map((card) => card.id) } } as never).toArray();
    assert.deepEqual(asked.map((row) => row.appointmentId).sort(), front.sort());
    const amanAt = line.findIndex((card) => card.id === a.id);
    assert.equal(await collection("messages").countDocuments({ to: "+919833300001", template: "turn_reminder" } as never), amanAt < 2 ? 1 : 0);
    assert.ok(b);
  });
});
