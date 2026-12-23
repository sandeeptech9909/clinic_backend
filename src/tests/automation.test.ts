import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "@fastify/type-provider-zod";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { DEFAULT_AUTOMATION, PLAN_LIMITS, planPeriodPrice, type StaffRecord } from "../domain.ts";
import { botKeyword, dayLabel, isConsent, parseChoice } from "../lib/bot-i18n.ts";
import { addDays, addMonths, kolkataToday, overlappingShiftDay } from "../lib/dates.ts";
import { registerRawJsonBody } from "../lib/raw-body.ts";
import { longestCourseDays, readRxToken, signRxToken } from "../lib/rx-link.ts";
import { findAppointment, learnedConsultMinutes, updateStatus } from "../repositories/appointment.repository.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { addCredits, chargeCredit, listCreditLedger, readCredits } from "../repositories/credit.repository.ts";
import { insertLeave, listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { registerBillingRoutes } from "../routes/clinic/billing.route.ts";
import { registerUploadRoutes } from "../routes/clinic/upload.route.ts";
import { createUploadController } from "../controllers/clinic/upload.controller.ts";
import { createUploadService } from "../services/clinic/upload.service.ts";
import type { StorageService } from "../services/storage/r2-storage.service.ts";
import { registerPublicQueueRoutes } from "../routes/public/public-queue.route.ts";
import { createPublicQueueController } from "../controllers/public/public-queue.controller.ts";
import type { AppInstance } from "../routes/types.ts";
import { createBillingController } from "../controllers/clinic/billing.controller.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createBillingService } from "../services/clinic/billing.service.ts";
import { createBookingService, describeDay } from "../services/clinic/booking.service.ts";
import { createPaymentService } from "../services/clinic/payment.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { renderPrescriptionPdf, scriptRuns } from "../services/clinic/rx-pdf.service.ts";
import { createCronService } from "../services/cron/cron.service.ts";
import { sendPlanExpiryNotices } from "../services/cron/plan-expiry.ts";
import { checkSystemHealth } from "../services/cron/system-alerts.ts";
import { listMessages } from "../repositories/message.repository.ts";
import { insertPayment } from "../repositories/payment.repository.ts";
import { createBotService } from "../services/whatsapp/bot.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { interactiveBody } from "../whatsapp/cloud.ts";
import type { OutboundMessage, WhatsAppProvider } from "../whatsapp/provider.ts";

describe("automation rules", () => {
  test("prices follow the public pricing page", () => {
    assert.equal(planPeriodPrice("pro", "INR", 1), 4499);
    assert.equal(planPeriodPrice("pro", "INR", 12), 44990, "a year is 10 months");
  });

  test("course lengths are read in English, Hinglish, and Indian scripts", () => {
    assert.equal(longestCourseDays(["5 days", "2 weeks"]), 14);
    assert.equal(longestCourseDays(["1 month"]), 30);
    assert.equal(longestCourseDays(["10 din", "3 महीने"]), 90);
    assert.equal(longestCourseDays(["as needed", ""]), null);
  });

  test("prescription links cannot be forged and they expire", () => {
    const token = signRxToken("visit-1", "secret-a", 1_000);
    assert.equal(readRxToken(token, "secret-a", 2_000), "visit-1");
    assert.equal(readRxToken(token, "secret-b", 2_000), null);
    assert.equal(readRxToken(token, "secret-a", 1_000 + 91 * 24 * 60 * 60 * 1000), null);
    assert.equal(readRxToken(`${token}x`, "secret-a", 2_000), null);
  });

  test("bot words work in each language and tapped choices parse", () => {
    assert.equal(botKeyword("रद्द"), "cancel");
    assert.equal(botKeyword("બંધ"), "stop");
    assert.equal(parseChoice("2. Tue 3 Nov"), 2);
    assert.equal(parseChoice("2026-12-31"), null);
    assert.equal(isConsent("हाँ"), true);
    assert.equal(isConsent("1. Yes"), true);
    assert.equal(isConsent("2. No"), false);
    assert.equal(isConsent("no"), false);
    assert.match(dayLabel("2026-11-03", "en"), /3 Nov/);
  });

  test("choices become buttons or a list within Meta's limits", () => {
    const three = interactiveBody({ to: "+919800000000", text: "x", interactive: { prompt: "Pick", options: ["1. A", "2. B", "3. C"] } } as OutboundMessage);
    assert.equal(three.interactive.type, "button");
    const five = interactiveBody({ to: "+919800000000", text: "x", interactive: { prompt: "Pick", options: ["1. a", "2. b", "3. c", "4. d", "5. a long option title that goes past the limit"] } } as OutboundMessage);
    assert.equal(five.interactive.type, "list");
    const rows = (five.interactive.action as { sections: Array<{ rows: Array<{ title: string }> }> }).sections[0]?.rows ?? [];
    assert.ok(rows.every((row) => row.title.length <= 24));
  });

  test("mixed-script text is split per font", () => {
    assert.deepEqual(scriptRuns("Asha शर्मा").map((run) => run.script), ["latin", "devanagari"]);
    assert.deepEqual(scriptRuns("દર્દી 12").map((run) => run.script), ["gujarati", "latin"]);
  });

  test("overlapping shifts are found, back-to-back ones are fine", () => {
    assert.equal(overlappingShiftDay([{ weekday: 1, startTime: "10:00", endTime: "14:00" }, { weekday: 1, startTime: "12:00", endTime: "15:00" }]), 1);
    assert.equal(overlappingShiftDay([{ weekday: 1, startTime: "09:00", endTime: "13:00" }, { weekday: 1, startTime: "13:00", endTime: "15:00" }]), null);
    assert.equal(overlappingShiftDay([{ weekday: 1, startTime: "09:00", endTime: "13:00" }, { weekday: 2, startTime: "10:00", endTime: "12:00" }]), null);
  });

  test("addMonths keeps to the month's last day", () => {
    assert.equal(addMonths("2027-01-31", 1), "2027-02-28");
    assert.equal(addMonths("2026-11-15", 3), "2027-02-15");
  });
});

describe("automation against a database", () => {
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
  const queue = createQueueService(booking, notifications, { rxLink: (id) => `http://api.test/public/rx?token=${signRxToken(id, "s")}`, invoiceLink: (id) => `http://api.test/public/invoice?t=${id}` });
  const cron = createCronService(notifications);
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const today = kolkataToday();
  const morning = new Date(`${today}T04:30:00.000Z`);
  const evening = new Date(`${today}T15:00:00.000Z`);

  let clinicId = "";
  let mehtaId = "";
  let shahId = "";
  let owner: StaffRecord;
  let counter = 0;
  const nextPhone = () => `+9196${String(20000000 + ++counter)}`;
  const count = (appointmentId: string, template: string) =>
    collection<{ appointmentId: string; template: string }>("messages").countDocuments({ appointmentId, template });
  const say = (phone: string) => (text: string) => bot.handle(phone.slice(1), text, `wamid.${crypto.randomUUID()}`);
  const book = (doctorId: string, visitDate: string, name: string, phone = nextPhone()) =>
    booking.bookAndNotify({ clinicId, doctorId, visitDate, name, phone, age: 30, guardianName: null, source: "whatsapp", consent: true });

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

  test("a missed visit gets one rebook message, and REBOOK moves it", async () => {
    const phone = nextPhone();
    const visit = await book(shahId, today, "Missed Patient", phone);
    await updateStatus(visit.id, "no_show", {});
    await cron.run(morning);
    await cron.run(morning);
    assert.equal(await count(visit.id, "no_show_rebook"), 1);
    const send = say(phone);
    const prompt = await send("rebook");
    assert.match(prompt, /new day/i);
    assert.match(prompt, /\n1\. /);
    assert.match(await send("2"), /moved/);
    assert.ok((await findAppointment(clinicId, visit.id))?.rescheduledToDate);
    assert.match(await send("rebook"), /could not find/);
  });

  test("STOP ends outreach but keeps visit messages, and START resumes", async () => {
    const phone = nextPhone();
    const visit = await book(shahId, today, "Stop Patient", phone);
    assert.match(await say(phone)("stop"), /no longer/);
    await updateStatus(visit.id, "no_show", {});
    await cron.run(morning);
    assert.equal(await count(visit.id, "no_show_rebook"), 0);
    assert.match(await say(phone)("start"), /back on/);
    await cron.run(morning);
    assert.equal(await count(visit.id, "no_show_rebook"), 1);
  });

  test("outreach waits for approved templates, working hours, and the clinic's switch", async () => {
    const visit = await book(mehtaId, today, "Gated Patient");
    await updateStatus(visit.id, "no_show", {});
    process.env.WHATSAPP_TOKEN = "live";
    await cron.run(morning);
    delete process.env.WHATSAPP_TOKEN;
    assert.equal(await count(visit.id, "no_show_rebook"), 0, "templates not approved yet");
    await cron.run(new Date(`${today}T17:00:00.000Z`)); // 22:30 in Kolkata
    assert.equal(await count(visit.id, "no_show_rebook"), 0, "too late in the evening");
    await auth.updateSettings(owner, { name: "City Clinic", address: null, phone: "+917900000000", turnAlertAhead: 2, automation: { noShowRebook: false } });
    await cron.run(morning);
    assert.equal(await count(visit.id, "no_show_rebook"), 0, "switched off");
    const saved = await auth.updateSettings(owner, { name: "City Clinic", address: null, phone: "+917900000000", turnAlertAhead: 2, automation: { noShowRebook: true } });
    assert.equal(saved.clinic?.automation?.noShowRebook, true);
    assert.equal(saved.clinic?.automation?.dailySummary, true, "other switches stay put");
  });

  test("CHANGE lists the visit on leave first, then moves it to another day and time; its place frees up", async () => {
    const phone = nextPhone();
    const leaveDay = addDays(today, 4);
    const onLeave = await book(mehtaId, leaveDay, "Leave Mover", phone);
    await book(shahId, addDays(today, 1), "Leave Mover", phone);
    await insertLeave(mehtaId, leaveDay, "Conference");
    const send = say(phone);
    const prompt = await send("change");
    // Two visits on one phone: the one on the doctor's leave day is listed first.
    assert.match(prompt, /1\. Leave Mover · Dr\. Mehta · .* · Queue no\. \d+/);
    assert.match(await send("1"), /Change date[\s\S]*What would you like to change/);
    assert.match(await send(`do:otherday:${onLeave.id}`), /Choose a new day/);
    const times = await send("1");
    const done = /Choose a time on/.test(times) ? await send("1") : times;
    assert.match(done, /Visit moved/);
    assert.equal((await findAppointment(clinicId, onLeave.id))?.status, "cancelled", "its place is free");
  });

  test("the booking chat works in Hindi with tappable choices, and remembers the language", async () => {
    const phone = nextPhone();
    const send = say(phone);
    await send("BOOK city-clinic");
    await send("english"); // a new number is asked its language once
    const menu = await send("hindi");
    assert.match(menu, /किस डॉक्टर से/);
    const lastMessage = () => collection<{ to: string; interactive?: { options: string[] } | null; createdAt: string }>("messages").find({ to: phone }).sort({ createdAt: -1 }).limit(1).next();
    await send("1");
    assert.equal((await lastMessage())?.interactive?.options.length, 6, "five days to tap, and a way to stop");
    assert.match(await send("1. x"), /मरीज़ का पूरा नाम/);
    assert.match(await send("आशा शर्मा"), /लिंग/);
    assert.match(await send("2. महिला"), /उम्र/);
    assert.match(await send("34"), /City Clinic .*हाँ/s);
    assert.match(await send("हाँ"), /पक्की/);
    await collection<{ phoneE164: string; updatedAt: string }>("conversations").updateOne({ phoneE164: phone }, { $set: { updatedAt: "2020-01-01T00:00:00.000Z" } });
    assert.match(await send("menu"), /हम आपकी क्या मदद/, "the language outlives the conversation, and a booked patient gets the full menu");
  });

  test("a patient who says they are at the clinic gets no more queue messages until the visit is done", async () => {
    const messages = (appointmentId: string, prefix: RegExp) =>
      collection<{ appointmentId: string; template: string }>("messages").countDocuments({ appointmentId, template: prefix } as never);
    const front = await book(shahId, today, "Front Of Line");
    const phone = nextPhone();
    const waiting = await book(shahId, today, "Waiting Room Patient", phone);
    const later = await book(shahId, today, "Still At Home");

    const reply = await say(phone)("I'm at the clinic");
    assert.match(reply, /Waiting Room Patient: marked as at the clinic/);
    assert.match(reply, /will not send more queue messages/);
    const row = await collection<{ status: string; arrivedAt: string | null }>("appointments").findOne({ _id: waiting.id } as never);
    assert.equal(row?.status, "arrived");
    assert.ok(row?.arrivedAt);
    assert.ok(await collection("inbox_items").findOne({ clinicId, title: "Patient is at the clinic" } as never), "the desk is told");

    // Doctor late: only those not at the clinic hear it.
    await queue.delay(owner, shahId, 20);
    assert.equal(await messages(waiting.id, /^delay/), 0);
    assert.equal(await messages(later.id, /^delay/), 1);
    await queue.delay(owner, shahId, 0);

    // The line moves: no "head to the clinic" for the one already there, nor "your turn" when called in.
    // (Booked second in line, it may have had its alert before saying so; no new one comes.)
    const alertsBefore = await messages(waiting.id, /^turn_alert/);
    await queue.setStatus(owner, front.id, "in_consultation");
    assert.equal(await messages(waiting.id, /^turn_alert/), alertsBefore);
    await queue.setStatus(owner, front.id, "done");
    await queue.setStatus(owner, waiting.id, "in_consultation");
    assert.equal(await messages(waiting.id, /^your_turn/), 0);
    assert.equal(await messages(front.id, /^your_turn/), 1, "a patient called from outside still hears it");

    // Typed in Hindi, with no visit today.
    assert.match(await say(nextPhone())("pahunch gaya"), /no visit booked for today|Send BOOK/);
  });

  test("a walk-in gets its queue number with no Cancel or Change date buttons", async () => {
    const walkIn = await booking.bookAndNotify({ clinicId, doctorId: shahId, visitDate: today, name: "Walk In Ravi", phone: nextPhone(), age: 30, guardianName: null, source: "walkin", consent: true });
    const online = await book(shahId, today, "Booked Online");
    assert.equal(await count(walkIn.id, "walkin_token"), 1);
    assert.equal(await count(walkIn.id, "visit_booked"), 0);
    assert.equal(await count(online.id, "visit_booked"), 1);
    const row = await collection<{ appointmentId: string; template: string; templateParams: string[] }>("messages").findOne({ appointmentId: walkIn.id, template: "walkin_token" } as never);
    assert.deepEqual(row?.templateParams.slice(0, 2), ["Walk In Ravi", "Dr. Shah"]);
  });

  test("ok, thanks and 👍 get no reply; 'kitne baje aana hai' gets the visit; a stray answer at consent asks again", async () => {
    const phone = nextPhone();
    await book(mehtaId, addDays(today, 3), "Quiet Patient", phone);
    for (const text of ["ok", "Thanks", "👍", "theek hai", "ok ji", "🙏🙏", "dhanyavad"]) {
      assert.equal(await say(phone)(text), "", text);
    }
    assert.match(await say(phone)("kitne baje aana hai?"), /Quiet Patient/);
    const { saveConversation, saveConversationLanguage } = await import("../repositories/conversation.repository.ts");
    const asking = nextPhone();
    await saveConversation({ clinicId, phoneE164: asking, state: "START", context: {} });
    await saveConversationLanguage(clinicId, asking, "en");
    assert.match(await say(asking)("kab aana hai"), /Timings|timings|reception/, "no visit: the clinic's timings");

    // Consent: a stray message asks again; only a clear No stops the booking.
    const fresh = nextPhone();
    await saveConversation({ clinicId, phoneE164: fresh, state: "CONSENT", context: { doctorId: mehtaId, visitDate: addDays(today, 23), name: "Sunita Devi", gender: "female", age: "52" } });
    await saveConversationLanguage(clinicId, fresh, "en");
    assert.match(await say(fresh)("Sunita Devi"), /Do you agree/);
    assert.match(await say(fresh)("haan"), /Booking confirmed/);
  });

  test("'How was your visit?' goes about 2 hours after the visit, not with the prescription and the bill", async () => {
    const { sendFeedbackRequests } = await import("../services/cron/feedback-requests.ts");
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { plan: "pro", googleReviewUrl: "https://g.page/r/city/review" } } as never);
    // Finish whoever an earlier test left with the doctor.
    await collection("appointments").updateMany({ doctorId: shahId, visitDate: today, status: "in_consultation" } as never, { $set: { status: "done" } } as never);
    const visit = await book(shahId, today, "Feedback Later");
    await queue.setStatus(owner, visit.id, "in_consultation");
    await queue.setStatus(owner, visit.id, "done");
    assert.equal(await count(visit.id, "nps_feedback"), 0, "not at once");
    const clinic = (await findClinicById(clinicId))!;
    const now = new Date();
    await sendFeedbackRequests(notifications, clinic, { minutes: 15 * 60 }, now);
    assert.equal(await count(visit.id, "nps_feedback"), 0, "not before 2 hours");
    await collection("appointments").updateOne({ _id: visit.id } as never, { $set: { completedAt: new Date(now.getTime() - 3 * 3600_000).toISOString() } } as never);
    await sendFeedbackRequests(notifications, clinic, { minutes: 22 * 60 }, now);
    assert.equal(await count(visit.id, "nps_feedback"), 0, "never at night");
    await sendFeedbackRequests(notifications, clinic, { minutes: 15 * 60 }, now);
    await sendFeedbackRequests(notifications, clinic, { minutes: 16 * 60 }, now);
    assert.equal(await count(visit.id, "nps_feedback"), 1, "once, 2 hours later");
  });

  test("a delay can be cleared without messaging anyone", async () => {
    await book(mehtaId, today, "Delay Patient");
    assert.ok((await queue.delay(owner, mehtaId, 15)).sent > 0);
    assert.equal((await queue.queue(owner, mehtaId, today)).delayMinutes, 15);
    const before = await collection("messages").countDocuments({ template: "delay_notice_v2" });
    assert.equal((await queue.delay(owner, mehtaId, 0)).sent, 0);
    assert.equal((await queue.queue(owner, mehtaId, today)).delayMinutes, 0);
    assert.equal(await collection("messages").countDocuments({ template: "delay_notice_v2" }), before);
    await assert.rejects(queue.delay(owner, mehtaId, 3), { statusCode: 400 });
  });

  test("a stranger's digit is not recorded as a rating", async () => {
    const phone = nextPhone();
    const send = say(phone);
    await collection("inbox_items").deleteMany({ title: "Low patient rating" });
    await send("BOOK city-clinic");
    await send("english"); // a new number is asked its language once
    await collection<{ phoneE164: string; state: string }>("conversations").updateOne({ phoneE164: phone }, { $set: { state: "START" } });
    assert.match(await send("2"), /How can we help/);
    assert.equal(await collection("inbox_items").countDocuments({ title: "Low patient rating" }), 0);
  });

  test("a message in Hindi script sets the language; Gujarati is no longer offered", async () => {
    const phone = nextPhone();
    await book(mehtaId, addDays(today, 2), "Hindi Patient", phone);
    assert.match(await say(phone)("मेनू"), /हम आपकी क्या मदद/);
    // A chat saved in Gujarati before is answered in English.
    const old = nextPhone();
    await book(mehtaId, addDays(today, 2), "Old Gujarati Patient", old);
    await collection("conversations").updateOne({ clinicId, phoneE164: old } as never, { $set: { language: "gu", state: "START", context: {}, updatedAt: new Date().toISOString() } } as never, { upsert: true });
    assert.match(await say(old)("menu"), /How can we help/);
  });

  test("wait estimates learn from real visit lengths once there are enough", async () => {
    const doctor = (await listDoctors(clinicId)).find((row) => row.id === shahId);
    assert.ok(doctor);
    assert.equal(await learnedConsultMinutes(shahId), null);
    const docs = collection<Record<string, unknown>>("appointments");
    for (let i = 0; i < 6; i += 1) {
      const start = new Date(Date.UTC(2026, 0, 1 + i, 5, 0));
      await docs.insertOne({
        _id: crypto.randomUUID() as never,
        clinicId,
        doctorId: shahId,
        patientId: crypto.randomUUID(),
        visitDate: `2026-01-${String(i + 1).padStart(2, "0")}`,
        tokenNo: 900 + i,
        status: "done",
        startedAt: start.toISOString(),
        // One visit left open for hours must not drag the estimate.
        completedAt: new Date(start.getTime() + (i === 5 ? 400 : 14) * 60_000).toISOString(),
      });
    }
    assert.equal(await learnedConsultMinutes(shahId), 14);
    const day = await describeDay(clinicId, shahId, today);
    assert.ok(day.doctor.avgConsultMinutes > 0);
  });

  test("the patient's queue page shows an estimated wait", async () => {
    const date = today;
    const a = await book(mehtaId, date, "Wait One");
    const view = await queue.publicQueue("city-clinic", mehtaId, a.tokenNo);
    assert.equal(view.yourToken?.tokenNo, a.tokenNo);
    assert.ok(view.yourToken && (view.yourToken.position === 0 ? view.yourToken.estWaitMinutes === null : (view.yourToken.estWaitMinutes ?? 0) > 0));
  });

  test("CANCEL on a family phone asks which visit, and cancels only that one", async () => {
    const phone = nextPhone();
    const father = await book(mehtaId, addDays(today, 50), "Ramesh Family", phone);
    const child = await book(mehtaId, addDays(today, 51), "Chotu Family", phone);
    const status = async (id: string) =>
      (await collection<{ _id: string; status: string }>("appointments").findOne({ _id: id }))?.status;

    const ask = await say(phone)("cancel");
    assert.match(ask, /Ramesh Family/);
    assert.match(ask, /Chotu Family/);
    assert.equal(await status(father.id), "booked");
    assert.equal(await status(child.id), "booked");

    // Picking a visit only asks; nothing is cancelled until the patient says yes.
    const confirm = await say(phone)("2");
    assert.match(confirm, /Cancel this visit\?[\s\S]*Chotu Family/);
    assert.equal(await status(child.id), "booked");
    const done = await say(phone)("yes");
    assert.match(done, new RegExp(`Queue no\\. ${child.tokenNo}`));
    assert.equal(await status(child.id), "cancelled");
    assert.equal(await status(father.id), "booked");

    // Only the father's visit is still open now.
    const left = await say(phone)("status");
    assert.match(left, /^\*Your visit\*/, "one visit left, so one card");
    assert.match(left, new RegExp(`Queue no\\.: ${father.tokenNo}\\nStatus: Booked`));
    assert.doesNotMatch(left, /Chotu Family/);
  });

  test("CHANGE on a family phone asks which visit, and moves only that one", async () => {
    const phone = nextPhone();
    const mother = await book(mehtaId, addDays(today, 54), "Sita Family", phone);
    const son = await book(mehtaId, addDays(today, 55), "Arjun Family", phone);
    const status = async (id: string) =>
      (await collection<{ _id: string; status: string }>("appointments").findOne({ _id: id }))?.status;

    const ask = await say(phone)("change");
    assert.match(ask, /Sita Family/);
    assert.match(ask, /Arjun Family/);
    assert.match(await say(phone)("2"), /Arjun Family[\s\S]*What would you like to change/);
    await say(phone)(`do:otherday:${son.id}`);
    const times = await say(phone)("1");
    assert.match(/Choose a time on/.test(times) ? await say(phone)("1") : times, /Visit moved/);
    assert.equal(await status(son.id), "cancelled");
    assert.equal(await status(mother.id), "booked");
  });

  test("a patient's own words reach the desk, and a voice note is answered without breaking the chat", async () => {
    const phone = nextPhone();
    await book(mehtaId, addDays(today, 56), "Talkative Patient", phone);
    await say(phone)("doctor kitne baje aayenge?");
    const confirm = await say(phone)("change");
    assert.match(confirm, /Change date/);
    // A voice note mid-chat gets a text-only hint, and the chat carries on after it.
    const hint = await bot.handle(phone.slice(1), "[voice note]", `wamid.${crypto.randomUUID()}`, undefined, "audio");
    assert.match(hint, /text only/);
    assert.match(await say(phone)("status"), /Talkative Patient/);

    const rows = (await listMessages(clinicId)).filter((row) => row.direction === "inbound" && row.patientName === "Talkative Patient");
    const bodies = rows.map((row) => row.body);
    assert.ok(bodies.includes("doctor kitne baje aayenge?"));
    assert.ok(bodies.includes("[voice note]"));
  });

  test("CANCEL can be backed out of, and a wrong reply asks again", async () => {
    const phone = nextPhone();
    const visit = await book(mehtaId, addDays(today, 52), "Second Thoughts", phone);
    // One visit: no list, straight to "Cancel this visit?".
    assert.match(await say(phone)("cancel"), /Cancel this visit\?[\s\S]*Second Thoughts/);
    assert.match(await say(phone)("7"), /Cancel this visit\?/, "an unclear answer asks again");
    assert.match(await say(phone)("nahi"), /nothing was cancelled/);
    const row = await collection<{ _id: string; status: string }>("appointments").findOne({ _id: visit.id });
    assert.equal(row?.status, "booked");
  });

  test("a suspended clinic's internal reason never reaches the patient", async () => {
    const phone = nextPhone();
    await book(mehtaId, addDays(today, 53), "Curious Patient", phone);
    await updateClinic(clinicId, { status: "suspended", statusReason: "Unpaid invoice INV-42" });
    try {
      const reply = await say(phone)("status");
      assert.doesNotMatch(reply, /Unpaid|INV-42/);
      assert.match(reply, /paused/);
    } finally {
      await updateClinic(clinicId, { status: "active", statusReason: null });
    }
  });

  test("reception cannot write a prescription", async () => {
    const visit = await book(mehtaId, today, "Rx Desk Patient");
    await assert.rejects(
      queue.savePrescription({ ...owner, role: "receptionist" }, visit.id, {
        diagnosis: "Fever",
        medicines: [{ medicineName: "Paracetamol 500mg", dosage: "1-1-1", duration: "3 days", instruction: "After food" }],
      }),
      { statusCode: 403 },
    );
    const row = await collection<{ _id: string; digitalRx: unknown }>("appointments").findOne({ _id: visit.id });
    assert.equal(row?.digitalRx ?? null, null);
  });

  test("a saved prescription gets a PDF link and a refill date for long courses", async () => {
    const visit = await book(mehtaId, today, "Rx Patient");
    await queue.savePrescription(owner, visit.id, {
      complaints: "Example visit note",
      diagnosis: "Hypertension",
      medicines: [{ medicineName: "Amlodipine 5mg", dosage: "1-0-0", duration: "30 days", instruction: "After food" }],
    });
    const row = await collection<{ _id: string; refillDueDate: string; refillStatus: string }>("appointments").findOne({ _id: visit.id });
    const saved = await collection<{ _id: string; digitalRx: { complaints?: string } }>("appointments").findOne({ _id: visit.id });
    assert.equal(saved?.digitalRx.complaints, "Example visit note");
    assert.equal(row?.refillDueDate, addDays(today, 27));
    assert.equal(row?.refillStatus, "pending");
    // Not paid yet: the prescription waits for the bill, then goes alone once the wait is over.
    assert.equal(await count(visit.id, "prescription_summary"), 0);
    const { releaseHeldAfterVisit } = await import("../services/clinic/after-visit.ts");
    await releaseHeldAfterVisit(notifications, (await findClinicById(clinicId))!, new Date(Date.now() + 31 * 60_000));
    const message = await collection<{ appointmentId: string; template: string; templateParams: string[] }>("messages").findOne({ appointmentId: visit.id, template: "prescription_summary" });
    assert.match(message?.templateParams.at(-1) ?? "", /PDF: http:\/\/api\.test\/public\/rx\?token=/);
    const token = (message?.templateParams.at(-1) ?? "").split("token=")[1] ?? "";
    assert.equal(await queue.prescriptionPdf(token, "wrong"), null);

    // Through the real route, since the router has its own limits on what a URL may carry.
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.setErrorHandler((error: { statusCode?: number }, _request, reply) => reply.status(error.statusCode ?? 500).send({ error: "failed" }));
    registerPublicQueueRoutes(app.withTypeProvider<ZodTypeProvider>() as unknown as AppInstance, createPublicQueueController(queue, "s"));
    await app.ready();
    const ok = await app.inject({ method: "GET", url: `/public/rx?token=${token}` });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers["content-type"], "application/pdf");
    assert.equal(ok.rawPayload.subarray(0, 5).toString(), "%PDF-");
    const forged = await app.inject({ method: "GET", url: `/public/rx?token=${token.slice(0, -2)}xx` });
    assert.equal(forged.statusCode, 404);
    await app.close();
  });

  test("after the visit the prescription and the bill go as one message, whichever comes first", async () => {
    const rx = { diagnosis: "Viral fever", medicines: [{ medicineName: "Paracetamol 650", dosage: "1-0-1", duration: "5 days", instruction: "After food" }] };
    // Prescription first, then the bill.
    const first = await book(mehtaId, today, "Summary Rx First");
    await queue.savePrescription(owner, first.id, rx);
    assert.equal(await count(first.id, "visit_summary"), 0, "waits for the bill");
    await queue.setPayment(owner, first.id, { consultationFee: 500, paymentStatus: "paid", paymentMode: "cash" });
    assert.equal(await count(first.id, "visit_summary"), 1);
    assert.equal(await count(first.id, "prescription_summary"), 0);
    assert.equal(await count(first.id, "payment_receipt"), 0);
    const summary = await collection<{ templateParams: string[] }>("messages").findOne({ appointmentId: first.id, template: "visit_summary" } as never);
    assert.equal(summary?.templateParams[5], "₹500");
    assert.match(summary?.templateParams[4] ?? "", /PDF: /);

    // The bill first, then the prescription.
    const second = await book(mehtaId, today, "Summary Bill First");
    await queue.setPayment(owner, second.id, { consultationFee: 300, paymentStatus: "paid", paymentMode: "upi" });
    assert.equal(await count(second.id, "payment_receipt"), 0, "waits for the prescription");
    await queue.savePrescription(owner, second.id, rx);
    assert.equal(await count(second.id, "visit_summary"), 1);

    // Paid, but the doctor writes no digital prescription: the bill goes alone after the wait.
    const third = await book(mehtaId, today, "Bill Only");
    await queue.setPayment(owner, third.id, { consultationFee: 200, paymentStatus: "paid", paymentMode: "cash" });
    const { releaseHeldAfterVisit } = await import("../services/clinic/after-visit.ts");
    await releaseHeldAfterVisit(notifications, (await findClinicById(clinicId))!, new Date(Date.now() + 10 * 60_000));
    assert.equal(await count(third.id, "payment_receipt"), 0, "not before the wait is over");
    await releaseHeldAfterVisit(notifications, (await findClinicById(clinicId))!, new Date(Date.now() + 31 * 60_000));
    assert.equal(await count(third.id, "payment_receipt"), 1);
    await releaseHeldAfterVisit(notifications, (await findClinicById(clinicId))!, new Date(Date.now() + 61 * 60_000));
    assert.equal(await count(third.id, "payment_receipt"), 1, "once");
    // A prescription written later goes alone, since the bill already went.
    await queue.savePrescription(owner, third.id, rx);
    assert.equal(await count(third.id, "prescription_summary"), 1);
    assert.equal(await count(third.id, "visit_summary"), 0);
  });

  test("a medicine added after saving: before sending it is just included, after sending the patient gets one update", async () => {
    const rx = (names: string[]) => ({ diagnosis: "Viral fever", medicines: names.map((medicineName) => ({ medicineName, dosage: "1-0-1", duration: "5 days", instruction: "After food" })) });
    // Remembered while the patient is still in the room, before paying: one message with both medicines.
    const early = await book(mehtaId, today, "Late Medicine Early");
    await queue.savePrescription(owner, early.id, rx(["Paracetamol 650"]));
    await queue.savePrescription(owner, early.id, rx(["Paracetamol 650", "Pan 40"]));
    await queue.setPayment(owner, early.id, { consultationFee: 400, paymentStatus: "paid", paymentMode: "cash" });
    const summary = await collection<{ templateParams: string[] }>("messages").findOne({ appointmentId: early.id, template: "visit_summary" } as never);
    assert.match(summary?.templateParams[3] ?? "", /Paracetamol 650.*Pan 40/);
    assert.equal(await count(early.id, "prescription_update"), 0, "nothing had gone yet, so no update");

    // Remembered after the summary went: one "Prescription updated" with the new list.
    await queue.savePrescription(owner, early.id, rx(["Paracetamol 650", "Pan 40", "Cetirizine 10"]));
    assert.equal(await count(early.id, "prescription_update"), 1);
    // Another change while that update is still waiting to go replaces it.
    await queue.savePrescription(owner, early.id, rx(["Paracetamol 650", "Pan 40", "Cetirizine 10", "ORS"]));
    assert.equal(await count(early.id, "prescription_update"), 1, "one update, not one per edit");
    const update = await collection<{ templateParams: string[] }>("messages").findOne({ appointmentId: early.id, template: "prescription_update" } as never);
    assert.match(update?.templateParams[3] ?? "", /ORS/);
    assert.equal(await count(early.id, "visit_summary"), 1);
  });

  test("a short course gets no refill reminder", async () => {
    const visit = await book(shahId, today, "Short Rx");
    await queue.savePrescription(owner, visit.id, {
      medicines: [{ medicineName: "Azithromycin", dosage: "1-0-0", duration: "5 days", instruction: "" }],
    });
    const row = await collection<{ _id: string; refillStatus: string | null }>("appointments").findOne({ _id: visit.id });
    assert.equal(row?.refillStatus, null);
  });

  test("a due refill sends once, and not if the patient is coming back", async () => {
    const due = await book(mehtaId, today, "Refill Due");
    const back = await book(mehtaId, today, "Refill Back");
    for (const visit of [due, back]) {
      await updateStatus(visit.id, "done", {});
      await collection<{ _id: string; refillDueDate: string; refillStatus: string }>("appointments").updateOne(
        { _id: visit.id },
        { $set: { refillDueDate: today, refillStatus: "pending" } },
      );
    }
    await book(mehtaId, addDays(today, 3), "Refill Back", back.patientPhone);
    await cron.run(morning);
    await cron.run(morning);
    assert.equal(await count(due.id, "refill_reminder"), 1);
    assert.equal(await count(back.id, "refill_reminder"), 0);
  });

  test("a periodic recall sends on its date without naming a condition, then moves on", async () => {
    const visit = await book(shahId, addDays(today, 30), "Chronic Patient");
    await updateStatus(visit.id, "cancelled", {});
    const set = await queue.setRecall(owner, visit.patientId, 3);
    assert.equal(set.nextRecallDate, addMonths(today, 3));
    const detail = await queue.patientDetail(owner, visit.patientId);
    assert.equal(detail.recallEveryMonths, 3);
    await collection<{ _id: string; nextRecallDate: string }>("patients").updateOne({ _id: visit.patientId }, { $set: { nextRecallDate: today } });
    await cron.run(morning);
    await cron.run(morning);
    const rows = await collection<{ to: string; template: string; templateParams: string[] }>("messages").find({ template: "chronic_recall", to: visit.patientPhone }).toArray();
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.templateParams[2] ?? "", /wa\.me/);
    const patient = await collection<{ _id: string; nextRecallDate: string }>("patients").findOne({ _id: visit.patientId });
    assert.equal(patient?.nextRecallDate, addMonths(today, 3));
    await queue.setRecall(owner, visit.patientId, null);
    assert.equal((await queue.patientDetail(owner, visit.patientId)).nextRecallDate, null);
  });

  test("doctors cannot change a recall", async () => {
    const doctor = await auth.requireStaff(`Bearer ${(await auth.login("doctor@cityclinic.test", "doctor12345")).token}`);
    const visit = await book(shahId, addDays(today, 31), "Recall Guard");
    await assert.rejects(queue.setRecall(doctor, visit.patientId, 3), { statusCode: 403 });
  });

  test("the owner gets one evening summary with totals and no patient names", async () => {
    const mail = collection<{ template: string; to: string; subject: string; contentHtml: string }>("mail_outbox");
    await mail.deleteMany({ template: "daily_summary" });
    await collection<{ _id: string; summarySentOn: string | null }>("clinics").updateOne({ _id: clinicId }, { $set: { summarySentOn: null } });
    const paid = await book(mehtaId, today, "Summary Secret Name");
    await collection<{ _id: string; paymentStatus: string; paymentMode: string; consultationFee: number }>("appointments").updateOne(
      { _id: paid.id },
      { $set: { paymentStatus: "paid", paymentMode: "cash", consultationFee: 500 } },
    );
    await cron.run(morning);
    assert.equal(await mail.countDocuments({ template: "daily_summary" }), 0, "too early");
    await cron.run(evening);
    await cron.run(evening);
    const rows = await mail.find({ template: "daily_summary" }).toArray();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.to, "owner@cityclinic.test");
    assert.match(rows[0]?.subject ?? "", /₹\d/);
    assert.doesNotMatch(JSON.stringify(rows[0]), /Summary Secret Name/);
  });

  test("paid plan owners are told before the period ends, once per notice", async () => {
    const mail = collection<{ template: string; to: string; subject: string }>("mail_outbox");
    await mail.deleteMany({ template: "plan_reminder" });
    const end = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    await updateClinic(clinicId, { subscriptionStatus: "active", plan: "pro", planExpiresAt: end, planExpiryMail: null });
    await sendPlanExpiryNotices();
    await sendPlanExpiryNotices();
    const rows = await mail.find({ template: "plan_reminder" }).toArray();
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.subject ?? "", /7 days/);
    await updateClinic(clinicId, { planExpiresAt: null, planExpiryMail: null });
  });

  test("the platform team hears about a spike in failures once an hour", async () => {
    const mail = collection<{ template: string; to: string; subject: string }>("mail_outbox");
    await mail.deleteMany({ template: "system_alert" });
    const messages = collection<Record<string, unknown>>("messages");
    const now = new Date();
    for (let i = 0; i < 6; i += 1) {
      await messages.insertOne({ _id: crypto.randomUUID() as never, clinicId, appointmentId: null, direction: "out", template: null, status: "failed", attempts: 3, createdAt: now.toISOString() });
    }
    await checkSystemHealth({}, now);
    await checkSystemHealth({}, now);
    const rows = await mail.find({ template: "system_alert" }).toArray();
    assert.ok(rows.length >= 1);
    assert.equal(new Set(rows.map((row) => row.to)).size, rows.length, "one mail per person");
    const inbox = await collection<{ audience: string; title: string; clinicId: string | null }>("inbox_items").findOne({ audience: "admin", title: /failed in the last hour/ as never });
    assert.equal(inbox?.clinicId, null);
    const later = new Date(now.getTime() + 61 * 60 * 1000);
    for (let i = 0; i < 6; i += 1) {
      await messages.insertOne({ _id: crypto.randomUUID() as never, clinicId, appointmentId: null, direction: "out", template: null, status: "failed", attempts: 3, createdAt: later.toISOString() });
    }
    await checkSystemHealth({}, later);
    assert.equal(await mail.countDocuments({ template: "system_alert" }), rows.length * 2, "repeats after an hour");
    await messages.deleteMany({ status: "failed" });
  });

  test("the health check reports when reminders last ran", async () => {
    await cron.run(morning);
    const { readHealth } = await import("../repositories/health.repository.ts");
    const health = await readHealth("redis://127.0.0.1:1");
    assert.equal(health.lastCronRunAt, morning.toISOString());
  });

  test("uploads run through the service with the same access rules", async () => {
    const stored: string[] = [];
    const storage = {
      uploadClinicImage: async (_clinic: string, kind: string) => {
        stored.push(kind);
        return { url: `http://img.test/${kind}.png`, key: kind };
      },
      uploadDoctorPhoto: async () => {
        stored.push("photo");
        return { url: "http://img.test/photo.png", key: "photo" };
      },
    } as unknown as StorageService;
    let actor: StaffRecord = owner;
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.setErrorHandler((error: { statusCode?: number }, _request, reply) => reply.status(error.statusCode ?? 500).send({ error: "failed" }));
    registerUploadRoutes(
      app.withTypeProvider<ZodTypeProvider>() as unknown as AppInstance,
      createUploadController(createUploadService(storage), async () => actor),
    );
    await app.ready();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
    const post = (url: string, data = png) => app.inject({ method: "POST", url, payload: { data } });

    const doctorBefore = (await listDoctors(clinicId)).find((row) => row.id === mehtaId);
    assert.equal((await post("/upload/logo")).statusCode, 200);
    assert.equal((await findClinicBySlug("city-clinic"))?.logoUrl, "http://img.test/logo.png");
    assert.equal((await post("/upload/banner")).statusCode, 200);
    assert.equal((await post(`/doctors/${mehtaId}/photo`)).statusCode, 200);
    const doctorAfter = (await listDoctors(clinicId)).find((row) => row.id === mehtaId);
    assert.equal(doctorAfter?.photoUrl, "http://img.test/photo.png");
    assert.equal(doctorAfter?.name, doctorBefore?.name);
    assert.deepEqual(stored, ["logo", "banner", "photo"]);

    assert.equal((await post("/upload/logo", Buffer.from("not an image file").toString("base64"))).statusCode, 400);
    actor = { ...owner, role: "receptionist" };
    assert.equal((await post("/upload/logo")).statusCode, 403);
    actor = { ...owner, role: "doctor" };
    assert.equal((await post(`/doctors/${mehtaId}/photo`)).statusCode, 403);
    await app.close();
    await updateClinic(clinicId, { logoUrl: null, bannerUrl: null });
  });

  test("a booked patient who has not come hears once that their time passed, the same day", async () => {
    const at = (ist: string) => new Date(new Date(`${today}T${ist}:00.000+05:30`).getTime());
    // Booked at 10:00; the cron runs at clinic times, whatever the real clock says.
    const timed = async (name: string, slot = "10:00 AM - 10:10 AM", phone = nextPhone()) => {
      const visit = await book(mehtaId, today, name, phone);
      await collection("appointments").updateOne({ _id: visit.id } as never, { $set: { timeSlot: slot } });
      return { id: visit.id, phone };
    };
    const absent = await timed("Absent Patient");
    const coming = await timed("Coming Patient");
    const here = await timed("Here Patient");
    const walkIn = await timed("Walk In Patient");
    await collection("appointments").updateOne({ _id: walkIn.id } as never, { $set: { source: "walkin" } });
    await say(coming.phone)("On my way");
    await updateStatus(here.id, "arrived", { arrivedAt: at("10:05").toISOString() });

    await cron.run(at("10:12"));
    assert.equal(await count(absent.id, "time_passed"), 0, "the time is still held");
    await cron.run(at("10:20"));
    await cron.run(at("10:25"));
    assert.equal(await count(absent.id, "time_passed"), 1, "once, after the time is lost");
    const message = await collection<{ templateParams: string[] }>("messages").findOne({ appointmentId: absent.id, template: "time_passed" } as never);
    assert.deepEqual(message?.templateParams.slice(0, 3), ["Absent Patient", "10:00 AM", "Dr. Mehta"]);
    assert.match(message?.templateParams[3] ?? "", /\/q\/city-clinic\/.+\?token=\d+$/);
    assert.equal(await count(coming.id, "time_passed"), 0, "they said they are on the way");
    assert.equal(await count(here.id, "time_passed"), 0, "already checked in");
    assert.equal(await count(walkIn.id, "time_passed"), 0, "a walk-in has no booked time");

    // Long after (the cron was down), or after the doctor's day: nothing.
    const old = await timed("Old Slot", "9:00 AM - 9:10 AM");
    const lateDay = await timed("Last Slot", "12:40 PM - 12:50 PM");
    await cron.run(at("10:30"));
    assert.equal(await count(old.id, "time_passed"), 0, "lost more than an hour ago");
    await cron.run(at("13:10"));
    assert.equal(await count(lateDay.id, "time_passed"), 0, "the doctor's shift is over");

    // The clinic's switch turns it off.
    const off = await timed("Switched Off", "11:00 AM - 11:10 AM");
    await auth.updateSettings(owner, { name: "City Clinic", address: null, phone: "+917900000000", turnAlertAhead: 2, automation: { timePassed: false } });
    await cron.run(at("11:20"));
    assert.equal(await count(off.id, "time_passed"), 0, "switched off");
    await auth.updateSettings(owner, { name: "City Clinic", address: null, phone: "+917900000000", turnAlertAhead: 2, automation: { timePassed: true } });
    await cron.run(at("11:21"));
    assert.equal(await count(off.id, "time_passed"), 1);
  });

  test("a doctor running late holds the booked time longer before the message", async () => {
    const { setDelay } = await import("../repositories/doctor.repository.ts");
    const at = (ist: string) => new Date(`${today}T${ist}:00.000+05:30`);
    const visit = await book(shahId, today, "Delay Patient");
    await collection("appointments").updateOne({ _id: visit.id } as never, { $set: { timeSlot: "11:30 AM - 11:40 AM" } });
    await setDelay(shahId, today, 30);
    await cron.run(at("11:50"));
    assert.equal(await count(visit.id, "time_passed"), 0, "held until 12:15 while the doctor is 30 minutes behind");
    await cron.run(at("12:20"));
    assert.equal(await count(visit.id, "time_passed"), 1);
    await setDelay(shahId, today, 0);
  });

  describe("message switches and WhatsApp credits", () => {
    const month = today.slice(0, 7);
    const setCredits = (credits: Record<string, unknown>) =>
      collection<{ _id: string }>("clinics").updateOne({ _id: clinicId }, { $set: { credits } });
    // The test queue only records jobs, so send what is waiting the way the worker would.
    const sendQueued = async () => {
      const rows = await collection<{ _id: string; clinicId: string; status: string }>("messages")
        .find({ clinicId, status: "queued" })
        .toArray();
      for (const row of rows) await notifications.sendOne(row._id).catch(() => undefined);
    };

    test("a message the clinic switched off is not queued or charged", async () => {
      await updateClinic(clinicId, { automation: { ...DEFAULT_AUTOMATION, bookingConfirmation: false } });
      await setCredits({ month, used: 0, extra: 0, extraUsed: 0, blocked: 0 });
      const visit = await book(mehtaId, addDays(today, 40), "Quiet Patient");
      assert.equal(await count(visit.id, "visit_booked"), 0);
      assert.equal((await readCredits(clinicId)).used, 0);
      await updateClinic(clinicId, { automation: DEFAULT_AUTOMATION });
    });

    test("each sent automatic message costs one credit; bot replies are free", async () => {
      await setCredits({ month, used: 0, extra: 0, extraUsed: 0, blocked: 0 });
      const phone = nextPhone();
      await sendQueued();
      await setCredits({ month, used: 0, extra: 0, extraUsed: 0, blocked: 0 });
      await book(mehtaId, addDays(today, 41), "Paying Patient", phone);
      await sendQueued();
      assert.equal((await readCredits(clinicId)).used, 1);
      await say(phone)("status");
      await sendQueued();
      assert.equal((await readCredits(clinicId)).used, 1);
    });

    test("with no credit left, messages stop and are counted; bought credits are used after the allowance", async () => {
      const allowance = PLAN_LIMITS.pro.monthlyMessageCredits;
      await setCredits({ month, used: allowance, extra: 0, extraUsed: 0, blocked: 0 });
      const stopped = await book(mehtaId, addDays(today, 42), "Blocked Patient");
      assert.equal(await count(stopped.id, "visit_booked"), 0);
      assert.equal((await readCredits(clinicId)).blocked, 1);

      assert.ok(await addCredits({ clinicId, credits: 2, kind: "grant", note: "test", by: "admin@test" }));
      const sentVisit = await book(mehtaId, addDays(today, 43), "Topped Patient");
      assert.equal(await count(sentVisit.id, "visit_booked"), 1);
      await sendQueued();
      const after = await readCredits(clinicId);
      assert.equal(after.extra, 1);
      assert.equal(after.extraUsed, 1);
      assert.equal(after.used, allowance);
    });

    test("an own number sends only after Meta approves its templates; then no credits and no ClinicTurn number", async () => {
      await sendQueued();
      const allowance = PLAN_LIMITS.pro.monthlyMessageCredits;
      await setCredits({ month, used: 0, extra: 0, extraUsed: 0, blocked: 0 });
      await updateClinic(clinicId, { whatsappChannelType: "dedicated", whatsappPhoneNumberId: "own-line-1", whatsappDisplayPhone: "+919812345670" });
      const { creditSummary } = await import("../services/clinic/credit.service.ts");
      const { clinicBookingWhatsAppDigits } = await import("../lib/booking-link.ts");

      // Waiting for approval: the ClinicTurn number sends and a credit is used.
      const before = sent.length;
      await book(mehtaId, addDays(today, 46), "Waiting Line Patient");
      await sendQueued();
      assert.equal(sent.slice(before).every((row) => !row.fromPhoneNumberId), true, "not from the own number yet");
      assert.equal((await readCredits(clinicId)).used, 1);
      assert.equal((await creditSummary((await findClinicById(clinicId))!)).ownNumber, false);
      assert.notEqual(clinicBookingWhatsAppDigits((await findClinicById(clinicId))!), "919812345670", "patients still see the shared number");

      // Approved: every message leaves from the clinic's own number, free of credits, even with none left.
      await updateClinic(clinicId, { whatsappOwnLineLiveAt: new Date().toISOString() });
      await setCredits({ month, used: allowance, extra: 0, extraUsed: 0, blocked: 0 });
      const live = sent.length;
      const visit = await book(mehtaId, addDays(today, 47), "Own Line Patient");
      assert.equal(await count(visit.id, "visit_booked"), 1, "no credits left, still sent");
      await sendQueued();
      assert.ok(sent.length > live);
      assert.equal(sent.slice(live).every((row) => row.fromPhoneNumberId === "own-line-1"), true, "only the own number");
      const after = await readCredits(clinicId);
      assert.deepEqual([after.used, after.blocked, after.extraUsed], [allowance, 0, 0], "nothing charged or blocked");
      assert.equal((await creditSummary((await findClinicById(clinicId))!)).ownNumber, true, "Settings says so");
      assert.equal(clinicBookingWhatsAppDigits((await findClinicById(clinicId))!), "919812345670", "patients now see the clinic's number");

      // A different number starts over on the ClinicTurn number until its templates are approved.
      await updateClinic(clinicId, { whatsappPhoneNumberId: "own-line-2" });
      assert.equal((await findClinicById(clinicId))!.whatsappOwnLineLiveAt, null);
      await updateClinic(clinicId, { whatsappChannelType: "shared", whatsappPhoneNumberId: null, whatsappDisplayPhone: null });
    });

    test("an own number goes live only when every template is approved", async () => {
      const { allTemplatesApproved } = await import("../services/whatsapp/template-admin.service.ts");
      assert.equal(allTemplatesApproved([{ status: "APPROVED", liveStatus: "APPROVED" }, { status: "PENDING", liveStatus: "PENDING" }]), false);
      assert.equal(allTemplatesApproved([{ status: "APPROVED", liveStatus: "APPROVED" }, { status: "APPROVED" }]), true);
      assert.equal(allTemplatesApproved([]), false);
    });

    test("messages still in the queue count against the last credits", async () => {
      await sendQueued();
      const allowance = PLAN_LIMITS.pro.monthlyMessageCredits;
      await setCredits({ month, used: allowance - 1, extra: 0, extraUsed: 0, blocked: 0 });
      // Nothing is sent between these bookings, so neither confirmation has been charged yet.
      const first = await book(mehtaId, addDays(today, 44), "Last Credit");
      const second = await book(mehtaId, addDays(today, 45), "Over The Line");
      assert.equal(await count(first.id, "visit_booked"), 1);
      assert.equal(await count(second.id, "visit_booked"), 0);
      assert.equal((await readCredits(clinicId)).blocked, 1);
      await sendQueued();
      assert.equal((await readCredits(clinicId)).used, allowance);
    });

    test("a new month resets the allowance but keeps bought credits", async () => {
      await setCredits({ month: "2000-01", used: 999999, extra: 7, extraUsed: 3, blocked: 9 });
      assert.equal(await chargeCredit(clinicId, month, 10), "plan");
      const state = await readCredits(clinicId);
      assert.deepEqual([state.month, state.used, state.extra, state.blocked], [month, 1, 7, 0]);
    });

    test("a message Meta bills as Marketing costs more credits", async () => {
      const { saveTemplateCategories } = await import("../repositories/pricing.repository.ts");
      const { clearPricingCache, templateCreditCost } = await import("../services/pricing/pricing.service.ts");
      await saveTemplateCategories({ no_show_rebook: "MARKETING" });
      clearPricingCache();
      assert.equal(await templateCreditCost("no_show_rebook"), 7);
      assert.equal(await templateCreditCost("visit_confirmed"), 1);
      await setCredits({ month, used: 0, extra: 0, extraUsed: 0, blocked: 0 });
      await chargeCredit(clinicId, month, 10, 7);
      assert.equal((await readCredits(clinicId)).used, 7);
      // Only 3 left in the allowance: a 7-credit message comes from bought credits instead.
      await setCredits({ month, used: 7, extra: 10, extraUsed: 0, blocked: 0 });
      assert.equal(await chargeCredit(clinicId, month, 10, 7), "extra");
      assert.equal((await readCredits(clinicId)).extra, 3);
    });

    test("an admin correction cannot take bought credits below zero", async () => {
      await setCredits({ month, used: 0, extra: 3, extraUsed: 0, blocked: 0 });
      assert.equal(await addCredits({ clinicId, credits: -5, kind: "adjust", by: "admin@test" }), false);
      assert.equal(await addCredits({ clinicId, credits: -3, kind: "adjust", by: "admin@test" }), true);
      assert.equal((await readCredits(clinicId)).extra, 0);
      const ledger = await listCreditLedger(clinicId);
      assert.equal(ledger[0]?.credits, -3);
    });
  });

  describe("online plan payment", () => {
    const secret = "whsec_test";
    let app: FastifyInstance;
    const realFetch = globalThis.fetch;
    let requests: Array<{ url: string; body: Record<string, unknown> }> = [];

    before(async () => {
      process.env.RAZORPAY_KEY_ID = "rzp_test_x";
      process.env.RAZORPAY_KEY_SECRET = "secret";
      process.env.RAZORPAY_WEBHOOK_SECRET = secret;
      app = Fastify();
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      registerRawJsonBody(app);
      registerBillingRoutes(
        app.withTypeProvider<ZodTypeProvider>() as unknown as AppInstance,
        createBillingController(createBillingService(), createPaymentService(), auth, async () => owner),
      );
      await app.ready();
      globalThis.fetch = (async (url: string, init: { body: string }) => {
        requests.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
        return new Response(JSON.stringify({ id: `plink_${requests.length}_${Date.now()}`, short_url: "https://rzp.io/i/test" }), { status: 200 });
      }) as typeof fetch;
    });

    after(async () => {
      globalThis.fetch = realFetch;
      delete process.env.RAZORPAY_KEY_ID;
      delete process.env.RAZORPAY_KEY_SECRET;
      delete process.env.RAZORPAY_WEBHOOK_SECRET;
      await app.close();
    });

    const deliver = (payload: unknown, signature?: string) => {
      const body = JSON.stringify(payload);
      return app.inject({
        method: "POST",
        url: "/billing/razorpay/webhook",
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": signature ?? createHmac("sha256", secret).update(body).digest("hex"),
        },
        body,
      });
    };
    const paidEvent = (id: string, amount: number) => ({
      event: "payment_link.paid",
      payload: { payment_link: { entity: { id, amount_paid: amount } }, payment: { entity: { id: "pay_1" } } },
    });

    test("a credit pack paid in full adds its credits once", async () => {
      requests = [];
      const before = (await readCredits(clinicId)).extra;
      const { createCreditPaymentLink } = await import("../services/clinic/payment.service.ts");
      const clinic = await findClinicBySlug("city-clinic");
      assert.ok(clinic);
      await createCreditPaymentLink(clinic, "credits_5k", { name: "Owner", email: "owner@test" });
      assert.equal(requests[0]?.body.amount, 1499 * 100);
      const linkId = (await collection<{ _id: string; kind?: string }>("payments").find({ kind: "credits" }).sort({ createdAt: -1 }).limit(1).toArray())[0]?._id;
      assert.ok(linkId);
      assert.equal((await deliver(paidEvent(linkId, 1499 * 100))).statusCode, 200);
      assert.equal((await deliver(paidEvent(linkId, 1499 * 100))).statusCode, 200);
      assert.equal((await readCredits(clinicId)).extra, before + 5000);
    });

    test("an admin price change is what the next payment link charges", async () => {
      const { createPricingService, DEFAULT_PRICING } = await import("../services/pricing/pricing.service.ts");
      const admin = { ...owner, role: "superadmin" as const, clinicId: null };
      const pricing = createPricingService();
      await assert.rejects(
        pricing.update(admin, {
          plans: DEFAULT_PRICING.plans,
          packs: DEFAULT_PRICING.packs.map((pack) => (pack.id === "credits_20k" ? { ...pack, priceInr: 1000 } : pack)),
          marketingCredits: 7,
        }),
        { statusCode: 400 },
      );
      await assert.rejects(pricing.update(owner, { plans: DEFAULT_PRICING.plans, packs: DEFAULT_PRICING.packs, marketingCredits: 7 }), {
        statusCode: 403,
      });
      await pricing.update(admin, {
        plans: { ...DEFAULT_PRICING.plans, pro: { monthly: 5499, annual: 52788, messages: 6000 } },
        packs: DEFAULT_PRICING.packs,
        marketingCredits: 7,
      });
      requests = [];
      await createPaymentService().paymentLink(owner, "pro", 1);
      assert.equal(requests[0]?.body.amount, 5499 * 100);
      const settings = await auth.settings(owner);
      assert.equal(settings.clinic?.planPrices?.pro, 5499);
      // Back to the defaults for the tests that follow.
      await pricing.update(admin, { plans: DEFAULT_PRICING.plans, packs: DEFAULT_PRICING.packs, marketingCredits: 7 });
    });

    test("the owner gets a link at the server's price", async () => {
      requests = [];
      const res = await createPaymentService().paymentLink(owner, "pro", 12);
      assert.equal(res.url, "https://rzp.io/i/test");
      assert.equal(requests[0]?.body.amount, 44990 * 100);
      assert.equal(requests[0]?.body.currency, "INR");
    });

    test("paying from the signup plan step brings the owner back to that step", async () => {
      requests = [];
      await createPaymentService().paymentLink(owner, "starter", 1, "onboarding");
      assert.match(String(requests[0]?.body.callback_url), /\/onboarding\/plan\?paid=1$/);
      requests = [];
      await createPaymentService().paymentLink(owner, "starter", 1);
      assert.match(String(requests[0]?.body.callback_url), /\/login$/);
    });

    test("a Razorpay payment opens the plan once, and a failed apply is retried instead of lost", async () => {
      const paid = (id: string, amountPaise: number) => ({
        event: "payment_link.paid",
        payload: { payment_link: { entity: { id, amount_paid: amountPaise } }, payment: { entity: { id: `pay_${id}` } } },
      });
      const payments = createPaymentService();
      const before = await findClinicById(clinicId);
      const status = async (id: string) => (await collection<{ _id: string; status: string }>("payments").findOne({ _id: id }))?.status;

      const good = `plink_${crypto.randomUUID().slice(0, 8)}`;
      // Pro, so plan limits do not switch off any of the seeded doctors.
      await insertPayment({ id: good, clinicId, plan: "pro", months: 1, amountPaise: 449900 });
      await payments.handleWebhook(paid(good, 449900));
      assert.equal(await status(good), "paid");
      const clinic = await findClinicById(clinicId);
      assert.equal(clinic?.plan, "pro");
      assert.equal(clinic?.subscriptionStatus, "active");
      const expiresAt = clinic?.planExpiresAt;
      // Razorpay delivers the same event again: nothing is added twice.
      await payments.handleWebhook(paid(good, 449900));
      assert.equal((await findClinicById(clinicId))?.planExpiresAt, expiresAt);

      // The plan cannot be applied (here, the clinic is gone): the link must not stay "paid" with nothing given.
      const broken = `plink_${crypto.randomUUID().slice(0, 8)}`;
      await insertPayment({ id: broken, clinicId: crypto.randomUUID(), plan: "pro", months: 1, amountPaise: 449900 });
      await assert.rejects(payments.handleWebhook(paid(broken, 449900)));
      assert.equal(await status(broken), "created");

      // A different amount never opens a plan.
      const short = `plink_${crypto.randomUUID().slice(0, 8)}`;
      await insertPayment({ id: short, clinicId, plan: "enterprise", months: 12, amountPaise: 9598800 });
      await payments.handleWebhook(paid(short, 100));
      assert.notEqual((await findClinicById(clinicId))?.plan, "enterprise");

      // Later tests expect the clinic as it was.
      await updateClinic(clinicId, {
        plan: before?.plan,
        subscriptionStatus: before?.subscriptionStatus,
        trialEndsAt: before?.trialEndsAt ?? null,
        trialDays: before?.trialDays,
        planExpiresAt: before?.planExpiresAt ?? null,
        billingPeriodMonths: before?.billingPeriodMonths ?? null,
      });
    });

    test("other roles cannot pay", async () => {
      await assert.rejects(createPaymentService().paymentLink({ ...owner, role: "receptionist" }, "pro", 1), { statusCode: 403 });
    });

    test("a forged event is refused and changes nothing", async () => {
      const res = await deliver(paidEvent("plink_x", 100), "bad-signature");
      assert.equal(res.statusCode, 401);
    });

    test("a paid event opens the plan once, even when repeated", async () => {
      await updateClinic(clinicId, { plan: "starter", subscriptionStatus: "past_due", planExpiresAt: null });
      await createPaymentService().paymentLink(owner, "pro", 1);
      const row = await collection<{ _id: string; clinicId: string; status: string }>("payments").find({ clinicId, status: "created" }).sort({ createdAt: -1 }).limit(1).next();
      assert.ok(row);
      assert.equal((await deliver(paidEvent(row._id, 4499 * 100))).statusCode, 200);
      const first = await findClinicBySlug("city-clinic");
      assert.equal(first?.plan, "pro");
      assert.equal(first?.subscriptionStatus, "active");
      assert.equal(first?.lastPaymentAmount, 4499);
      assert.equal((await deliver(paidEvent(row._id, 4499 * 100))).statusCode, 200);
      assert.equal((await findClinicBySlug("city-clinic"))?.planExpiresAt, first?.planExpiresAt, "a repeat must not add another month");
    });

    test("a wrong amount does not open the plan and warns the admin", async () => {
      await updateClinic(clinicId, { plan: "starter", subscriptionStatus: "past_due", planExpiresAt: null });
      await createPaymentService().paymentLink(owner, "enterprise", 12);
      const row = await collection<{ _id: string; clinicId: string; status: string }>("payments").find({ clinicId, status: "created" }).sort({ createdAt: -1 }).limit(1).next();
      assert.ok(row);
      await deliver(paidEvent(row._id, 100));
      assert.equal((await findClinicBySlug("city-clinic"))?.plan, "starter");
      assert.ok(await collection<{ title: string }>("inbox_items").findOne({ title: "Payment amount did not match" }));
      await updateClinic(clinicId, { plan: "pro", subscriptionStatus: "active" });
    });
  });

  test("a prescription PDF renders Hindi and Gujarati", async () => {
    const clinic = await findClinicBySlug("city-clinic");
    assert.ok(clinic);
    const visit = await book(shahId, addDays(today, 40), "आशा शर्मा");
    const appointment = await findAppointment(clinicId, visit.id);
    assert.ok(appointment);
    const pdf = await renderPrescriptionPdf({
      clinic,
      appointment,
      rx: {
        doctorName: "Dr. Shah",
        diagnosis: "Hypertension / उच्च रक्तचाप",
        advice: "નિયમિત ચાલવું, मीठा कम खाएं",
        followUpDays: 30,
        medicines: [{ medicineName: "Amlodipine 5mg", dosage: "1-0-0", duration: "30 days", instruction: "खाने के बाद" }],
      },
    });
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    if (process.env.RX_SAMPLE_PATH) writeFileSync(process.env.RX_SAMPLE_PATH, pdf);
  });

  test("Call next tells a booked patient waiting outside it is their turn, without a false arrival", async () => {
    const messages = (appointmentId: string, prefix: RegExp) =>
      collection<{ appointmentId: string; template: string }>("messages").countDocuments({ appointmentId, template: prefix } as never);
    const outside = await book(shahId, today, "Called From Outside");
    const arrivalsBefore = await collection("inbox_items").countDocuments({ clinicId, title: "Patient arrived", body: { $regex: "Called From Outside" } } as never);
    // Call next until this patient is in the room.
    for (let i = 0; i < 40; i += 1) {
      const row = await collection<{ status: string }>("appointments").findOne({ _id: outside.id } as never);
      if (row?.status === "in_consultation") break;
      const result = await queue.nextPatient(owner, shahId);
      if (!result.appointmentId) break;
    }
    const row = await collection<{ status: string; arrivedAt: string | null; startedAt: string | null }>("appointments").findOne({ _id: outside.id } as never);
    assert.equal(row?.status, "in_consultation");
    assert.ok(row?.arrivedAt && row.startedAt, "arrival and start are both recorded");
    assert.equal(await messages(outside.id, /^your_turn/), 1, "the your-turn message is queued");
    assert.equal(
      await collection("inbox_items").countDocuments({ clinicId, title: "Patient arrived", body: { $regex: "Called From Outside" } } as never),
      arrivalsBefore,
      "the desk is not told they arrived",
    );
    await queue.setStatus(owner, outside.id, "done");
  });

  test("marking a missed visit sends no rebook offer to a patient who stopped reminders", async () => {
    const { setMessagingOptOut } = await import("../repositories/patient.repository.ts");
    const stoppedPhone = nextPhone();
    const stopped = await book(shahId, today, "Stopped Reminders", stoppedPhone);
    await setMessagingOptOut(clinicId, stoppedPhone, true);
    await queue.setStatus(owner, stopped.id, "no_show");
    assert.equal(await collection("messages").countDocuments({ appointmentId: stopped.id, template: /no_show_rebook/ } as never), 0);

    const open = await book(shahId, today, "Still Wants Reminders");
    await queue.setStatus(owner, open.id, "no_show");
    assert.equal(await collection("messages").countDocuments({ appointmentId: open.id, template: /no_show_rebook/ } as never), 1, "others still get it");
  });
});

