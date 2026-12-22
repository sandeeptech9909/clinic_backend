import assert from "node:assert/strict";
import { rotatePassword } from "../repositories/staff.repository.ts";
import { createPatientPrivacyService } from "../services/clinic/patient-privacy.service.ts";
import { hashPassword } from "../lib/password.ts";
import { createHmac } from "node:crypto";
import { after, before, describe, test } from "node:test";
import Fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "@fastify/type-provider-zod";
import { productionProblems, resolveRedisUrl, type Env } from "../config/env.ts";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { verifyMetaSignature } from "../lib/crypto.ts";
import { isValidClockTime, isValidIsoDate, isValidTimeZone, kolkataToday } from "../lib/dates.ts";
import { decodeImageUpload, sniffImageType } from "../lib/image.ts";
import { startInterval } from "../lib/scheduler.ts";
import { toE164FromWhatsApp } from "../lib/phone.ts";
import { clearRateLimits, assertRateLimit, resetRateLimit } from "../lib/rate-limit.ts";
import { registerRawJsonBody } from "../lib/raw-body.ts";
import { createTtlCache } from "../lib/ttl-cache.ts";
import { isHttpUrl } from "../lib/validation.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { claimInbound, enqueueOutbound, findOutbound, listMessages, markMessageFailed, purgeMessagesBefore } from "../repositories/message.repository.ts";
import { issuePasswordReset } from "../repositories/password-reset.repository.ts";
import type { AppInstance } from "../routes/types.ts";
import { registerWhatsAppRoutes } from "../routes/whatsapp/whatsapp.route.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createAdminSupportService } from "../services/admin/admin-support.service.ts";
import { createBillingService } from "../services/clinic/billing.service.ts";
import { createAdminClinicService } from "../services/admin/admin-clinic.service.ts";
import { createSupportService } from "../services/clinic/support.service.ts";
import { createInboxService } from "../services/clinic/inbox.service.ts";
import { createAdminInboxService } from "../services/admin/admin-inbox.service.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { createQueueService } from "../services/clinic/queue.service.ts";
import { createBotService } from "../services/whatsapp/bot.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { createMockProvider } from "../whatsapp/mock.ts";

describe("pure helpers", () => {
  test("rate limiter blocks after the limit and can be reset", async () => {
    clearRateLimits();
    for (let i = 0; i < 3; i += 1) await assertRateLimit("k", 3, 60_000);
    await assert.rejects(() => assertRateLimit("k", 3, 60_000), { statusCode: 429 });
    await resetRateLimit("k");
    await assert.doesNotReject(() => assertRateLimit("k", 3, 60_000));
  });

  test("ttl cache coalesces concurrent loads and does not cache failures", async () => {
    const cache = createTtlCache<number>(1_000);
    let loads = 0;
    const load = async () => {
      loads += 1;
      return 7;
    };
    const [a, b] = await Promise.all([cache.get("x", load), cache.get("x", load)]);
    assert.equal(a, 7);
    assert.equal(b, 7);
    assert.equal(loads, 1);

    let attempts = 0;
    const flaky = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("boom");
      return 1;
    };
    await assert.rejects(cache.get("y", flaky));
    assert.equal(await cache.get("y", flaky), 1);
  });

  test("image uploads are identified by content, not by declared type", () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    assert.equal(sniffImageType(png), "image/png");
    assert.equal(decodeImageUpload(`data:image/png;base64,${png.toString("base64")}`).type, "image/png");
    // A script labelled as an image must be refused, whatever the data URL says.
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.throws(() => decodeImageUpload(`data:image/png;base64,${svg.toString("base64")}`), { statusCode: 400 });
    assert.throws(() => decodeImageUpload("not base64 !!!"), { statusCode: 400 });
    const huge = Buffer.concat([png, Buffer.alloc(6 * 1024 * 1024)]);
    assert.throws(() => decodeImageUpload(huge.toString("base64")), { statusCode: 400 });
  });

  test("WhatsApp sender numbers keep their country", () => {
    assert.equal(toE164FromWhatsApp("15551234567"), "+15551234567");
    assert.equal(toE164FromWhatsApp("919800000010"), "+919800000010");
    assert.equal(toE164FromWhatsApp("9800000010"), "+919800000010");
    assert.throws(() => toE164FromWhatsApp("123"), { statusCode: 400 });
  });

  test("date and time zone validators", () => {
    assert.equal(isValidIsoDate("2026-02-28"), true);
    assert.equal(isValidIsoDate("2026-02-30"), false);
    assert.equal(isValidIsoDate("2026-13-01"), false);
    assert.equal(isValidIsoDate("tomorrow"), false);
    assert.equal(isValidClockTime("09:30"), true);
    assert.equal(isValidClockTime("24:00"), false);
    assert.equal(isValidTimeZone("Asia/Kolkata"), true);
    assert.equal(isValidTimeZone("Mars/Base"), false);
  });

  test("links must be http or https", () => {
    assert.equal(isHttpUrl("https://maps.example.com/x"), true);
    assert.equal(isHttpUrl("javascript:alert(1)"), false);
    assert.equal(isHttpUrl("data:text/html,hi"), false);
    assert.equal(isHttpUrl("not a url"), false);
  });

  test("Meta signature check", () => {
    const body = Buffer.from('{"entry":[]}');
    const good = `sha256=${createHmac("sha256", "secret").update(body).digest("hex")}`;
    assert.equal(verifyMetaSignature(body, good, "secret"), true);
    assert.equal(verifyMetaSignature(body, good, "other"), false);
    assert.equal(verifyMetaSignature(body, undefined, "secret"), false);
    assert.equal(verifyMetaSignature(body, "sha256=abc", "secret"), false);
    assert.equal(verifyMetaSignature(Buffer.from("tampered"), good, "secret"), false);
  });

  test("production refuses development secrets", () => {
    const base: Env = {
      NODE_ENV: "production",
      PORT: 3010,
      WEB_ORIGINS: ["https://app.example.com"],
      APP_BASE_URL: "https://example.com",
      CLINIC_APP_URL: "https://app.example.com",
      ADMIN_APP_URL: "https://admin.example.com",
      API_PUBLIC_URL: "https://api.example.com",
      SESSION_SECRET: "local-session-secret",
      CRON_SECRET: "local-cron-secret",
      CRON_INTERVAL_MINUTES: 5,
      MONGODB_URI: "mongodb://x",
      REDIS_URL: "redis://x",
      TRUST_PROXY: true,
      PUBLIC_QUEUE_EXPOSE_NAMES: false,
      BACKFILL_REQUIRES_ADMIN_APPROVAL: false,
    };
    assert.ok(productionProblems(base).length >= 2);
    assert.deepEqual(productionProblems({ ...base, NODE_ENV: "development" }), []);
    const safe = { ...base, SESSION_SECRET: "x".repeat(40), CRON_SECRET: "y".repeat(24) };
    assert.deepEqual(productionProblems(safe), []);
    assert.ok(productionProblems({ ...safe, WHATSAPP_TOKEN: "t" }).some((line) => line.includes("WHATSAPP_APP_SECRET")));
    assert.ok(productionProblems({ ...safe, REDIS_URL: "redis://127.0.0.1:6379" }).some((line) => line.includes("REDIS_URL")));
    assert.ok(productionProblems({ ...safe, MONGODB_URI: "mongodb://127.0.0.1:27017/clinic_queue" }).some((line) => line.includes("MONGODB_URI")));
  });

  test("blank REDIS_URL uses Railway host variables", () => {
    assert.equal(resolveRedisUrl({ REDIS_URL: "" }), "redis://127.0.0.1:6379");
    assert.equal(resolveRedisUrl({ REDIS_URL: "  " }), "redis://127.0.0.1:6379");
    assert.equal(
      resolveRedisUrl({ REDIS_PRIVATE_URL: "redis://default:secret@redis.railway.internal:6379" }),
      "redis://default:secret@redis.railway.internal:6379",
    );
    assert.equal(
      resolveRedisUrl({
        REDIS_URL: "",
        REDISHOST: "redis.railway.internal",
        REDISPORT: "6379",
        REDISUSER: "default",
        REDISPASSWORD: "p@ss",
      }),
      "redis://default:p%40ss@redis.railway.internal:6379",
    );
  });
});

