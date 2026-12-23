import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { findStaffByEmail } from "../repositories/staff.repository.ts";
import { createAdminClinicService } from "../services/admin/admin-clinic.service.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { clearRateLimits } from "../lib/rate-limit.ts";
import type { StaffRecord } from "../domain.ts";
import { findClinicById } from "../repositories/clinic.repository.ts";

const auth = createAuthService("test-secret-test-secret-test-secret");
const admin = createAdminClinicService();
let counter = 0;
const fresh = () => {
  counter += 1;
  const n = `${Date.now()}`.slice(-5) + counter;
  return {
    clinicName: `Sunrise Clinic ${n}`,
    slug: `sunrise-${n}`,
    ownerName: "Dr. Asha Mehta",
    ownerEmail: `asha.${n}@example.com`,
    phone: `97${String(10000000 + counter * 7919).slice(0, 8)}`,
    address: "Ahmedabad",
    location: { addressLine: "12 MG Road, Navrangpura", city: "Ahmedabad", state: "Gujarat", pincode: "380009" },
    specialty: "Dental",
  };
};

/** Runs one call as if on a production host with no mail provider: every email fails. */
async function withMailDown<T>(work: () => Promise<T>) {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    return await work();
  } finally {
    process.env.NODE_ENV = previous;
  }
}

