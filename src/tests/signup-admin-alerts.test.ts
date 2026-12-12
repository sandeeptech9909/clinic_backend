import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { findStaffByEmail } from "../repositories/staff.repository.ts";
import { listInboxItems } from "../repositories/inbox.repository.ts";
import { insertOutboxEmail, type OutboxEmailDoc } from "../repositories/mail-outbox.repository.ts";
import { createAdminClinicService } from "../services/admin/admin-clinic.service.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { retryFailedEmails } from "../services/email/mail.service.ts";
import { clearRateLimits } from "../lib/rate-limit.ts";
import type { StaffRecord } from "../domain.ts";

const auth = createAuthService("test-secret-test-secret-test-secret");
const admin = createAdminClinicService();
let counter = 0;
const fresh = () => {
  counter += 1;
  const n = `${Date.now()}`.slice(-5) + counter;
  return {
    clinicName: `Alert Clinic ${n}`,
    ownerName: "Dr. Kiran Shah",
    ownerEmail: `kiran.${n}@example.com`,
    phone: `96${String(20000000 + counter * 7919).slice(0, 8)}`,
  };
};

async function adminInboxFor(clinicId: string) {
  return (await listInboxItems({ audience: "admin", limit: 200 })).filter((item) => item.clinicId === clinicId);
}

describe("signup alerts for ClinicTurn admin", () => {
  let superadmin: StaffRecord;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const row = await findStaffByEmail("admin@clinicqueue.test");
    assert.ok(row);
    superadmin = row;
  });
  after(async () => closeDatabase());

  test("admin hears right after registration, can only approve after the email is verified, and hears again at the plan step", async () => {
    clearRateLimits();
    const input = fresh();
    const result = await auth.registerClinic(input);
    const clinic = await findClinicBySlug(result.slug);
    assert.ok(clinic);

    // 1. In the admin inbox at once, before any verification.
    const first = await adminInboxFor(clinic.id);
    assert.equal(first.length, 1);
    assert.match(first[0]!.title, /^New registration: /);
    assert.equal(first[0]!.href, `/clinics/${clinic.id}`);

    // 2. Approve is refused while the email is unproven (the booking page must not go live).
    await assert.rejects(admin.approveAccess(superadmin, clinic.id), { statusCode: 409 });
    assert.equal((await findClinicBySlug(result.slug))?.requiresAdminApproval, true);

    // 3. Verify, password, plan → a second item that says approval is needed.
    const verified = await auth.verifyEmailCode(input.ownerEmail, result.devCode ?? "");
    if (!("passwordRequired" in verified) || !verified.setupToken) throw new Error("expected a password step");
    const owner = await auth.requireStaff(`Bearer ${(await auth.setupPassword(verified.setupToken, "AlertFlow@2026")).token}`);
    await auth.choosePlan(owner, "pro");
    const items = await adminInboxFor(clinic.id);
    assert.equal(items.length, 2);
    assert.ok(items.some((item) => /^New signup to approve: /.test(item.title) && /press Approve/.test(item.body)));

    // A double tap on the plan step does not add a third item.
    await auth.choosePlan(owner, "pro");
    assert.equal((await adminInboxFor(clinic.id)).length, 2);

    // 4. Now Approve works and opens the desk.
    await admin.approveAccess(superadmin, clinic.id);
    const opened = await findClinicBySlug(result.slug);
    assert.equal(opened?.requiresAdminApproval, false);
    assert.equal(opened?.status, "active");
  });

  test("a failed mail is sent again by the cron, once, and only if it is safe to resend", async () => {
    const outbox = collection<OutboxEmailDoc>("mail_outbox");
    const now = new Date();
    const due = new Date(now.getTime() - 60_000).toISOString();
    const base = {
      clinicId: "",
      to: "ops@example.com",
      subject: "New clinic signup",
      template: "general" as const,
      contentHtml: "<p>hi</p>",
      contentText: "hi",
      status: "failed" as const,
      sentAt: due,
    };
    await insertOutboxEmail({ ...base, _id: "retry-ok", retryable: true, retryAttempts: 0, nextRetryAt: due });
    await insertOutboxEmail({ ...base, _id: "retry-not-yet", retryable: true, retryAttempts: 0, nextRetryAt: new Date(now.getTime() + 60_000).toISOString() });
    await insertOutboxEmail({ ...base, _id: "retry-unsafe", nextRetryAt: due }); // old row / had a file: never resent

    const previousKey = process.env.RESEND_API_KEY;
    const previousFetch = globalThis.fetch;
    const sent: string[] = [];
    process.env.RESEND_API_KEY = "re_test_key";
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST" && String(_url).endsWith("/emails")) sent.push(String(init.body ?? ""));
      return new Response(JSON.stringify({ id: "x" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const first = await retryFailedEmails(now);
      assert.equal(first.delivered, 1);
      assert.equal(sent.length, 1);
      // Delivered rows are not picked up again.
      const second = await retryFailedEmails(now);
      assert.equal(second.retried, 0);
    } finally {
      globalThis.fetch = previousFetch;
      if (previousKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = previousKey;
    }
    assert.equal((await outbox.findOne({ _id: "retry-ok" }))?.status, "delivered");
    assert.equal((await outbox.findOne({ _id: "retry-not-yet" }))?.status, "failed");
    assert.equal((await outbox.findOne({ _id: "retry-unsafe" }))?.status, "failed");
  });
});