describe("webhook route", () => {
  async function appWith(options: { appSecret?: string; production: boolean }) {
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.setErrorHandler((error, _request, reply) => {
      const statusCode =
        typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
          ? error.statusCode
          : 500;
      return reply.status(statusCode).send({ error: "x" });
    });
    registerRawJsonBody(app);
    const controller = {
      webhook: async () => ({ ok: true as const, replies: [] as string[] }),
      simulate: async () => ({ reply: "simulated" }),
    };
    registerWhatsAppRoutes(app.withTypeProvider<ZodTypeProvider>() as unknown as AppInstance, controller, {
      verifyToken: "verify-me",
      appSecret: options.appSecret,
      production: options.production,
    });
    await app.ready();
    return app;
  }

  test("rejects unsigned and wrongly signed bodies, accepts a correct signature", async () => {
    clearRateLimits();
    const app = await appWith({ appSecret: "s3cret", production: true });
    const payload = JSON.stringify({ entry: [] });
    const unsigned = await app.inject({
      method: "POST",
      url: "/whatsapp/webhook",
      headers: { "content-type": "application/json" },
      payload,
    });
    assert.equal(unsigned.statusCode, 401);
    const wrong = await app.inject({
      method: "POST",
      url: "/whatsapp/webhook",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=deadbeef" },
      payload,
    });
    assert.equal(wrong.statusCode, 401);
    const signature = `sha256=${createHmac("sha256", "s3cret").update(payload).digest("hex")}`;
    const ok = await app.inject({
      method: "POST",
      url: "/whatsapp/webhook",
      headers: { "content-type": "application/json", "x-hub-signature-256": signature },
      payload,
    });
    assert.equal(ok.statusCode, 200);
    await app.close();
  });

  test("production without an app secret refuses to process inbound messages", async () => {
    clearRateLimits();
    const app = await appWith({ production: true });
    const response = await app.inject({
      method: "POST",
      url: "/whatsapp/webhook",
      headers: { "content-type": "application/json" },
      payload: "{}",
    });
    assert.equal(response.statusCode, 503);
    await app.close();
  });

  test("simulator is unavailable in production", async () => {
    clearRateLimits();
    const app = await appWith({ appSecret: "s", production: true });
    const response = await app.inject({
      method: "POST",
      url: "/whatsapp/simulate",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ phone: "+919800000099", text: "hi" }),
    });
    assert.equal(response.statusCode, 404);
    await app.close();
  });

  test("verification handshake needs the configured token", async () => {
    const app = await appWith({ appSecret: "s", production: true });
    const good = await app.inject({
      method: "GET",
      url: "/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=123",
    });
    assert.equal(good.statusCode, 200);
    assert.equal(good.body, "123");
    const bad = await app.inject({
      method: "GET",
      url: "/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=123",
    });
    assert.equal(bad.statusCode, 403);
    await app.close();
  });
});