describe("clinic registration", () => {
  let superadmin: StaffRecord;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const row = await findStaffByEmail("admin@clinicqueue.test");
    assert.ok(row);
    superadmin = row;
  });
  after(async () => closeDatabase());

  test("self-serve: details, emailed code, password, then the desk opens on a Pro trial", async () => {
    clearRateLimits();
    const input = fresh();
    const result = await auth.registerClinic(input);
    assert.equal(result.verificationEmailSent, true);
    assert.equal(result.plan, "pro");
    assert.match(result.devCode ?? "", /^\d{6}$/);

    // Unfinished signup: resume setup, do not pretend the password is wrong.
    await assert.rejects(auth.login(input.ownerEmail, "Whatever@123"), { statusCode: 403, code: "registration_pending" });
    const pendingClinic = await findClinicBySlug(input.slug);
    assert.equal(pendingClinic?.status, "inactive");
    assert.equal(pendingClinic?.statusReason, "Awaiting email verification");

    const verified = await auth.verifyEmailCode(input.ownerEmail, result.devCode ?? "");
    if (!("passwordRequired" in verified) || !verified.setupToken) throw new Error("expected a password step");
    const opened = await auth.setupPassword(verified.setupToken, "Sunrise@2026");
    assert.ok(opened.token);
    const signedIn = await auth.login(input.ownerEmail, "Sunrise@2026");
    assert.equal(signedIn.staff.role, "owner");

    const clinic = await findClinicBySlug(input.slug);
    assert.equal(clinic?.status, "active");
    assert.equal(clinic?.statusReason, null);
    assert.equal(clinic?.subscriptionStatus, "trialing");
    // The owner adds doctors from the desk; signup does not invent one.
    assert.equal(await collection("doctors").countDocuments({ clinicId: clinic?.id } as never), 0);
  });

  test("the booking code is made from the clinic name and is always unique", async () => {
    const one = fresh();
    const two = fresh();
    const name = `Shree Ganesh Clinic ${one.slug.slice(-5)}`;
    const first = await auth.registerClinic({ ...one, clinicName: name, slug: undefined });
    const second = await auth.registerClinic({ ...two, clinicName: name, slug: undefined });
    assert.equal(first.slug, `shree-ganesh-clinic-${one.slug.slice(-5)}`);
    assert.equal(second.slug, `${first.slug}-2`);
    // A code that is already taken is never refused: the next free one is used.
    const third = await auth.registerClinic({ ...fresh(), clinicName: "Another", slug: first.slug });
    assert.equal(third.slug, `${first.slug}-3`);
    // A name with no Latin letters still gets a code.
    const fourth = await auth.registerClinic({ ...fresh(), clinicName: "श्री क्लिनिक", slug: undefined });
    assert.match(fourth.slug, /^clinic(-\d+)?$/);
  });

  test("the plan is the last step: chosen after the password, with the Pro trial running meanwhile", async () => {
    const input = fresh();
    const result = await auth.registerClinic(input);
    const verified = await auth.verifyEmailCode(input.ownerEmail, result.devCode ?? "");
    if (!("passwordRequired" in verified) || !verified.setupToken) throw new Error("expected a password step");
    const opened = await auth.setupPassword(verified.setupToken, "PlanLast@2026");
    const owner = await auth.requireStaff(`Bearer ${opened.token}`);
    const before = await auth.settings(owner);
    assert.equal(before.clinic?.needsPlanChoice, true);
    assert.equal(before.clinic?.subscriptionStatus, "trialing");

    // Starter has the same 2 months free as Pro: no request to approve, and the trial end stays.
    const trialEnd = (await findClinicBySlug(result.slug))?.trialEndsAt;
    const after = await auth.choosePlan(owner, "starter");
    assert.equal(after.clinic?.needsPlanChoice, false);
    assert.equal(after.clinic?.planRequest ?? null, null);
    assert.equal(after.clinic?.plan, "starter");
    assert.equal(after.clinic?.subscriptionStatus, "trialing");
    assert.equal(after.clinic?.isTrialExpired, false);
    assert.ok((after.clinic?.trialDaysRemaining ?? 0) >= 59);

    const clinic = (await findClinicBySlug(result.slug))!;
    assert.equal(clinic.trialEndsAt, trialEnd);
    assert.equal(clinic.requiresAdminApproval, true, "ClinicTurn still opens the desk");
    const { isTrialExpired, assertActiveSubscription, planAccessBlockedMessage } = await import("../lib/subscription.ts");
    assert.doesNotThrow(() => assertActiveSubscription({ ...clinic, requiresAdminApproval: false }));
    const later = new Date(new Date(trialEnd!).getTime() + 60_000);
    assert.equal(isTrialExpired(clinic, later), true);
    assert.match(planAccessBlockedMessage(clinic), /free Starter trial has ended/);

    // Paying early keeps the free days: the paid month starts when the trial ends.
    const { paidPeriodStart } = await import("../services/clinic/plan-activation.ts");
    assert.equal(paidPeriodStart(clinic, "starter").from.toISOString(), trialEnd);
  });

  test("Solo starts on the free trial too; Enterprise stays a request", async () => {
    for (const plan of ["solo", "enterprise"] as const) {
      const input = fresh();
      const result = await auth.registerClinic(input);
      const verified = await auth.verifyEmailCode(input.ownerEmail, result.devCode ?? "");
      if (!("passwordRequired" in verified) || !verified.setupToken) throw new Error("expected a password step");
      const owner = await auth.requireStaff(`Bearer ${(await auth.setupPassword(verified.setupToken, "PlanPick@2026")).token}`);
      const after = await auth.choosePlan(owner, plan);
      assert.equal(after.clinic?.subscriptionStatus, "trialing");
      assert.equal(after.clinic?.plan, plan === "solo" ? "solo" : "pro");
      assert.equal(after.clinic?.planRequest?.plan ?? null, plan === "solo" ? null : "enterprise");
    }
  });

  test("choosing Pro at the last step starts the trial and stops asking", async () => {
    const input = fresh();
    const result = await auth.registerClinic(input);
    const verified = await auth.verifyEmailCode(input.ownerEmail, result.devCode ?? "");
    if (!("passwordRequired" in verified) || !verified.setupToken) throw new Error("expected a password step");
    const owner = await auth.requireStaff(`Bearer ${(await auth.setupPassword(verified.setupToken, "ProLast@2026")).token}`);
    const after = await auth.choosePlan(owner, "pro");
    assert.equal(after.clinic?.needsPlanChoice, false);
    assert.equal(after.clinic?.planRequest ?? null, null);
  });

  test("the clinic's address is stored in parts and as one line for patients", async () => {
    const input = fresh();
    const result = await auth.registerClinic(input);
    const clinic = await findClinicBySlug(result.slug);
    assert.equal(clinic?.address, "12 MG Road, Navrangpura, Ahmedabad, Gujarat 380009");
    assert.deepEqual([clinic?.addressLine, clinic?.city, clinic?.state, clinic?.pincode], ["12 MG Road, Navrangpura", "Ahmedabad", "Gujarat", "380009"]);
    assert.equal(clinic?.specialty, "Dental");
    // The city is not repeated when it is already in the street line; the state is matched to the list.
    const again = await auth.registerClinic({
      ...fresh(),
      location: { addressLine: "  Shop 4,  Satellite   Ahmedabad ", city: "ahmedabad", state: "gujarat", pincode: "380 015" },
    });
    assert.equal((await findClinicBySlug(again.slug))?.address, "Shop 4, Satellite Ahmedabad, Gujarat 380015");
  });

  test("signup without an address works, and the owner adds it from the clinic profile later", async () => {
    const { location: _skip, ...input } = fresh();
    const result = await auth.registerClinic(input);
    assert.equal((await findClinicBySlug(result.slug))?.address, null);
    const verified = await auth.verifyEmailCode(input.ownerEmail, result.devCode ?? "");
    if (!("passwordRequired" in verified) || !verified.setupToken) throw new Error("expected a password step");
    const owner = await auth.requireStaff(`Bearer ${(await auth.setupPassword(verified.setupToken, "Later@2026")).token}`);
    const saved = await auth.updateSettings(owner, {
      name: input.clinicName,
      address: null,
      phone: null,
      turnAlertAhead: 2,
      location: { addressLine: "3rd floor, Sapphire Complex, CG Road", city: "Ahmedabad", state: "Gujarat", pincode: "380006" },
    });
    assert.equal(saved.clinic?.address, "3rd floor, Sapphire Complex, CG Road, Ahmedabad, Gujarat 380006");
    assert.equal(saved.clinic?.pincode, "380006");
    await assert.rejects(
      auth.updateSettings(owner, { name: input.clinicName, address: null, phone: null, turnAlertAhead: 2, location: { addressLine: "3rd floor, CG Road", city: "Ahmedabad", state: "Gujarat", pincode: "12" } }),
      { statusCode: 400, message: /PIN/ },
    );
  });

  test("a wrong PIN code, unknown state, or missing address is refused before anything is saved", async () => {
    const input = fresh();
    for (const [location, message] of [
      [{ ...input.location, pincode: "38009" }, /6-digit PIN/],
      [{ ...input.location, pincode: "080009" }, /6-digit PIN/],
      [{ ...input.location, state: "Gujrat Pradesh" }, /state/],
      [{ ...input.location, addressLine: "12" }, /address/],
      [{ ...input.location, city: "" }, /city/],
    ] as const) {
      await assert.rejects(auth.registerClinic({ ...input, location }), { statusCode: 400, message });
    }
    assert.equal(await findStaffByEmail(input.ownerEmail, { includeDeleted: true }), undefined);
  });

  test("a client cannot pick a paid plan at signup", async () => {
    const input = fresh();
    const result = await auth.registerClinic({ ...input, plan: "enterprise" });
    assert.equal(result.plan, "pro");
  });

  test("if the verification email cannot be sent, nothing is saved and the same details work again", async () => {
    const input = fresh();
    await assert.rejects(withMailDown(() => auth.registerClinic(input)), { statusCode: 503, code: "email_failed" });
    assert.equal(await findClinicBySlug(input.slug), undefined);
    assert.equal(await findStaffByEmail(input.ownerEmail, { includeDeleted: true }), undefined);
    assert.deepEqual(await auth.registrationStatus(input.ownerEmail), { state: "new" });

    const retry = await auth.registerClinic(input);
    assert.equal(retry.verificationEmailSent, true);
  });

  test("a wrong code is refused, and a resend issues a new one", async () => {
    const input = fresh();
    const first = await auth.registerClinic(input);
    await assert.rejects(auth.verifyEmailCode(input.ownerEmail, first.devCode === "000000" ? "111111" : "000000"), { statusCode: 400 });
    const again = await auth.resendVerification(input.ownerEmail);
    assert.equal(again.sent, true);
    assert.match(again.devCode ?? "", /^\d{6}$/);
    // The old code stops working once a new one is sent.
    if (first.devCode !== again.devCode) {
      await assert.rejects(auth.verifyEmailCode(input.ownerEmail, first.devCode ?? ""), { statusCode: 400 });
    }
    const ok = await auth.verifyEmailCode(input.ownerEmail, again.devCode ?? "");
    assert.ok("passwordRequired" in ok);
  });

  test("wrong email: the browser that signed up can undo it and register again with the same mobile and code", async () => {
    const input = fresh();
    const first = await auth.registerClinic(input);
    await assert.rejects(auth.cancelRegistration("not.a-token"), { statusCode: 400 });
    await auth.cancelRegistration(first.cancelToken);
    assert.equal(await findClinicBySlug(input.slug), undefined);
    const second = await auth.registerClinic({ ...input, ownerEmail: `fixed.${input.ownerEmail}` });
    assert.equal(second.slug, input.slug);
    // A finished signup cannot be undone with its old token.
    const verified = await auth.verifyEmailCode(`fixed.${input.ownerEmail}`, second.devCode ?? "");
    if (!("passwordRequired" in verified) || !verified.setupToken) throw new Error("expected a password step");
    await auth.setupPassword(verified.setupToken, "Fixed@2026");
    await assert.rejects(auth.cancelRegistration(second.cancelToken), { statusCode: 409 });
  });

  test("availability: a taken booking code gets a suggestion, a taken mobile is reported", async () => {
    const input = fresh();
    await auth.registerClinic(input);
    const taken = await auth.registerAvailability({ slug: input.slug, phone: input.phone });
    assert.equal(taken.slug?.available, false);
    assert.equal(taken.slug?.suggestion, `${input.slug}-2`);
    assert.equal(taken.phone?.available, false);
    const open = await auth.registerAvailability({ slug: `${input.slug}-free`, phone: "9123400000" });
    assert.deepEqual(open, { slug: { available: true, suggestion: null }, phone: { available: true } });
  });

  test("with self-signup closed, admin creates a pathology lab too, on its own trial, never on Solo", async () => {
    const person = fresh();
    const input = { clinicName: `Shree Pathology ${person.slug}`, slug: `lab-${person.slug}`, address: null, phone: person.phone, ownerName: person.ownerName, ownerEmail: `lab.${person.ownerEmail}`, kind: "lab" as const };
    await assert.rejects(admin.createClinic(superadmin, { ...input, plan: "solo", startProTrial: true }), /Solo is for a doctor/);
    const created = await admin.createClinic(superadmin, { ...input, plan: "starter", startProTrial: true });
    const lab = await findClinicById(created.clinicId);
    assert.deepEqual([lab?.kind, lab?.plan, lab?.subscriptionStatus, lab?.requiresAdminApproval], ["lab", "starter", "trialing", false]);
  });

  test("admin: a new clinic invites the owner to choose a password; no password is set by the admin", async () => {
    const input = fresh();
    const created = await admin.createClinic(superadmin, {
      clinicName: input.clinicName,
      slug: input.slug,
      address: input.address,
      phone: input.phone,
      plan: "starter",
      billingMonths: 12,
      ownerName: input.ownerName,
      ownerEmail: input.ownerEmail,
    });
    assert.equal(created.inviteSent, true);
    assert.match(created.devInviteUrl ?? "", /\/verify-email\?token=/);
    const owner = await findStaffByEmail(input.ownerEmail);
    assert.equal(owner?.passwordSet, false);
    await assert.rejects(auth.login(input.ownerEmail, "Anything@123"), { statusCode: 403, code: "registration_pending" });

    const token = decodeURIComponent((created.devInviteUrl ?? "").split("token=")[1] ?? "");
    const done = await auth.verifyEmail(token, "Starter@2026");
    assert.ok("token" in done);
    assert.equal((await auth.login(input.ownerEmail, "Starter@2026")).staff.role, "owner");
    // Once the password is chosen, the invite cannot be sent again.
    await assert.rejects(admin.resendOwnerInvite(superadmin, created.clinicId), { statusCode: 409 });
  });

  test("admin: if the invite email fails, the clinic is not created", async () => {
    const input = fresh();
    await assert.rejects(
      withMailDown(() =>
        admin.createClinic(superadmin, {
          clinicName: input.clinicName,
          slug: input.slug,
          address: null,
          phone: input.phone,
          plan: "pro",
          ownerName: input.ownerName,
          ownerEmail: input.ownerEmail,
        }),
      ),
      { statusCode: 503, code: "email_failed" },
    );
    assert.equal(await findClinicBySlug(input.slug), undefined);
    assert.equal(await findStaffByEmail(input.ownerEmail, { includeDeleted: true }), undefined);
  });

  test("admin: an owner who has not chosen a password can be sent a new invite; others cannot", async () => {
    const input = fresh();
    const created = await admin.createClinic(superadmin, {
      clinicName: input.clinicName,
      slug: input.slug,
      address: null,
      phone: input.phone,
      plan: "pro",
      ownerName: input.ownerName,
      ownerEmail: input.ownerEmail,
    });
    const again = await admin.resendOwnerInvite(superadmin, created.clinicId);
    assert.equal(again.email, input.ownerEmail);
    await assert.rejects(admin.resendOwnerInvite({ ...superadmin, role: "owner" }, created.clinicId), { statusCode: 403 });
  });
});
