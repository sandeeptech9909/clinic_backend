import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { loadEnv } from "../config/env.ts";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { doctorNameWithoutTitle, planExpiresAtFromMonths } from "../domain.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { toE164 } from "../lib/phone.ts";
import { findAppointment, recordFollowUp, setPatientReply, updateStatus } from "../repositories/appointment.repository.ts";
import { findClinicById, findClinicBySlug, insertClinic, updateClinic } from "../repositories/clinic.repository.ts";
import { insertLeave, listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { enqueueOutbound, findOutbound, hasTemplate, markMessageFailed, markMessageSent, updateDeliveryStatus } from "../repositories/message.repository.ts";
import { createAdminClinicService } from "../services/admin/admin-clinic.service.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createCronService } from "../services/cron/cron.service.ts";
import { createBotService } from "../services/whatsapp/bot.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { OutboundMessage, WhatsAppProvider } from "../whatsapp/provider.ts";

describe("pure rules", () => {
  test("a billing month never spills into the month after", () => {
    assert.equal(planExpiresAtFromMonths(1, new Date("2027-01-31T10:00:00.000Z")), "2027-02-28T10:00:00.000Z");
    assert.equal(planExpiresAtFromMonths(12, new Date("2028-02-29T10:00:00.000Z")), "2029-02-28T10:00:00.000Z");
    assert.equal(planExpiresAtFromMonths(1, new Date("2027-03-15T10:00:00.000Z")), "2027-04-15T10:00:00.000Z");
  });

  test("a doctor's title is not doubled in templates", () => {
    assert.equal(doctorNameWithoutTitle("Dr. Mehta"), "Mehta");
    assert.equal(doctorNameWithoutTitle("dr Asha Rao"), "Asha Rao");
    assert.equal(doctorNameWithoutTitle("Drishti Shah"), "Drishti Shah");
  });

  test("a leading-zero Indian number becomes +91", () => {
    assert.equal(toE164("09876543210", "IN"), "+919876543210");
  });

  test("both R2 variable spellings enable storage", () => {
    const saved = { ...process.env };
    try {
      process.env.R2_BUCKET = "clinic-images";
      process.env.R2_PUBLIC_BASE_URL = "https://img.example.com";
      delete process.env.R2_BUCKET_NAME;
      delete process.env.R2_PUBLIC_URL;
      const env = loadEnv();
      assert.equal(env.R2_BUCKET_NAME, "clinic-images");
      assert.equal(env.R2_PUBLIC_URL, "https://img.example.com");
    } finally {
      process.env = saved;
    }
  });
});

describe("clinic behaviour", () => {
  const sent: OutboundMessage[] = [];
  const provider: WhatsAppProvider = {
    async send(message) {
      sent.push(message);
      return { id: `mock_${crypto.randomUUID()}` };
    },
  };
  const notifications = createNotificationService(provider, "http://localhost:3000", { enqueue: async () => undefined });
  const booking = createBookingService(notifications);
  const bot = createBotService(booking, notifications);
  const queue = createQueueService(booking, notifications);
  const cron = createCronService(notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const today = kolkataToday();
  // 10:00 in Kolkata: inside the 09:00 to 13:00 shift, before the 18:00 evening reminders.
  const morning = new Date(`${today}T04:30:00.000Z`);

  let clinicId = "";
  let mehtaId = "";
  let shahId = "";
  let owner: Awaited<ReturnType<typeof auth.requireStaff>>;
  let counter = 0;
  const nextPhone = () => `+9197${String(10000000 + ++counter)}`;
  const messages = () => collection<{ _id: string; appointmentId: string | null; template: string | null; status: string }>("messages");
  const countFor = (appointmentId: string, template: string) => messages().countDocuments({ appointmentId, template });

  function book(doctorId: string, visitDate: string, name: string, phone = nextPhone(), source: "walkin" | "whatsapp" | "web" = "whatsapp") {
    return booking.bookAndNotify({ clinicId, doctorId, visitDate, name, phone, age: 30, guardianName: null, source, consent: true });
  }

  /** Makes a booking look old enough that the "just booked" reminder pause no longer applies. */
  async function ageBooking(appointmentId: string) {
    await collection<{ _id: string; createdAt: string }>("appointments").updateOne(
      { _id: appointmentId },
      { $set: { createdAt: new Date(morning.getTime() - 24 * 60 * 60 * 1000).toISOString() } },
    );
  }

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = await findClinicBySlug("city-clinic");
    assert.ok(clinic);
    clinicId = clinic.id;
    const doctors = await listDoctors(clinicId);
    mehtaId = doctors.find((d) => d.name.includes("Mehta"))?.id ?? "";
    shahId = doctors.find((d) => d.name.includes("Shah"))?.id ?? "";
    for (const id of [mehtaId, shahId]) {
      await replaceSchedules(id, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "09:00", endTime: "13:00", maxTokens: 60 })));
    }
    owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
  });

  after(async () => {
    await closeDatabase();
  });

  beforeEach(() => {
    sent.length = 0;
  });

  test("a family sharing a phone keeps separate patients and names", async () => {
    const phone = nextPhone();
    const mother = await book(mehtaId, today, "Asha Sharma", phone);
    const son = await book(mehtaId, today, "Ravi Sharma", phone);
    assert.equal(mother.patientName, "Asha Sharma");
    assert.equal(son.patientName, "Ravi Sharma");
    assert.notEqual(mother.patientId, son.patientId);
  });

  test("the nightly clean-up keeps visits and prescriptions for 3 years, whatever the clinic's setting", async () => {
    const recent = await book(mehtaId, today, "Two Years Ago");
    const old = await book(mehtaId, today, "Four Years Ago");
    const visits = collection<{ _id: string; visitDate: string; status: string; digitalRx?: unknown }>("appointments");
    await visits.updateOne({ _id: recent.id }, { $set: { visitDate: addDays(today, -1000), status: "done", digitalRx: { medicines: [], advice: "Rest" } } });
    await visits.updateOne({ _id: old.id }, { $set: { visitDate: addDays(today, -1200), status: "done" } });
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { retentionDays: 365 } });
    await cron.run(morning);
    assert.ok((await visits.findOne({ _id: recent.id }))?.digitalRx, "a visit under 3 years old stays, with its prescription");
    assert.equal(await visits.findOne({ _id: old.id }), null, "an older visit is removed");
  });

  test("a doctor's registration number is optional on a prescription, and kept once typed", async () => {
    const doctors = collection<{ _id: string; registrationNumber?: string | null }>("doctors");
    await doctors.updateOne({ _id: mehtaId }, { $set: { registrationNumber: null } });
    const visit = await book(mehtaId, today, "Reg Number");
    const rx = { advice: "Drink water", medicines: [{ medicineName: "Dolo 650", dosage: "", duration: "3 days", instruction: "" }] };
    const save = (registrationNumber?: string) => queue.savePrescription(owner, visit.id, { ...rx, ...(registrationNumber ? { registrationNumber } : {}) } as never);
    assert.equal((await save()).ok, true, "saved without a number");
    await assert.rejects(save("none"), /registration number/);
    await save("G-45213");
    assert.equal((await doctors.findOne({ _id: mehtaId }))?.registrationNumber, "G-45213");
    await save("G-99999");
    assert.equal((await doctors.findOne({ _id: mehtaId }))?.registrationNumber, "G-45213", "a saved number is changed only in the doctor's profile");
  });

  test("the same name on the same phone stays one patient", async () => {
    const phone = nextPhone();
    const first = await book(mehtaId, addDays(today, 1), "Meera Nair", phone);
    const second = await book(mehtaId, addDays(today, 2), "meera nair", phone);
    assert.equal(first.patientId, second.patientId);
  });

  test("a child on a family number can use the guardian already on file", async () => {
    const phone = nextPhone();
    await booking.bookAndNotify({ clinicId, doctorId: mehtaId, visitDate: today, name: "Kid One", phone, age: 7, guardianName: "Parent Name", source: "walkin", consent: true });
    const sibling = await booking.bookAndNotify({ clinicId, doctorId: mehtaId, visitDate: today, name: "Kid Two", phone, age: 5, guardianName: null, source: "walkin", consent: true });
    assert.equal(sibling.patientName, "Kid Two");
  });

  test("advance bookings do not use up the turn alert", async () => {
    const date = addDays(today, 5);
    const ids: string[] = [];
    for (const name of ["Early One", "Early Two", "Early Three"]) ids.push((await book(shahId, date, name)).id);
    for (const id of ids) assert.equal(await countFor(id, "turn_alert"), 0);
  });

  test("patients who booked in advance get their turn alert on the day", async () => {
    // Booked for a later day, so no alert was queued, and that day has now arrived.
    const date = addDays(today, 20);
    const first = await book(shahId, date, "Advance First");
    const second = await book(shahId, date, "Advance Second");
    assert.equal(await countFor(second.id, "turn_alert"), 0);
    await collection<{ _id: string; visitDate: string }>("appointments").updateMany(
      { _id: { $in: [first.id, second.id] } },
      { $set: { visitDate: today } },
    );
    await queue.setStatus(owner, first.id, "arrived");
    await queue.setStatus(owner, first.id, "in_consultation");
    assert.equal(await countFor(second.id, "turn_alert"), 1);
    await queue.setStatus(owner, first.id, "done");
    await queue.setStatus(owner, second.id, "cancelled");
  });

  test("a future visit cannot be started or handed off today", async () => {
    const future = await book(shahId, addDays(today, 3), "Future Visit");
    await assert.rejects(queue.setStatus(owner, future.id, "arrived"), { statusCode: 400 });
    await assert.rejects(queue.setStatus(owner, future.id, "in_consultation"), { statusCode: 400 });
    await assert.rejects(queue.handoff(owner, future.id, { targetDoctorId: mehtaId }), { statusCode: 400 });
    assert.equal((await findAppointment(clinicId, future.id))?.status, "booked");
  });

  test("consent names the clinic the patient is booking with", async () => {
    await updateClinic(clinicId, { name: "Sunrise Care" });
    const send = (text: string) => bot.handle("919811100001", text, `wamid.${crypto.randomUUID()}`);
    await send("BOOK city-clinic");
    await send("english"); // a new number is asked its language once
    await send("1");
    await send("1"); // first open day; "today" closes after the shift
    await send("Consent Person");
    await send("1");
    const consent = await send("35");
    assert.match(consent, /^\*Please check\*\n\nPatient: Consent Person, 35 years[\s\S]*\*Your consent\*\n\nSunrise Care will store/);
    assert.doesNotMatch(consent, /City Clinic/);
    assert.match(await send("Yes."), /Booking confirmed/, "ordinary punctuation is still a yes");
    await updateClinic(clinicId, { name: "City Clinic" });
  });

  test("a sender with no clinic actually receives the instructions", async () => {
    const reply = await bot.handle("919811100002", "Hello", `wamid.${crypto.randomUUID()}`);
    assert.match(reply, /Send BOOK/);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.to, "+919811100002");
    assert.doesNotMatch(sent[0]?.text ?? "", /city-clinic/);
  });

  test("CHANGE with no visit does not trap the patient", async () => {
    const send = (text: string) => bot.handle("919811100003", text, `wamid.${crypto.randomUUID()}`);
    await send("BOOK city-clinic");
    await send("english"); // a new number is asked its language once
    assert.match(await send("change"), /no upcoming visit/i);
    assert.match(await send("menu"), /How can we help/);
  });

  test("the bot does not invent hours or facilities", async () => {
    await updateClinic(clinicId, { operatingHours: null, facilities: null });
    const send = (text: string) => bot.handle("919811100004", text, `wamid.${crypto.randomUUID()}`);
    await send("BOOK city-clinic");
    await send("english"); // a new number is asked its language once
    await collection<{ phoneE164: string; state: string }>("conversations").updateOne(
      { phoneE164: "+919811100004" },
      { $set: { state: "START" } },
    );
    assert.doesNotMatch(await send("timing"), /Monday - Saturday/);
    assert.doesNotMatch(await send("wheelchair"), /Wheelchair Accessible|Pharmacy/);
  });

  test("a low rating reaches the clinic inbox without the full phone", async () => {
    await book(mehtaId, addDays(today, 6), "Unhappy Patient", "+919811100005");
    const send = (text: string) => bot.handle("919811100005", text, `wamid.${crypto.randomUUID()}`);
    assert.match(await send("2"), /What went wrong/);
    const item = await collection<{ title: string; body: string; audience: string }>("inbox_items").findOne({ title: "Low patient rating" });
    assert.ok(item);
    assert.match(item.body, /Unhappy Patient/);
    assert.doesNotMatch(item.body, /9811100005/);
  });

  test("a lapsed plan pauses the bot without talking about billing", async () => {
    await updateClinic(clinicId, { subscriptionStatus: "past_due" });
    const reply = await bot.handle("919811100006", "BOOK city-clinic", `wamid.${crypto.randomUUID()}`);
    await updateClinic(clinicId, { subscriptionStatus: "active" });
    assert.match(reply, /paused/);
    assert.doesNotMatch(reply, /trial|plan|ClinicTurn admin/i);
  });

  test("an owner cannot claim another line, including the shared one", async () => {
    const otherId = crypto.randomUUID();
    await insertClinic({ id: otherId, slug: "other-line", name: "Other", address: null, phone: "+919811100099", whatsappPhoneNumberId: "100000000001" } as Parameters<typeof insertClinic>[0]);
    const base = { name: "City Clinic", address: null, phone: null, turnAlertAhead: 2 };
    // Connecting an own number is Enterprise; the line checks below are what this test is about.
    const planBefore = (await findClinicById(clinicId))?.plan;
    await updateClinic(clinicId, { plan: "enterprise" });
    await assert.rejects(auth.updateSettings(owner, { ...base, whatsappPhoneNumberId: "100000000001" }), { statusCode: 409 });
    process.env.WHATSAPP_PHONE_NUMBER_ID = "100000000002";
    process.env.WHATSAPP_SHARED_PHONE = "+919811100098";
    try {
      await assert.rejects(auth.updateSettings(owner, { ...base, whatsappPhoneNumberId: "100000000002" }), { statusCode: 409 });
      await assert.rejects(auth.updateSettings(owner, { ...base, phone: "+919811100098" }), { statusCode: 409 });
      await assert.rejects(auth.updateSettings(owner, { ...base, whatsappDisplayPhone: "+919811100098" }), { statusCode: 409 });
    } finally {
      delete process.env.WHATSAPP_PHONE_NUMBER_ID;
      delete process.env.WHATSAPP_SHARED_PHONE;
    }
    const saved = await auth.updateSettings(owner, { ...base, phone: "+917900000000", whatsappPhoneNumberId: "100000000003" });
    assert.equal(saved.clinic?.whatsappPhoneNumberId, "100000000003");
    await updateClinic(clinicId, { whatsappPhoneNumberId: null, plan: planBefore });
  });

  test("a failed once-only message stops retrying after a few rounds", async () => {
    const appointmentId = crypto.randomUUID();
    const input = { clinicId, appointmentId, template: "visit_reminder_today", templateParams: ["a"], to: "+919811100007" };
    let results: boolean[] = [];
    let id = "";
    for (let round = 0; round < 5; round += 1) {
      const queued = await enqueueOutbound(input);
      id = queued.id;
      results.push(queued.created);
      for (let attempt = 0; attempt < 3; attempt += 1) await markMessageFailed(id, "boom");
    }
    assert.deepEqual(results, [true, true, true, false, false]);
    assert.equal((await findOutbound(id))?.status, "failed");
  });

  test("delivery receipts move forward only and still count as sent", async () => {
    const appointmentId = crypto.randomUUID();
    const { id } = await enqueueOutbound({ clinicId, appointmentId, template: "follow_up_recall", templateParams: [], to: "+919811100008" });
    await markMessageSent(id, "wamid.receipts");
    await updateDeliveryStatus("wamid.receipts", "read");
    await updateDeliveryStatus("wamid.receipts", "delivered");
    await updateDeliveryStatus("wamid.receipts", "sent");
    assert.equal((await findOutbound(id))?.status, "read");
    assert.equal(await hasTemplate(appointmentId, "follow_up_recall"), true);
    await updateDeliveryStatus("wamid.receipts", "failed");
    assert.equal((await findOutbound(id))?.status, "read");
  });

  test("a queue outage falls back to a direct send without waiting per message", async () => {
    let enqueueCalls = 0;
    const local = createNotificationService(provider, "http://localhost:3000", {
      enqueue: async () => {
        enqueueCalls += 1;
        throw new Error("whatsapp enqueue timed out");
      },
    });
    await messages().deleteMany({ status: "queued" });
    for (let i = 0; i < 3; i += 1) await local.queueText({ clinicId, to: `+91981110010${i}`, text: `hi ${i}` });
    await local.deliverQueued(clinicId);
    assert.equal(enqueueCalls, 1);
    assert.equal(sent.length, 3);
  });

  test("reminders skip walk-ins, fresh bookings, and patients already here", async () => {
    await messages().deleteMany({ template: "reminder_today" });
    const due = await book(mehtaId, today, "Reminder Due");
    await ageBooking(due.id);
    const fresh = await book(mehtaId, today, "Just Booked");
    const walkIn = await book(mehtaId, today, "Walk In Now", undefined, "walkin");
    await ageBooking(walkIn.id);
    const arrived = await book(mehtaId, today, "Already Here");
    await ageBooking(arrived.id);
    await updateStatus(arrived.id, "arrived", {});
    // Tapped "I will come" on last evening's reminder: still the one reminder on the day.
    const confirmed = await book(mehtaId, today, "Said I Will Come");
    await ageBooking(confirmed.id);
    await setPatientReply(confirmed.id, "coming");
    // The fixed clock is earlier than these bookings' real creation time, so run at real age for "fresh".
    await collection<{ _id: string; createdAt: string }>("appointments").updateOne(
      { _id: fresh.id },
      { $set: { createdAt: new Date(morning.getTime() - 30 * 60 * 1000).toISOString() } },
    );
    await cron.run(morning);
    assert.equal(await countFor(due.id, "reminder_today"), 1);
    assert.equal(await countFor(fresh.id, "reminder_today"), 0);
    assert.equal(await countFor(walkIn.id, "reminder_today"), 0);
    assert.equal(await countFor(arrived.id, "reminder_today"), 0);
    assert.equal(await countFor(confirmed.id, "reminder_today"), 1);
  });

  test("no morning reminder once the doctor's last shift is over", async () => {
    const late = await book(shahId, today, "After Hours");
    await ageBooking(late.id);
    // 22:00 in Kolkata.
    await cron.run(new Date(`${today}T16:30:00.000Z`));
    assert.equal(await countFor(late.id, "reminder_today"), 0);
  });

  test("patients on a leave day get no reminder for it", async () => {
    const date = addDays(today, 7);
    const visit = await book(shahId, date, "Leave Day");
    await ageBooking(visit.id);
    await insertLeave(shahId, date, "Conference");
    await cron.run(new Date(`${addDays(today, 6)}T13:30:00.000Z`));
    assert.equal(await countFor(visit.id, "reminder_tomorrow"), 0);
  });

  test("tomorrow's reminder goes out in the evening, never late at night", async () => {
    const date = addDays(today, 9);
    const visit = await book(shahId, date, "Night Owl");
    await ageBooking(visit.id);
    await cron.run(new Date(`${addDays(today, 8)}T17:00:00.000Z`)); // 22:30 in Kolkata
    assert.equal(await countFor(visit.id, "reminder_tomorrow"), 0, "too late");
    await cron.run(new Date(`${addDays(today, 8)}T13:30:00.000Z`)); // 19:00 in Kolkata
    assert.equal(await countFor(visit.id, "reminder_tomorrow"), 1);
  });

  test("a lapsed clinic sends no scheduled messages", async () => {
    const visit = await book(mehtaId, today, "Lapsed Reminder");
    await ageBooking(visit.id);
    await updateClinic(clinicId, { subscriptionStatus: "past_due" });
    await cron.run(morning);
    await updateClinic(clinicId, { subscriptionStatus: "active" });
    assert.equal(await countFor(visit.id, "reminder_today"), 0);
  });

  test("cron closes open visits from past days", async () => {
    const stale = await book(mehtaId, addDays(today, 8), "Stale Visit");
    await collection<{ _id: string; visitDate: string }>("appointments").updateOne({ _id: stale.id }, { $set: { visitDate: addDays(today, -2) } });
    await cron.run(morning);
    assert.equal((await findAppointment(clinicId, stale.id))?.status, "no_show");
  });

  test("a rebooked patient gets no recall, and others get a link that can book", async () => {
    const rebooked = await book(mehtaId, today, "Already Rebooked");
    await book(mehtaId, addDays(today, 9), "Already Rebooked", rebooked.patientPhone);
    const recalled = await book(shahId, today, "Needs Recall");
    for (const visit of [rebooked, recalled]) {
      await updateStatus(visit.id, "done", {});
      await recordFollowUp(visit.id, today, "internal note about the patient");
    }
    await cron.run(morning);
    assert.equal(await countFor(rebooked.id, "follow_up_recall"), 0);
    assert.equal((await findAppointment(clinicId, rebooked.id))?.followUpStatus, "booked");
    const row = await collection<{ appointmentId: string; template: string; templateParams: string[] }>("messages").findOne({ appointmentId: recalled.id, template: "follow_up_recall" });
    assert.ok(row);
    assert.equal(row.templateParams[1], "Shah", "the template already says Dr.");
    assert.match(row.templateParams[3] ?? "", /^https:\/\/wa\.me\/\d+\?text=BOOK%20city-clinic$/);
    assert.doesNotMatch(row.templateParams.join(" "), /internal note/);
  });

  test("finishing with a recall date marks the follow-up as booked", async () => {
    const visit = await book(mehtaId, today, "Finish Followup");
    await queue.setStatus(owner, visit.id, "arrived");
    const serving = (await queue.queue(owner, mehtaId, today)).nowServing;
    if (serving) await queue.setStatus(owner, serving.id, "done");
    await queue.setStatus(owner, visit.id, "in_consultation");
    const result = await queue.finishWithFollowUp(owner, visit.id, { followUpDays: 10 });
    assert.equal(result.nextBooked, true);
    assert.equal((await findAppointment(clinicId, visit.id))?.followUpStatus, "booked");
  });

  test("a doctor can pause the queue for rounds: the room empties, nobody is called until resume", async () => {
    // Clear today's lane for Dr. Shah so this test owns it.
    for (const card of (await queue.queue(owner, shahId, today)).waiting) await queue.setStatus(owner, card.id, "cancelled");
    const serving = (await queue.queue(owner, shahId, today)).nowServing;
    if (serving) await queue.setStatus(owner, serving.id, "done");
    await book(shahId, today, "Pause One");
    await book(shahId, today, "Pause Two");
    const first = await queue.nextPatient(owner, shahId);
    assert.ok(first.appointmentId);

    await queue.pauseQueue(owner, shahId, { paused: true, finishCurrent: true, note: "Rounds" });
    const paused = await queue.queue(owner, shahId, today);
    assert.equal(paused.nowServing, null, "the visit in the room was finished");
    assert.equal(paused.waiting.length, 1, "the next patient keeps their place");
    assert.equal(paused.paused?.note, "Rounds");
    await assert.rejects(queue.nextPatient(owner, shahId), { statusCode: 409 });
    const slug = (await findClinicBySlug("city-clinic"))!.slug;
    assert.equal((await queue.publicQueue(slug, shahId, undefined)).doctorAway, true, "patients see the doctor stepped out");

    await queue.pauseQueue(owner, shahId, { paused: false });
    assert.equal((await queue.queue(owner, shahId, today)).paused, null);
    const next = await queue.nextPatient(owner, shahId);
    assert.ok(next.appointmentId, "calling works again after resume");
    await queue.setStatus(owner, next.appointmentId!, "done");
  });

  test("renewing the same plan early keeps the paid days", async () => {
    const admin = await auth.requireStaff(`Bearer ${(await auth.login("admin@clinicqueue.test", "admin12345")).token}`);
    const paidUntil = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    await updateClinic(clinicId, { plan: "pro", subscriptionStatus: "active", planExpiresAt: paidUntil.toISOString() });
    await createAdminClinicService().approvePlan(admin, clinicId, { plan: "pro", billingMonths: 1 });
    const renewed = (await findClinicBySlug("city-clinic"))?.planExpiresAt;
    assert.equal(renewed, planExpiresAtFromMonths(1, paidUntil));
    await updateClinic(clinicId, { planExpiresAt: null });
  });

  test("approving Pro during the free trial keeps the trial; the paid month starts after it", async () => {
    const admin = await auth.requireStaff(`Bearer ${(await auth.login("admin@clinicqueue.test", "admin12345")).token}`);
    const trialEnd = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000);
    await updateClinic(clinicId, { plan: "pro", subscriptionStatus: "trialing", trialEndsAt: trialEnd.toISOString(), planExpiresAt: null });
    await createAdminClinicService().approvePlan(admin, clinicId, { plan: "pro", billingMonths: 1 });
    const after = (await findClinicBySlug("city-clinic"))!;
    assert.equal(after.subscriptionStatus, "active");
    assert.equal(after.planExpiresAt, planExpiresAtFromMonths(1, trialEnd));
    // Moving up to Enterprise is a different plan: it starts now.
    await updateClinic(clinicId, { plan: "pro", subscriptionStatus: "trialing", trialEndsAt: trialEnd.toISOString(), planExpiresAt: null });
    const before = Date.now();
    await createAdminClinicService().approvePlan(admin, clinicId, { plan: "enterprise", billingMonths: 1 });
    const enterpriseEnd = new Date((await findClinicBySlug("city-clinic"))!.planExpiresAt!).getTime();
    assert.ok(enterpriseEnd < new Date(planExpiresAtFromMonths(1, new Date(before + 60_000))).getTime());
    await updateClinic(clinicId, { plan: "pro", subscriptionStatus: "active", planExpiresAt: null });
  });

  test("clinics whose trial was cut short by an early approval get those days back, once", async () => {
    const { collection } = await import("../db/database.ts");
    const { returnLostProTrials } = await import("../services/clinic/plan-activation.ts");
    const day = 24 * 60 * 60 * 1000;
    // Signed up 10 days ago (trial to day 60), paid 1 month approved today, which ended the trial.
    const createdAt = new Date(Date.now() - 10 * day);
    const paidEnd = new Date(planExpiresAtFromMonths(1, new Date()));
    await collection("clinics").updateOne(
      { _id: clinicId } as never,
      { $set: { createdAt: createdAt.toISOString(), planChosenAt: createdAt.toISOString(), plan: "pro", subscriptionStatus: "active", planExpiresAt: paidEnd.toISOString(), billingPeriodMonths: 1 }, $unset: { trialCreditChecked: "" } },
    );
    const first = await returnLostProTrials();
    assert.equal(first.repaired, 1);
    const fixed = new Date((await findClinicBySlug("city-clinic"))!.planExpiresAt!).getTime();
    // About 50 lost days are added back.
    assert.ok(fixed - paidEnd.getTime() > 45 * day && fixed - paidEnd.getTime() < 55 * day);
    const again = await returnLostProTrials();
    assert.equal(again.repaired, 0);
    assert.equal(new Date((await findClinicBySlug("city-clinic"))!.planExpiresAt!).getTime(), fixed);
    await updateClinic(clinicId, { planExpiresAt: null });
  });
});

