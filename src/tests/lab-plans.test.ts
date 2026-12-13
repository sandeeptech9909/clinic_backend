import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createDoctorService } from "../services/clinic/doctor.service.ts";
import { clearPricingCache, createPricingService, planPrice, publicPricing } from "../services/pricing/pricing.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";

describe("clinic and lab plans", () => {
  const notifications = createNotificationService({ async send() { return { id: "mock" }; } }, "http://localhost:3000", { enqueue: async () => undefined });
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const doctors = createDoctorService(notifications);
  const pricing = createPricingService();
  let clinicId = "";

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
  });
  after(async () => closeDatabase());

  test("labs have their own prices; Admin can change them apart from the clinic's", async () => {
    const before = await publicPricing();
    assert.deepEqual(
      [before.labPlans.starter.monthly, before.labPlans.pro.monthly, before.labPlans.enterprise.monthly],
      [999, 2999, 5999],
      "a lab's own prices to start",
    );
    assert.deepEqual([before.plans.starter.monthly, before.plans.pro.monthly, before.plans.enterprise.monthly], [1999, 4499, 9999]);
    const admin = await auth.requireStaff(`Bearer ${(await auth.login("admin@clinicqueue.test", "admin12345")).token}`);
    const rows = (list: typeof before.plans) => ({
      solo: { monthly: list.solo.monthly, annual: list.solo.annual, messages: list.solo.messages },
      starter: { monthly: list.starter.monthly, annual: list.starter.annual, messages: list.starter.messages },
      pro: { monthly: list.pro.monthly, annual: list.pro.annual, messages: list.pro.messages },
      enterprise: { monthly: list.enterprise.monthly, annual: list.enterprise.annual, messages: list.enterprise.messages },
    });
    const labPlans = { ...rows(before.plans), pro: { monthly: 3999, annual: 39990, messages: 4000 } };
    await assert.rejects(
      pricing.update(admin, { plans: rows(before.plans), labPlans: { ...labPlans, pro: { ...labPlans.pro, monthly: 1, annual: 1 } }, packs: before.packs, marketingCredits: before.marketingCredits }),
      /Lab plans must cost more as they grow/,
    );
    await pricing.update(admin, { plans: rows(before.plans), labPlans, packs: before.packs, marketingCredits: before.marketingCredits });
    clearPricingCache();
    assert.equal(await planPrice("pro", 1, "lab"), 3999);
    assert.equal(await planPrice("pro", 1, "clinic"), before.plans.pro.monthly, "clinic prices did not move");
    assert.equal((await publicPricing()).labPlans.pro.annualMonthly, Math.round(39990 / 12));
    // Saving only the clinic prices keeps the lab prices.
    await pricing.update(admin, { plans: rows(before.plans), packs: before.packs, marketingCredits: before.marketingCredits });
    clearPricingCache();
    assert.equal(await planPrice("pro", 1, "lab"), 3999);

    // A lab owner sees the lab prices; the clinic owner the clinic ones.
    const owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
    assert.equal((await auth.settings(owner)).clinic?.planPrices?.pro, before.plans.pro.monthly);
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { kind: "lab" } } as never);
    try {
      assert.equal((await auth.settings(owner)).clinic?.planPrices?.pro, 3999);
      // A lab has counters and staff logins, never doctors.
      await assert.rejects(doctors.create(owner, { name: "Dr. Not Here", email: "not-here@example.com", specialty: "GP", avgConsultMinutes: 8 }), /Labs do not add doctors/);
    } finally {
      await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { kind: "clinic" } } as never);
    }
  });
});