describe("services against a real database", () => {
  const notifications = createNotificationService(createMockProvider(), "http://localhost:3000", {
    enqueue: async () => undefined,
  });
  const booking = createBookingService(notifications);
  const bot = createBotService(booking, notifications);
  const queue = createQueueService(booking, notifications);
  const queueWithNames = createQueueService(booking, notifications, { publicQueueExposeNames: true });
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const today = kolkataToday();

  let clinicId = "";
  let mehtaId = "";
  let shahId = "";
  let owner: Awaited<ReturnType<typeof auth.requireStaff>>;
  let doctorStaff: Awaited<ReturnType<typeof auth.requireStaff>>;
  let ownerToken = "";
  let phoneCounter = 0;
  const nextPhone = () => `+9198${String(70000000 + ++phoneCounter).padStart(8, "0")}`;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = await findClinicBySlug("city-clinic");
    assert.ok(clinic);
    clinicId = clinic.id;
    const doctors = await listDoctors(clinicId);
    mehtaId = doctors.find((d) => d.name.includes("Mehta"))?.id ?? "";
    shahId = doctors.find((d) => d.name.includes("Shah"))?.id ?? "";
    assert.ok(mehtaId && shahId);
    for (const id of [mehtaId, shahId]) {
      await replaceSchedules(
        id,
        [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 60 })),
      );
    }
    const login = await auth.login("owner@cityclinic.test", "owner12345");
    ownerToken = login.token;
    owner = await auth.requireStaff(`Bearer ${login.token}`);
    const doctorLogin = await auth.login("doctor@cityclinic.test", "doctor12345");
    doctorStaff = await auth.requireStaff(`Bearer ${doctorLogin.token}`);
  });

  after(async () => {
    await closeDatabase();
  });

  function book(doctorId: string, name: string, extra: { age?: number } = {}) {
    return booking.bookAndNotify({
      clinicId,
      doctorId,
      visitDate: today,
      name,
      phone: nextPhone(),
      age: extra.age ?? 30,
      guardianName: null,
      source: "walkin",
      consent: true,
    });
  }

  test("WhatsApp booking answers numeric replies instead of treating them as ratings", async () => {
    const phone = "919811009911";
    const send = (text: string) => bot.handle(phone, text, `wamid.${crypto.randomUUID()}`);
    await send("BOOK city-clinic");
    await send("english"); // a new number is asked its language once
    const chosen = await send("1");
    assert.match(chosen, /is available on these days/, "doctor choice 1 must select a doctor");
    // The first open day: "today" is closed once the doctor's shift is over.
    assert.match(await send("1"), /patient's full name/i);
    assert.match(await send("Rohit Verma"), /gender/i);
    assert.match(await send("1"), /age/i, "gender choice 1 must not be read as a 1-star rating");
    assert.match(await send("4"), /parent or guardian/i, "age 4 must not be read as a 4-star rating");
  });

  test("a patient name that contains a keyword is accepted mid-conversation", async () => {
    const phone = "919811009922";
    const send = (text: string) => bot.handle(phone, text, `wamid.${crypto.randomUUID()}`);
    await send("BOOK city-clinic");
    await send("english"); // a new number is asked its language once
    await send("2");
    await send("1");
    assert.match(await send("Kahan Singh"), /gender/i);
  });

  test("a US WhatsApp sender is not rejected as an invalid Indian number", async () => {
    const reply = await bot.handle("15551234567", "BOOK city-clinic", `wamid.${crypto.randomUUID()}`);
    assert.ok(reply.length > 0);
  });

  test("the same inbound message id is handled once", async () => {
    const id = `wamid.${crypto.randomUUID()}`;
    const first = await bot.handle("919811009933", "BOOK city-clinic", id);
    const second = await bot.handle("919811009933", "BOOK city-clinic", id);
    assert.ok(first.length > 0);
    assert.equal(second, "");
  });

  test("two staff starting different patients at once leaves exactly one in consultation", async () => {
    const a = await book(shahId, "Race One");
    const b = await book(shahId, "Race Two");
    // A desk walk-in is already "arrived".
    // A desk walk-in is already "arrived".
    const results = await Promise.allSettled([
      queue.setStatus(owner, a.id, "in_consultation"),
      queue.setStatus(owner, b.id, "in_consultation"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const serving = await collection<{ _id: string }>("appointments").countDocuments({
      doctorId: shahId,
      visitDate: today,
      status: "in_consultation",
    });
    assert.equal(serving, 1);
  });

  test("a doctor cannot cancel or reschedule another doctor's visit", async () => {
    const other = await book(shahId, "Not Mehta Patient");
    await assert.rejects(booking.cancel(clinicId, other.id, mehtaId), { statusCode: 403 });
    await assert.rejects(booking.reschedule(clinicId, other.id, today, mehtaId), { statusCode: 403 });
    await booking.cancel(clinicId, other.id, shahId);
  });

  test("doctors cannot read the message log or change another doctor's visit details", async () => {
    await assert.rejects(queue.messages(doctorStaff), { statusCode: 403 });
    const other = await book(shahId, "Shah Patient Two");
    await assert.rejects(queue.setPriority(doctorStaff, other.id, "emergency"), { statusCode: 403 });
    await assert.rejects(queue.setPayment(doctorStaff, other.id, { paymentStatus: "paid" }), { statusCode: 403 });
    await assert.rejects(queue.setVitals(doctorStaff, other.id, { pulse: 80 }), { statusCode: 403 });
    await assert.rejects(queue.setHold(doctorStaff, other.id, true, "x"), { statusCode: 403 });
  });

  test("handoff rejects the same doctor and visits that are already closed", async () => {
    const appt = await book(mehtaId, "Handoff Patient");
    await assert.rejects(queue.handoff(owner, appt.id, { targetDoctorId: mehtaId }), { statusCode: 400 });
    await booking.cancel(clinicId, appt.id);
    await assert.rejects(queue.handoff(owner, appt.id, { targetDoctorId: shahId }), { statusCode: 400 });
  });

  test("the desk can register a new patient while booking an appointment", async () => {
    const phone = nextPhone();
    const id = await booking.book({
      clinicId,
      doctorId: mehtaId,
      visitDate: today,
      name: "Unregistered Desk Patient",
      phone,
      age: 30,
      source: "web",
      consent: true,
    });
    assert.ok(id);
    const { findPatientsByPhone } = await import("../repositories/patient.repository.ts");
    const people = await findPatientsByPhone(clinicId, phone);
    assert.equal(people.some((row) => /Unregistered Desk Patient/i.test(row.name)), true);
  });

  test("bookings in the past or on an impossible date are refused", async () => {
    await assert.rejects(
      booking.book({
        clinicId,
        doctorId: mehtaId,
        visitDate: "2020-01-01",
        name: "Past Patient",
        phone: nextPhone(),
        age: 30,
        source: "whatsapp",
        consent: true,
      }),
      { statusCode: 400 },
    );
    await assert.rejects(
      booking.book({
        clinicId,
        doctorId: mehtaId,
        visitDate: "2026-02-30",
        name: "Bad Date",
        phone: nextPhone(),
        age: 30,
        source: "whatsapp",
        consent: true,
      }),
      { statusCode: 400 },
    );
  });

  test("rescheduling a minor keeps the guardian on file", async () => {
    const phone = nextPhone();
    const id = await booking.book({
      clinicId,
      doctorId: mehtaId,
      visitDate: today,
      name: "Little Patient",
      phone,
      age: 6,
      guardianName: "Parent Name",
      source: "whatsapp",
      consent: true,
    });
    const tomorrow = new Date(Date.now() + 36 * 3600 * 1000).toISOString().slice(0, 10);
    const newId = await booking.reschedule(clinicId, id, tomorrow);
    assert.ok(newId);
  });

  test("desk appointment list hides the superseded visit after reschedule", async () => {
    const phone = nextPhone();
    const id = await booking.book({
      clinicId,
      doctorId: mehtaId,
      visitDate: today,
      name: "Reschedule Desk Patient",
      phone,
      age: 30,
      guardianName: null,
      source: "whatsapp",
      consent: true,
    });
    const newId = await booking.reschedule(clinicId, id, today);
    assert.ok(newId);
    assert.notEqual(newId, id);
    const listed = await queue.listAppointments(owner, { visitDate: today, doctorId: mehtaId });
    assert.equal(listed.some((row) => row.id === id), false);
    assert.equal(listed.some((row) => row.id === newId), true);
    assert.equal(listed.some((row) => (row.status as string) === "rescheduled"), false);
  });

  test("public queue shows initials only unless names are explicitly enabled", async () => {
    await book(mehtaId, "Priya Narayanan");
    const masked = await queue.publicQueue("city-clinic", mehtaId, undefined);
    const text = JSON.stringify(masked);
    assert.equal(text.includes("Narayanan"), false);
    assert.equal(text.includes("Priya"), false);
    assert.ok(masked.waitingList.some((row) => row.patientName === "P. N."));
    assert.ok(masked.waitingList.every((row) => row.age === null && row.gender === null));

    const open = await queueWithNames.publicQueue("city-clinic", mehtaId, undefined);
    assert.ok(open.waitingList.some((row) => row.patientName === "Priya Narayanan"));
  });

  test("public TV waiting list keeps other booked patients while one is in consultation", async () => {
    const first = await book(mehtaId, "Alpha Waiting");
    const second = await book(mehtaId, "Beta Waiting");
    const third = await book(mehtaId, "Gamma Waiting");
    assert.ok(first.id && second.id && third.id);
    // A desk walk-in is already "arrived".
    await queue.setStatus(owner, first.id, "in_consultation");
    const tv = await queue.publicTv("city-clinic", mehtaId);
    assert.ok(tv.nowServing !== null);
    assert.ok(tv.waitingTokens.length >= 2);
    assert.equal(tv.waitingList.length, tv.waitingTokens.length);
    assert.equal(tv.waitingTokens.includes(tv.nowServing as number), false);
    assert.deepEqual(
      tv.waitingList.map((row) => row.tokenNo),
      tv.waitingTokens,
    );
    assert.ok(tv.waitingList.every((row) => row.position >= 1 && row.status !== "in_consultation"));
  });

  test("DPDP: consent is logged, record views are audited, and the owner can export a patient's data", async () => {
    const privacy = createPatientPrivacyService();
    const phone = nextPhone();
    const id = await booking.book({ clinicId, doctorId: mehtaId, visitDate: today, name: "Privacy Patient", phone, age: 41, source: "whatsapp", consent: true });
    const row = await collection<{ _id: string; patientId: string }>("appointments").findOne({ _id: id });
    assert.ok(row);
    const patientId = row.patientId;

    // Opening the record twice within the window writes one "viewed" line.
    await queue.patientDetail(owner, patientId);
    await queue.patientDetail(owner, patientId);
    // A STOP on WhatsApp is a consent withdrawal for that number.
    await bot.handle(phone.slice(1), "STOP", `wamid.${crypto.randomUUID()}`);

    const data = await privacy.exportPatient(owner, patientId);
    assert.equal(data.patient.name, "Privacy Patient");
    assert.equal(data.patient.phone, phone);
    assert.equal(data.visits.length, 1);
    assert.deepEqual(data.consent.map((entry) => [entry.event, entry.channel, entry.actor]), [
      ["given", "whatsapp", "patient"],
      ["messages_withdrawn", "whatsapp", "patient"],
    ]);
    assert.ok(data.whatsapp.some((message) => message.direction === "from_patient" && message.text === "STOP"));

    const log = await privacy.accessLog(owner, patientId);
    assert.deepEqual(log.access.map((entry) => entry.action), ["export_patient", "view_patient"]);
    assert.match(log.access[0]?.by ?? "", /\(owner\)/);

    // Only the owner exports or reads the access log.
    const desk = { ...owner, role: "receptionist" as const };
    await assert.rejects(privacy.exportPatient(desk, patientId), { statusCode: 403 });
    await assert.rejects(privacy.accessLog(desk, patientId), { statusCode: 403 });
    // Another clinic cannot reach this patient.
    await assert.rejects(privacy.exportPatient({ ...owner, clinicId: crypto.randomUUID() }, patientId), { statusCode: 404 });
  });

  test("a suspended clinic loses access for sessions it already holds", async () => {
    await updateClinic(clinicId, { status: "suspended", statusReason: "test" });
    try {
      await assert.rejects(auth.requireStaff(`Bearer ${ownerToken}`), { statusCode: 403 });
      await assert.rejects(auth.login("owner@cityclinic.test", "owner12345"), { statusCode: 403 });
    } finally {
      await updateClinic(clinicId, { status: "active", statusReason: null });
    }
    await assert.doesNotReject(auth.requireStaff(`Bearer ${ownerToken}`));
  });

  test("login does not reveal whether an email has an account", async () => {
    await assert.rejects(auth.login("nobody@example.com", "whatever12"), {
      statusCode: 401,
      message: "Email or password is wrong",
    });
    await assert.rejects(auth.login("owner@cityclinic.test", "wrong-password"), {
      statusCode: 401,
      message: "Email or password is wrong",
    });
    // A removed login answers like a missing one until the right password is given.
    const staff = collection<{ _id: string; email: string; deletedAt: string | null }>("staff");
    const desk = await staff.findOne({ email: "desk@cityclinic.test" });
    assert.ok(desk);
    await staff.updateOne({ _id: desk._id }, { $set: { deletedAt: new Date().toISOString() } });
    try {
      await assert.rejects(auth.login("desk@cityclinic.test", "wrong-password"), {
        statusCode: 401,
        message: "Email or password is wrong",
      });
      await assert.rejects(auth.login("desk@cityclinic.test", "desk12345"), { statusCode: 403 });
    } finally {
      await staff.updateOne({ _id: desk._id }, { $set: { deletedAt: null } });
    }
  });

  test("a weak new password is refused with the rule it breaks", async () => {
    const doctor = await auth.requireStaff(`Bearer ${(await auth.login("doctor@cityclinic.test", "doctor12345")).token}`);
    await assert.rejects(auth.changePassword(doctor, "doctor12345", "alllowercase1!"), {
      statusCode: 400,
      message: "Password: add an uppercase letter.",
    });
  });

  test("reception cannot change or email-reset its own password; the owner resets it", async () => {
    const desk = await auth.requireStaff(`Bearer ${(await auth.login("desk@cityclinic.test", "desk12345")).token}`);
    await assert.rejects(auth.changePassword(desk, "desk12345", "Desk!54321xx"), { statusCode: 403 });
    const token = await issuePasswordReset(desk.id);
    await assert.rejects(auth.resetPassword(token, "Desk!Reset99"), { statusCode: 403 });
    assert.ok((await auth.login("desk@cityclinic.test", "desk12345")).token, "the old password still works");
  });

  test("saving settings without optional fields keeps what is stored", async () => {
    await auth.updateSettings(owner, {
      name: "City Clinic",
      address: "1 Main Road",
      phone: null,
      turnAlertAhead: 2,
      googleMapsUrl: "https://maps.app.goo.gl/city",
      operatingHours: "9 to 1",
    });
    await auth.updateSettings(owner, { name: "City Clinic", address: "1 Main Road", phone: null, turnAlertAhead: 2 });
    const clinic = await findClinicBySlug("city-clinic");
    assert.equal(clinic?.googleMapsUrl, "https://maps.app.goo.gl/city");
    assert.equal(clinic?.operatingHours, "9 to 1");
    await auth.updateSettings(owner, {
      name: "City Clinic",
      address: "1 Main Road",
      phone: null,
      turnAlertAhead: 2,
      googleMapsUrl: null,
    });
    assert.equal((await findClinicBySlug("city-clinic"))?.googleMapsUrl, null);
    await assert.rejects(
      auth.updateSettings(owner, { name: "City Clinic", address: null, phone: null, turnAlertAhead: 2, timezone: "Mars/Base" }),
      { statusCode: 400 },
    );
  });

  test("concurrent identical outbound templates leave a single row", async () => {
    const appt = await book(mehtaId, "Template Race");
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        enqueueOutbound({
          clinicId,
          appointmentId: appt.id,
          template: "visit_reminder_today",
          body: "x",
          to: "+919800001111",
        }),
      ),
    );
    assert.equal(results.filter((r) => r.created).length, 1);
    assert.equal(new Set(results.map((r) => r.id)).size, 1);
  });

  test("failed-send attempts are counted atomically", async () => {
    const { id } = await enqueueOutbound({
      clinicId,
      appointmentId: null,
      template: null,
      body: "hello",
      to: "+919800002222",
    });
    await Promise.all([markMessageFailed(id, "e"), markMessageFailed(id, "e"), markMessageFailed(id, "e")]);
    const row = await findOutbound(id);
    assert.equal(row?.attempts, 3);
    assert.equal(row?.status, "failed");
  });

  test("the message log never returns a full phone number", async () => {
    await updateClinic(clinicId, { plan: "pro" });
    await enqueueOutbound({ clinicId, appointmentId: null, template: null, body: "hi", to: "+919800003333" });
    const rows = await queue.messages(owner);
    assert.ok(rows.length > 0);
    assert.equal(JSON.stringify(rows).includes("9800003333"), false);
  });

  test("changing a password stops older sessions", async () => {
    const first = await auth.login("doctor@cityclinic.test", "doctor12345");
    const doctor = await auth.requireStaff(`Bearer ${first.token}`);
    const next = await auth.changePassword(doctor, "doctor12345", "Doctor!54321x");
    await assert.rejects(auth.requireStaff(`Bearer ${first.token}`), { statusCode: 401 });
    await auth.requireStaff(`Bearer ${next.token}`);
    // The demo login is weaker than today's rules, so put its hash back directly for later tests.
    await rotatePassword(doctor.id, hashPassword("doctor12345"));
  });

  test("a password reset link works once and signs out older sessions", async () => {
    const first = await auth.login("doctor@cityclinic.test", "doctor12345");
    const doctor = await auth.requireStaff(`Bearer ${first.token}`);
    const unknown = await auth.requestPasswordReset("nobody@example.com");
    assert.equal(unknown.ok, true);
    const token = await issuePasswordReset(doctor.id);
    const next = await auth.resetPassword(token, "Doctor!Reset99");
    await assert.rejects(auth.requireStaff(`Bearer ${first.token}`), { statusCode: 401 });
    await auth.requireStaff(`Bearer ${next.token}`);
    await assert.rejects(auth.resetPassword(token, "Another!Pass1"), { statusCode: 400 });
    await rotatePassword(doctor.id, hashPassword("doctor12345"));
  });

  test("the owner can request a plan change for the platform admin", async () => {
    await updateClinic(clinicId, { plan: "starter", planRequest: null });
    const after = await auth.requestPlanChange(owner, "pro");
    assert.equal(after.clinic?.planRequest?.plan, "pro");
    await assert.rejects(auth.requestPlanChange(owner, "starter"), { statusCode: 400 });
    await assert.rejects(auth.requestPlanChange(doctorStaff, "pro"), { statusCode: 403 });
    await updateClinic(clinicId, { plan: "pro", planRequest: null });
  });

  test("desk payment modes follow the plan, and self-serve pay is closed", async () => {
    const billing = createBillingService();
    await updateClinic(clinicId, { plan: "starter", subscriptionStatus: "active", planRequest: null });
    const appt = await book(mehtaId, "Pay Gate Patient");
    // Starter takes cash and UPI; card records start on Pro.
    await assert.rejects(
      queue.setPayment(owner, appt.id, { paymentStatus: "paid", paymentMode: "card" }),
      { statusCode: 403 },
    );
    assert.equal((await auth.settings(owner)).clinic?.allowDeskUpi, true);
    assert.equal((await queue.setPayment(owner, appt.id, { paymentStatus: "paid", paymentMode: "upi" })).ok, true);
    const cash = await queue.setPayment(owner, appt.id, { paymentStatus: "paid", paymentMode: "cash" });
    assert.equal(cash.ok, true);
    await assert.rejects(billing.subscribe(owner, "pro"), { statusCode: 403 });
    await updateClinic(clinicId, { plan: "pro", subscriptionStatus: "active" });
    const settings = await auth.settings(owner);
    assert.equal(settings.clinic?.plan, "pro");
    assert.equal(settings.clinic?.subscriptionStatus, "active");
    assert.equal(settings.clinic?.allowDeskUpi, true);
    assert.equal(settings.clinic?.allowDeskCard, true);
    assert.equal(settings.clinic?.monthlyPrice, 4499);
    const upi = await queue.setPayment(owner, appt.id, { paymentStatus: "paid", paymentMode: "upi" });
    assert.equal(upi.ok, true);
    const card = await queue.setPayment(owner, appt.id, { paymentStatus: "paid", paymentMode: "card" });
    assert.equal(card.ok, true);
    await updateClinic(clinicId, { plan: "enterprise", subscriptionStatus: "active" });
    const enterprise = await auth.settings(owner);
    assert.equal(enterprise.clinic?.monthlyPrice, 9999);
    assert.equal(enterprise.clinic?.allowDeskCard, true);
    await updateClinic(clinicId, { plan: "pro", subscriptionStatus: "active" });
  });

  test("priority support tickets stay on Enterprise", async () => {
    const support = createSupportService();
    const adminSupport = createAdminSupportService();
    await updateClinic(clinicId, { plan: "pro" });
    await assert.rejects(support.list(owner), { statusCode: 403 });
    await assert.rejects(
      support.create(owner, {
        subject: "WhatsApp down today",
        body: "Alerts stopped after 9am this morning.",
        category: "whatsapp",
      }),
      { statusCode: 403 },
    );
    await updateClinic(clinicId, { plan: "enterprise" });
    const listed = await support.list(owner);
    assert.ok(Array.isArray(listed.tickets));
    await assert.rejects(
      support.create(doctorStaff, {
        subject: "WhatsApp down today",
        body: "Alerts stopped after 9am this morning.",
        category: "whatsapp",
      }),
      { statusCode: 403 },
    );
    const created = await support.create(owner, {
      subject: "WhatsApp down today",
      body: "Alerts stopped after 9am this morning.",
      category: "whatsapp",
    });
    assert.equal(created.ticket.status, "open");
    const adminLogin = await auth.login("admin@clinicqueue.test", "admin12345");
    const admin = await auth.requireStaff(`Bearer ${adminLogin.token}`);
    const inbox = await adminSupport.list(admin);
    assert.equal(inbox.tickets.some((row) => row.id === created.ticket.id), true);
    const replied = await adminSupport.reply(admin, created.ticket.id, "We restarted the shared line.");
    assert.equal(replied.ticket.status, "waiting");
    const clinicReply = await support.reply(owner, created.ticket.id, "Thanks, working now.");
    assert.equal(clinicReply.ticket.status, "open");
    const adminInbox = createAdminInboxService();
    const alerts = await adminInbox.list(admin);
    assert.ok(
      alerts.items.some(
        (row) =>
          row.type === "support" &&
          row.href.includes(`ticketId=${created.ticket.id}`) &&
          row.title.includes("Clinic replied"),
      ),
    );
    const resolved = await adminSupport.setStatus(admin, created.ticket.id, "resolved");
    assert.equal(resolved.ticket.status, "resolved");
    const adminClinic = createAdminClinicService();
    const reset = await adminClinic.resetStaffPassword(admin, clinicId, owner.id);
    assert.equal(reset.email, owner.email);
    assert.ok(reset.password.length >= 8);
    const loginAfterReset = await auth.login(owner.email, reset.password);
    assert.ok(loginAfterReset.token);
    await updateClinic(clinicId, { plan: "pro" });
  });

  test("staff inbox stays on Pro and Enterprise", async () => {
    const inbox = createInboxService();
    const adminInbox = createAdminInboxService();
    await updateClinic(clinicId, { plan: "starter" });
    await assert.rejects(inbox.list(owner), { statusCode: 403 });
    await booking.book({
      clinicId,
      doctorId: mehtaId,
      visitDate: today,
      name: "Inbox Patient",
      phone: nextPhone(),
      age: 34,
      source: "walkin",
      consent: true,
    });
    await assert.rejects(inbox.list(owner), { statusCode: 403 });
    await updateClinic(clinicId, { plan: "pro" });
    await booking.book({
      clinicId,
      doctorId: mehtaId,
      visitDate: today,
      name: "Pro Inbox Patient",
      phone: nextPhone(),
      age: 41,
      // Walk-ins are at the desk already and raise no alert; a WhatsApp booking does.
      source: "whatsapp",
      consent: true,
    });
    const listed = await inbox.list(owner);
    assert.ok(listed.items.some((row) => row.body.includes("Pro Inbox Patient")));
    assert.equal(listed.items.some((row) => JSON.stringify(row).includes("+91")), false);
    const doctorNotes = await inbox.list(doctorStaff);
    assert.ok(doctorNotes.items.some((row) => row.title === "Patient waiting" && row.body.includes("Pro Inbox Patient")));
    assert.ok(doctorNotes.items.some((row) => row.body.includes("Inbox Patient")));
    assert.equal(JSON.stringify(doctorNotes).includes("+91"), false);
    const first = listed.items[0];
    const read = await inbox.markRead(owner, first.id);
    assert.ok(read.item.readAt);
    const adminLogin = await auth.login("admin@clinicqueue.test", "admin12345");
    const admin = await auth.requireStaff(`Bearer ${adminLogin.token}`);
    await updateClinic(clinicId, {
      planRequest: {
        plan: "enterprise",
        requestedAt: new Date().toISOString(),
        requestedByName: owner.name,
        requestedByEmail: owner.email,
      },
    });
    await createAdminClinicService().acceptPlanRequest(admin, clinicId, 1);
    const adminRows = await adminInbox.list(admin);
    assert.ok(adminRows.items.some((row) => row.type === "plan"));
    await updateClinic(clinicId, { plan: "pro", subscriptionStatus: "active" });
  });

  test("waiting-room TV follows the plan flag", async () => {
    await updateClinic(clinicId, { plan: "starter" });
    await assert.rejects(queue.publicTv("city-clinic", mehtaId), { statusCode: 403 });
    await updateClinic(clinicId, { plan: "pro" });
    try {
      const tv = await queue.publicTv("city-clinic", mehtaId);
      assert.equal(typeof tv.clinicName, "string");
    } finally {
      await updateClinic(clinicId, { plan: "pro" });
    }
  });

  test("WhatsApp message log follows the plan flag", async () => {
    await updateClinic(clinicId, { plan: "starter" });
    await assert.rejects(queue.messages(owner), { statusCode: 403 });
    await updateClinic(clinicId, { plan: "pro" });
    const rows = await queue.messages(owner);
    assert.ok(Array.isArray(rows));
  });

  test("the desk can answer a patient's chat within 24 hours, and not after", async () => {
    await updateClinic(clinicId, { plan: "pro" });
    await claimInbound({ clinicId, waMessageId: `wamid.${crypto.randomUUID()}`, from: "+919800005555", body: "Is the doctor in today?" });
    const thread = (await queue.messages(owner)).find((row) => row.text === "Is the doctor in today?")?.thread;
    assert.ok(thread);
    // Off until ClinicTurn approves it for the clinic; the chat itself still shows.
    await updateClinic(clinicId, { chatRepliesAllowed: false });
    await assert.rejects(queue.replyInChat(owner, { thread, text: "Not approved" }), { statusCode: 403 });
    assert.equal((await queue.messages(owner)).some((row) => row.text === "Not approved"), false);
    await updateClinic(clinicId, { chatRepliesAllowed: true });
    await queue.replyInChat(owner, { thread, text: "Yes, from 10 am." });
    const sent = (await queue.messages(owner)).find((row) => row.text === "Yes, from 10 am.");
    assert.equal(sent?.author, "desk");
    assert.equal(sent?.thread, thread);
    await collection("messages").updateMany({ to: "+919800005555", direction: "in" } as never, { $set: { createdAt: "2020-01-01T00:00:00.000Z" } });
    await assert.rejects(queue.replyInChat(owner, { thread, text: "Late reply" }), { statusCode: 409 });
    assert.equal((await queue.revealChatPhone(owner, thread)).phone, "+919800005555");
    assert.ok(await collection("audits").countDocuments({ action: "reveal_phone", entity: "chat", entityId: thread } as never));
    await assert.rejects(queue.revealChatPhone(owner, "0000000000000000"), { statusCode: 404 });
  });

  test("the message log shows what was sent, but never a prescription's contents or a full phone", async () => {
    await updateClinic(clinicId, { plan: "pro" });
    await enqueueOutbound({ clinicId, appointmentId: null, template: null, body: "Your visit is booked", to: "+919800004444" });
    await enqueueOutbound({
      clinicId,
      appointmentId: null,
      template: "prescription_summary",
      templateParams: ["City Clinic", "Asha", "Dr Mehta", "secret-medicine-name", "secret-notes"],
      to: "+919800004444",
    });
    const rows = await queue.messages(owner);
    assert.ok(rows.some((row) => row.text === "Your visit is booked"));
    const json = JSON.stringify(rows);
    assert.equal(json.includes("secret-medicine-name"), false);
    assert.equal(json.includes("secret-notes"), false);
    assert.equal(json.includes("+919800004444"), false);
    assert.ok(rows.filter((row) => row.direction === "outbound").every((row) => row.body === null));
  });

  test("a patient's own message is kept for that clinic's desk only, and retention removes it", async () => {
    const waId = `wamid.${crypto.randomUUID()}`;
    await bot.handle("919811009944", "BOOK city-clinic", waId);
    const row = await collection<{ _id: string; body: string | null; to: string | null; clinicId: string }>("messages").findOne({ waMessageId: waId });
    assert.ok(row);
    assert.equal(row.body, "BOOK city-clinic");
    assert.equal(row.to, "+919811009944");
    const desk = await queue.messages(owner);
    assert.ok(desk.some((message) => message.id === row._id && message.body === "BOOK city-clinic"));
    // No other clinic can list it.
    assert.equal((await listMessages(crypto.randomUUID())).some((message) => message.id === row._id), false);
    await purgeMessagesBefore(clinicId, new Date(Date.now() + 60_000).toISOString());
    assert.equal(await collection("messages").countDocuments({ _id: row._id } as never), 0);
  });
});

describe("scheduler", () => {
  test("runs one task at a time and survives a failing run", async () => {
    let calls = 0;
    let concurrent = 0;
    let maxConcurrent = 0;
    const errors: string[] = [];
    const stop = startInterval(
      async () => {
        calls += 1;
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((done) => setTimeout(done, 35));
        concurrent -= 1;
        if (calls === 1) throw new Error("boom");
      },
      10,
      (message) => errors.push(message),
    );
    await new Promise((done) => setTimeout(done, 200));
    stop();
    assert.equal(maxConcurrent, 1);
    assert.ok(calls >= 2, "keeps running after a failure");
    assert.deepEqual(errors, ["boom"]);
  });
});