test("an empty JSON body is accepted where no body is needed, and password rules reach the user", async () => {
  const Fastify = (await import("fastify")).default;
  const { serializerCompiler, validatorCompiler } = await import("@fastify/type-provider-zod");
  const { z } = await import("zod/v4");
  const { registerRawJsonBody } = await import("../lib/raw-body.ts");
  const { passwordField, PASSWORD_RULE_MESSAGES } = await import("../lib/validation.ts");
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerRawJsonBody(app);
  // Same mapping as app.ts: only a password rule is shown, everything else stays generic.
  app.setErrorHandler((error, _request, reply) => {
    const issues = Array.isArray((error as { validation?: unknown[] }).validation) ? (error as { validation: Array<{ message?: string }> }).validation : [];
    const rule = issues.map((issue) => issue.message ?? "").find((message) => PASSWORD_RULE_MESSAGES.has(message));
    reply.status(400).send({ error: rule ?? "Invalid request" });
  });
  app.post("/bare", async () => ({ ok: true }));
  app.post("/pw", { schema: { body: z.object({ password: passwordField }) } }, async () => ({ ok: true }));
  await app.ready();
  const bare = await app.inject({ method: "POST", url: "/bare", headers: { "content-type": "application/json" } });
  assert.equal(bare.statusCode, 200);
  const weak = await app.inject({ method: "POST", url: "/pw", headers: { "content-type": "application/json" }, payload: { password: "short" } });
  assert.equal(weak.statusCode, 400);
  assert.equal(weak.json().error, "Password: use 8 to 128 characters.");
  const missing = await app.inject({ method: "POST", url: "/pw", headers: { "content-type": "application/json" } });
  assert.equal(missing.json().error, "Invalid request");
  await app.close();
});