test("every WhatsApp template passes Meta's body rules", async () => {
  const { TEMPLATE_CATALOG, liveVersion, templateLintErrors } = await import("../whatsapp/template-catalog.ts");
  for (const template of TEMPLATE_CATALOG) {
    assert.deepEqual(templateLintErrors(liveVersion(template)), [], `${template.name} live`);
    if (template.next) {
      assert.deepEqual(templateLintErrors(template.next), [], `${template.name} next`);
    }
  }
  assert.deepEqual(templateLintErrors({ body: "{{1}} is late", examples: ["Dr A"] }).includes("starts with a variable"), true);
  assert.deepEqual(templateLintErrors({ body: "Queue: {{1}}", examples: ["x"] }).includes("ends with a variable"), true);
});

test("every template the code sends is in the catalog with the right param count", async () => {
  const { readFileSync, readdirSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { catalogByName, templateFullParamCount } = await import("../whatsapp/template-catalog.ts");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".service.ts")) files.push(path);
    }
  };
  walk("src/services");
  let seen = 0;
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/queueTemplate\(\{[\s\S]*?template: "([a-z0-9_]+)"[\s\S]*?params: \[([\s\S]*?)\],\n\s*\}\)/g)) {
      const name = match[1]!;
      const template = catalogByName(name);
      assert.ok(template, `${name} in ${file} is not in the catalog`);
      const params = match[2]!.replace(/\/\/.*$/gm, "");
      const depth = { value: 0 };
      let count = params.trim() ? 1 : 0;
      for (const char of params) {
        if ("([{".includes(char)) depth.value += 1;
        else if (")]}".includes(char)) depth.value -= 1;
        else if (char === "," && depth.value === 0) count += 1;
      }
      if (/,\s*$/.test(params)) count -= 1;
      const expected = templateFullParamCount(template);
      assert.equal(count, expected, `${name} in ${file} passes ${count} params, body has ${expected}`);
      seen += 1;
    }
  }
  assert.ok(seen >= 13, `found only ${seen} template sends`);
});

