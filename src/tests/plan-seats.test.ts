import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { canRunDesk, LAB_PLAN_LIMITS, PLAN_LIMITS, planLimitsFor } from "../domain.ts";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { enforceDoctorActiveSeats, listDoctors } from "../repositories/doctor.repository.ts";
import { listClinicStaff, softDeleteStaff } from "../repositories/staff.repository.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createStaffService } from "../services/clinic/staff.service.ts";
import { createAdminSeatsService } from "../services/admin/admin-seats.service.ts";
import { createCreditService } from "../services/clinic/credit.service.ts";
import { clearPricingCache, createPricingService, currentPricing, DEFAULT_PRICING } from "../services/pricing/pricing.service.ts";

describe("plan seats and a doctor working alone", () => {
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const staffService = createStaffService();
  let clinicId = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
  });

  after(async () => {
    await closeDatabase();
  });

  const signIn = async (email: string, password: string) => auth.requireStaff(`Bearer ${(await auth.login(email, password)).token}`);

  test("clinic plans: doctors / reception / branches 2-1-1, 10-2-2, 20-5-3; messages 500, 2,000, 5,000", () => {
    assert.deepEqual(
      (["starter", "pro", "enterprise"] as const).map((plan) => [PLAN_LIMITS[plan].maxDoctors, PLAN_LIMITS[plan].maxReceptionists, PLAN_LIMITS[plan].maxBranches]),
      [[2, 1, 1], [10, 2, 2], [20, 5, 3]],
    );
    assert.deepEqual((["starter", "pro", "enterprise"] as const).map((plan) => PLAN_LIMITS[plan].monthlyMessageCredits), [500, 2000, 5000]);
  });

  test("a lab reads its own limits table, a clinic the clinic table", () => {
    assert.notEqual(LAB_PLAN_LIMITS, PLAN_LIMITS);
    assert.deepEqual(planLimitsFor({ plan: "pro", kind: "lab" }), LAB_PLAN_LIMITS.pro);
    assert.deepEqual(planLimitsFor({ plan: "pro", kind: "clinic" }), PLAN_LIMITS.pro);
    assert.deepEqual(planLimitsFor({ plan: null }), PLAN_LIMITS.starter, "no plan is Starter, no kind is a clinic");
    assert.deepEqual(
      (["starter", "pro", "enterprise"] as const).map((plan) => [LAB_PLAN_LIMITS[plan].maxReceptionists, LAB_PLAN_LIMITS[plan].maxCollectors, LAB_PLAN_LIMITS[plan].maxBranches]),
      [[1, 1, 1], [2, 3, 2], [5, 8, 3]],
    );
  });

  test("Starter can have one reception login, not a second", async () => {
    await updateClinic(clinicId, { plan: "starter", subscriptionStatus: "active" });
    const owner = await signIn("owner@cityclinic.test", "owner12345");
    const reception = (await listClinicStaff(clinicId)).filter((person) => person.role === "receptionist");
    assert.equal(reception.length, 1, "the demo clinic has one reception login");
    // The one reception login still signs in on Starter.
    const desk = await signIn("desk@cityclinic.test", "desk12345");
    assert.equal(desk.role, "receptionist");
    await assert.rejects(
      staffService.createReceptionist(owner, { name: "Second Desk", email: "second.desk@example.com", password: "Desk@2026xyz", profile: { mobile: "9876543210", joinedOn: "2026-01-01" } }),
      /1 reception login/,
    );
    await updateClinic(clinicId, { plan: "pro" });
    const made = await staffService.createReceptionist(owner, { name: "Second Desk", email: "second.desk@example.com", password: "Desk@2026xyz", profile: { mobile: "9876543210", joinedOn: "2026-01-01" } });
    assert.equal(made.role, "receptionist", "Pro takes more");
    // Back on Starter with two, reception cannot sign in until the extra one is removed.
    await updateClinic(clinicId, { plan: "starter" });
    await assert.rejects(signIn("desk@cityclinic.test", "desk12345"), /includes 1 reception login/);
    await softDeleteStaff(made.id, new Date().toISOString());
    assert.equal((await signIn("desk@cityclinic.test", "desk12345")).role, "receptionist");
    await updateClinic(clinicId, { plan: "pro" });
  });

  test("a doctor with no reception login and no other doctor runs the desk", async () => {
    const doctor = await signIn("doctor@cityclinic.test", "doctor12345");
    assert.equal(doctor.soloDesk, false, "a reception login exists");
    assert.equal(canRunDesk(doctor), false);

    for (const person of (await listClinicStaff(clinicId)).filter((row) => row.role === "receptionist")) {
      await softDeleteStaff(person.id, new Date().toISOString());
    }
    const doctors = (await listDoctors(clinicId)).filter((row) => row.isActive);
    assert.ok(doctors.length > 1, "the demo clinic has more than one doctor");
    const solo = await signIn("doctor@cityclinic.test", "doctor12345");
    assert.equal(solo.soloDesk, false, "other doctors may need the desk too, so the owner keeps it");

    await enforceDoctorActiveSeats(clinicId, [solo.doctorId!]);
    const alone = await signIn("doctor@cityclinic.test", "doctor12345");
    assert.equal(alone.soloDesk, true);
    assert.equal(canRunDesk(alone), true);
    assert.equal(auth.publicStaff(alone).soloDesk, true, "the app is told, so it shows fees, receipts and chat");
  });

  test("Admin → Pricing changes seats per plan, for clinics and labs on their own", async () => {
    const admin = await signIn("admin@clinicqueue.test", "admin12345");
    const pricing = createPricingService();
    const owner = await signIn("owner@cityclinic.test", "owner12345");
    await updateClinic(clinicId, { plan: "starter" });
    // The code's seats until someone saves others.
    assert.equal(planLimitsFor({ plan: "starter", kind: "clinic" }).maxReceptionists, 1);
    const saved = await pricing.update(admin, {
      plans: { ...DEFAULT_PRICING.plans, starter: { ...DEFAULT_PRICING.plans.starter, reception: 2, doctors: 3 } },
      labPlans: { ...DEFAULT_PRICING.labPlans!, pro: { ...DEFAULT_PRICING.labPlans!.pro, collectors: 7 } },
      packs: DEFAULT_PRICING.packs,
      marketingCredits: 7,
    });
    assert.equal(saved.plans.starter.reception, 2, "the admin sees what was saved");
    assert.equal(planLimitsFor({ plan: "starter", kind: "clinic" }).maxReceptionists, 2);
    assert.equal(planLimitsFor({ plan: "starter", kind: "clinic" }).maxDoctors, 3);
    assert.equal(planLimitsFor({ plan: "starter", kind: "lab" }).maxReceptionists, 1, "a lab keeps its own seats");
    assert.equal(planLimitsFor({ plan: "pro", kind: "lab" }).maxCollectors, 7);
    assert.equal(planLimitsFor({ plan: "pro", kind: "clinic" }).maxCollectors, PLAN_LIMITS.pro.maxCollectors);
    // A second reception login now fits on Starter, and the session says so.
    const made = await staffService.createReceptionist(owner, { name: "Second Desk", email: "seat.two@example.com", password: "Desk@2026xyz", profile: { mobile: "9876543210", joinedOn: "2026-01-01" } });
    assert.equal((await auth.settings(owner)).clinic?.maxReceptionists, 2);
    await softDeleteStaff(made.id, new Date().toISOString());
    // Saved without seats (an older admin page): back to the code's seats.
    await pricing.update(admin, { plans: DEFAULT_PRICING.plans, labPlans: DEFAULT_PRICING.labPlans, packs: DEFAULT_PRICING.packs, marketingCredits: 7 });
    clearPricingCache();
    await currentPricing();
    assert.equal(planLimitsFor({ plan: "starter", kind: "clinic" }).maxReceptionists, 1);
    await updateClinic(clinicId, { plan: "pro" });
  });

  test("Admin can give one clinic its own seats and messages; empty means the plan's", async () => {
    const admin = await signIn("admin@clinicqueue.test", "admin12345");
    const seats = createAdminSeatsService();
    await updateClinic(clinicId, { plan: "starter" });
    const before = await seats.get(admin, clinicId);
    assert.equal(before.planSeats.reception, 1);
    assert.equal(before.overrides.reception, null);
    assert.equal(before.effective.reception, 1);

    const after = await seats.set(admin, clinicId, { reception: 3, messages: 1234, doctors: null });
    assert.equal(after.effective.reception, 3, "the deal wins over the plan");
    assert.equal(after.effective.doctors, before.planSeats.doctors, "an empty seat keeps the plan's");
    const owner = await signIn("owner@cityclinic.test", "owner12345");
    const session = await auth.settings(owner);
    assert.equal(session.clinic?.maxReceptionists, 3);
    assert.equal(session.clinic?.customSeats, true);
    const credits = await createCreditService({ onlinePaymentAvailable: () => false, creditPaymentLink: async () => "", manualCreditPaymentLink: async () => "" } as never).forAdmin(admin, clinicId);
    assert.equal(credits.allowance, 1234, "the monthly WhatsApp allowance follows the deal");
    await assert.rejects(seats.set(admin, clinicId, { branches: 0 }), /at least 1 branch/);
    // Only a superadmin sets it.
    await assert.rejects(seats.set(owner, clinicId, { reception: 9 }), { statusCode: 403 });

    const cleared = await seats.set(admin, clinicId, { doctors: null, reception: null, collectors: null, branches: null, messages: null });
    assert.equal(cleared.effective.reception, 1);
    assert.equal((await auth.settings(owner)).clinic?.customSeats, false);
    await updateClinic(clinicId, { plan: "pro" });
  });
});