test("rate limits use an address a visitor cannot fake", async () => {
  const Fastify = (await import("fastify")).default;
  const { clientIp } = await import("../lib/client-ip.ts");
  const hops = 1;
  // Same trust rule app.ts builds from TRUST_PROXY=1: only the platform proxy's own entry is believed.
  const app = Fastify({ trustProxy: (_address: string, hop: number) => hop < hops });
  app.get("/ip", async (request) => ({ ip: request.ip, client: clientIp(request) }));
  await app.ready();
  const saved = process.env.PROXY_SHARED_SECRET;
  process.env.PROXY_SHARED_SECRET = "s".repeat(32);
  try {
    // A browser calling the API directly adds a fake hop; the platform proxy appends the real one.
    const direct = await app.inject({ url: "/ip", remoteAddress: "10.0.0.1", headers: { "x-forwarded-for": "6.6.6.6, 49.36.1.20" } });
    assert.equal(direct.json().client, "49.36.1.20");
    // The clinic app vouches for its visitor with the shared secret.
    const vouched = await app.inject({
      url: "/ip",
      remoteAddress: "10.0.0.1",
      headers: { "x-forwarded-for": "76.76.21.9", "x-clinicturn-client-ip": "49.36.1.21", "x-clinicturn-proxy-secret": "s".repeat(32) },
    });
    assert.equal(vouched.json().client, "49.36.1.21");
    // Without the right secret, the claimed address is ignored.
    const forged = await app.inject({
      url: "/ip",
      remoteAddress: "10.0.0.1",
      headers: { "x-forwarded-for": "49.36.1.22", "x-clinicturn-client-ip": "1.1.1.1", "x-clinicturn-proxy-secret": "wrong" },
    });
    assert.equal(forged.json().client, "49.36.1.22");
    const junk = await app.inject({
      url: "/ip",
      remoteAddress: "10.0.0.1",
      headers: { "x-forwarded-for": "49.36.1.23", "x-clinicturn-client-ip": "not-an-ip", "x-clinicturn-proxy-secret": "s".repeat(32) },
    });
    assert.equal(junk.json().client, "49.36.1.23");
  } finally {
    if (saved === undefined) delete process.env.PROXY_SHARED_SECRET;
    else process.env.PROXY_SHARED_SECRET = saved;
    await app.close();
  }
});