test("Meta token errors never come back as 401", async () => {
  const { listMessageTemplates } = await import("../whatsapp/meta-templates.ts");
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "bad", code: 190 } }), { status: 401 });
    await assert.rejects(listMessageTemplates("123", "t"), (error: { statusCode?: number }) => error.statusCode === 502);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "Invalid parameter", code: 100 } }), { status: 400 });
    await assert.rejects(listMessageTemplates("123", "t"), (error: { statusCode?: number }) => error.statusCode === 400);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a changed once-only template list replaces the stored index instead of stopping the API", async () => {
  const { closeDatabase: close, collection: col, ensureOnceOnlyIndex, openDatabase: open } = await import("../db/database.ts");
  await open({ ephemeral: true });
  try {
    // The index as older releases stored it, which also counted messages that carry no visit.
    const name = "once_per_outbound_appointment_template_v1";
    await col("messages").dropIndex(name);
    await col("messages").createIndex(
      { appointmentId: 1, template: 1, direction: 1 },
      { name, unique: true, partialFilterExpression: { direction: "out", template: { $in: ["visit_booked"] } } },
    );
    await ensureOnceOnlyIndex(["visit_booked"]);
    const replaced = (await col("messages").indexes()).find((row) => row.name === name);
    assert.deepEqual((replaced?.partialFilterExpression as { appointmentId?: unknown }).appointmentId, { $gt: "" });
    await ensureOnceOnlyIndex(["visit_booked", "time_passed"]);
    const index = (await col("messages").indexes()).find((row) => row.name === "once_per_outbound_appointment_template_v1");
    assert.deepEqual((index?.partialFilterExpression as { template: { $in: string[] } }).template.$in, ["visit_booked", "time_passed"]);
  } finally {
    await close();
  }
});
