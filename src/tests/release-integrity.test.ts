import { Collection } from "mongodb";
import { readMerchantSecret } from "../lib/merchant-secret.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createClinicOpsService } from "../services/clinic/clinic-ops.service.ts";
import { createCronService } from "../services/cron/cron.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { findCronHeartbeat, saveCronHeartbeat } from "../repositories/system-alert.repository.ts";
import { refreshAiSpend } from "../lib/ai/access.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, getDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicById, findClinicBySlug, updateClinic, type ClinicRecord } from "../repositories/clinic.repository.ts";
import { createPaymentIntent, findPayment, insertPayment } from "../repositories/payment.repository.ts";
import { createPaymentService } from "../services/clinic/payment.service.ts";
import { createVisitPaymentLink } from "../services/clinic/clinic-razorpay.service.ts";
import { aiUsageSince, markAiConfiguredForTests, recordAiUsage, spendAiCredits } from "../lib/ai/access.ts";
import { listConsent, listPhoneMessages } from "../repositories/privacy.repository.ts";
import { stockTotals, stockSales, membershipSummary } from "../repositories/care.repository.ts";
import { exportLabReports } from "../repositories/lab-report.repository.ts";

describe("production audit regressions", () => {
  let clinic: ClinicRecord;
  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinic = (await findClinicBySlug("city-clinic"))!;
  });
  after(async () => { await closeDatabase(); });

  test("a settlement interrupted at the ledger write grants the pack exactly once after redelivery", async () => {
    const service = createPaymentService();
    await updateClinic(clinic.id, { ai: { credits: 0, enabled: true, activeUntil: null } });
    const reference = await createPaymentIntent({ clinicId: clinic.id, kind: "ai_credits", plan: "pro", months: 1, amountPaise: 2500, credits: 100 });
    const event = { event: "payment_link.paid", payload: { payment_link: { entity: { id: "plink-fixture", reference_id: reference, amount_paid: 2500 } } } };
    const db = getDatabase();
    if (!(await db.listCollections({ name: "ai_credit_ledger" }).hasNext())) await db.createCollection("ai_credit_ledger");
    await db.command({ collMod: "ai_credit_ledger", validator: { fixtureUnavailable: true } });
    try {
      await assert.rejects(service.handleWebhook(event), /validation/i);
      assert.equal((await findPayment("plink-fixture"))?.status, "created");
      assert.equal((await findClinicById(clinic.id))?.ai.credits, 0);
    } finally {
      await db.command({ collMod: "ai_credit_ledger", validator: {} });
    }
    await Promise.all([service.handleWebhook(event), service.handleWebhook(event)]);
    assert.equal((await findPayment("plink-fixture"))?.status, "paid");
    assert.equal((await findClinicById(clinic.id))?.ai.credits, 100);
    assert.equal(await collection("ai_credit_ledger").countDocuments({ clinicId: clinic.id }), 1);
  });

  test("visit links respect the fee, callback destination and provider expiry", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      return Response.json({ id: "link-" + calls, short_url: "https://example.invalid/link-" + calls });
    });
    const input = { clinic: { ...clinic, razorpayKeyId: "fixture", razorpayKeySecret: "fixture" }, appointmentId: "visit", patientName: "Fixture", description: "advance", amountInr: 120 };
    const first = await createVisitPaymentLink(input);
    assert.equal(await createVisitPaymentLink(input), first);
    assert.notEqual(await createVisitPaymentLink({ ...input, amountInr: 350 }), first);
    assert.notEqual(await createVisitPaymentLink({ ...input, returnPath: "/public/report" }), first);
    await collection<{_id: string}>("payments").updateOne({ _id: "link-1" }, { $set: { expiresAt: "2000-01-01" } });
    await insertPayment({ id: "legacy", clinicId: clinic.id, appointmentId: "visit", kind: "visit", amountPaise: 12000, plan: "pro", months: 1, shortUrl: "https://example.invalid/legacy" });
    assert.equal(await createVisitPaymentLink(input), "https://example.invalid/link-4");
  });

  test("merchant secrets round-trip and legacy rows are readable", async () => {
    const secret = randomUUID();
    const clinics = collection<{ _id: string; razorpayKeySecret?: string; razorpayWebhookSecret?: string }>("clinics");
    await clinics.updateOne({ _id: clinic.id }, { $set: { razorpayKeySecret: secret } });
    assert.equal((await findClinicById(clinic.id))?.razorpayKeySecret, secret);
    await updateClinic(clinic.id, { razorpayKeySecret: secret, razorpayWebhookSecret: secret });
    const raw = await clinics.findOne({ _id: clinic.id });
    assert.ok(raw);
    assert.ok(raw.razorpayKeySecret?.startsWith("ct-sealed-v1:"));
    assert.notEqual(raw.razorpayKeySecret, raw.razorpayWebhookSecret);
    assert.equal(readMerchantSecret(clinic.id, "razorpayWebhookSecret", raw.razorpayWebhookSecret), secret);
  });

  test("AI usage charges reconcile to eight available credits", async () => {
    markAiConfiguredForTests(true);
    try {
      await updateClinic(clinic.id, { ai: { enabled: true, credits: 8, activeUntil: "2099-01-01" } });
      assert.equal(await spendAiCredits(clinic.id, "reportRead"), true);
      await recordAiUsage({ clinicId: clinic.id, feature: "reportRead", outcome: "read", costUsd: 0.05 });
      assert.equal((await aiUsageSince(clinic.id, "2000")).credits, 8);
      assert.equal((await findClinicById(clinic.id))?.ai.credits, 0);
    } finally { markAiConfiguredForTests(false); }
  });

  test("patient exports include linked files and exclude ambiguous phone records", async () => {
    const clinicId = clinic.id, patientId = "export-subject";
    await collection("lab_reports").insertMany([
      { clinicId, patientId, fileName: "subject.pdf", results: [] },
      { clinicId, patientId: "other", fileName: "other.pdf", results: [] },
    ]);
    await collection("consent_log").insertMany([
      { clinicId, patientId, phoneLast4: "1234" }, { clinicId, patientId: null, phoneLast4: "1234" },
    ]);
    await collection("messages").insertMany([
      { clinicId, patientId, direction: "in", body: "subject" },
      { clinicId, to: "+919999001234", direction: "in", body: "family" },
    ]);
    assert.deepEqual((await exportLabReports(clinicId, patientId)).map(row => row.fileName), ["subject.pdf"]);
    assert.equal((await listConsent(clinicId, patientId)).length, 1);
    assert.deepEqual((await listPhoneMessages(clinicId, patientId)).map(row => row.text), ["subject"]);
  });

  test("report totals span detail-page limits and use clinic-local months", async () => {
    const clinicId = "volume-fixture", timezone = "Asia/Kolkata";
    const at = "2026-11-30T19:00:00.000Z";
    await collection("pharmacy_moves").insertMany(Array.from({ length: 301 }, () => ({ clinicId, at, reason: "sale", amount: 1 })));
    await collection("pharmacy_items").insertMany(Array.from({ length: 2001 }, (_, i) => ({ clinicId, nameKey: String(i), active: true, stock: 1, reorderAt: 0, price: 1 })));
    await collection("memberships").insertMany(Array.from({ length: 501 }, () => ({ clinicId, createdAt: at, status: "active", endsOn: "2099-01-01", price: 1, visitsTotal: null })));
    assert.equal((await stockSales(clinicId, "2026-11", "2026-12-01", timezone)).salesRecent, 301);
    assert.equal((await stockTotals(clinicId, "2026-12-31")).stockValue, 2001);
    assert.deepEqual(await membershipSummary(clinicId, "2026-12-01", "2026-12-31", timezone), { active: 501, expiringSoon: 0, soldThisMonth: 501 });
  });
  test("rejecting an invalid purchase leaves the stock and movement journal unchanged", async () => {
    const auth = createAuthService(randomUUID());
    const login = await auth.login("owner@cityclinic.test", "owner12345");
    const owner = await auth.requireStaff(`Bearer ${login.token}`);
    await updateClinic(clinic.id, { plan: "enterprise", careTools: ["pharmacy"] });
    const ops = createClinicOpsService();
    const item = await ops.saveStockItem(owner, null, { name: "Audit stock", unit: "box", price: 1, reorderAt: 0 });
    await assert.rejects(ops.moveStock(owner, item.id, { qty: 5, reason: "purchase", expiry: "2026-02-31" }), { statusCode: 400 });
    assert.equal((await ops.stock(owner)).items.find(row => row.id === item.id)?.stock, 0);
    assert.equal(await collection("pharmacy_moves").countDocuments({ itemId: item.id }), 0);
  });

  test("a production request sees a session revoked by a different writer", async () => {
    const prev = process.env.NODE_ENV;
    const auth = createAuthService(randomUUID());
    const staff = collection<{ _id: string; tokenVersion: number }>("staff");
    try {
      process.env.NODE_ENV = "production";
      const login = await auth.login("owner@cityclinic.test", "owner12345");
      const bearer = `Bearer ${login.token}`;
      const owner = await auth.requireStaff(bearer);
      await staff.updateOne({ _id: owner.id }, { $inc: { tokenVersion: 1 } });
      await assert.rejects(auth.requireStaff(bearer), { statusCode: 401 });
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  });

  test("AI admission reads spend posted by another writer immediately", async () => {
    const before = process.env.AI_MONTHLY_BUDGET_USD;
    process.env.AI_MONTHLY_BUDGET_USD = "10";
    markAiConfiguredForTests(true);
    try {
      await updateClinic(clinic.id, { ai: { credits: 50, enabled: true, activeUntil: "2099-01-01" } });
      await refreshAiSpend(true);
      await collection("ai_usage").insertOne({ clinicId: "another-clinic", at: new Date().toISOString(), costUsd: 12 });
      assert.equal(await spendAiCredits(clinic.id, "reportRead"), false);
      assert.equal((await findClinicById(clinic.id))?.ai.credits, 50);
    } finally {
      if (before === undefined) delete process.env.AI_MONTHLY_BUDGET_USD;
      else process.env.AI_MONTHLY_BUDGET_USD = before;
      markAiConfiguredForTests(false);
    }
  });

  test("a failed clinic cannot advance the last successful cron heartbeat", async (t) => {
    const heartbeat = "2000-01-01T00:00:00.000Z";
    await saveCronHeartbeat(heartbeat);
    const original = Collection.prototype.updateMany;
    let interrupted = false;
    t.mock.method(Collection.prototype, "updateMany", function (this: Collection, ...args: Parameters<typeof original>) {
      if (this.collectionName === "appointments" && args[0]?.clinicId === clinic.id) {
        interrupted = true;
        throw new Error("Fixture database unavailable for one clinic");
      }
      return Reflect.apply(original, this, args);
    });
    const notification = createNotificationService({ send: async () => ({ id: "fixture" }) }, "http://localhost", { enqueue: async () => undefined });
    await assert.rejects(createCronService(notification).run(), /failed stages/);
    assert.equal(interrupted, true);
    assert.equal(await findCronHeartbeat(), heartbeat);
  });
});
