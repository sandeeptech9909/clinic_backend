import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { planLimitsFor, type StaffRecord } from "../domain.ts";
import { keepSeatsInUse } from "../lib/seat-migration.ts";
import { orgSeatUse } from "../lib/seat-use.ts";
import { findClinicById, findClinicBySlug, setClinicSeats, setMetaFunds, updateClinic } from "../repositories/clinic.repository.ts";
import { createAdminClinicService } from "../services/admin/admin-clinic.service.ts";
import { createAdminSeatsService } from "../services/admin/admin-seats.service.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { extrasForPlan, quoteSeatChange, seatSummary } from "../services/clinic/extra-seats.service.ts";
import { chargeOwnNumberMessage, ownNumberPaymentBlocked, recordMetaFunds } from "../services/clinic/meta-funds.service.ts";
import { createOrgService } from "../services/clinic/org.service.ts";
import { createPaymentService } from "../services/clinic/payment.service.ts";
import { createStaffService } from "../services/clinic/staff.service.ts";
import { extraSeatsPrice, planPriceWithSeats } from "../services/pricing/pricing.service.ts";

const NO_SEATS = { doctors: 0, reception: 0, collectors: 0, branches: 0 };

describe("plans: seats across branches, extra seats, Custom, and the Meta balance", () => {
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const org = createOrgService({ sessionFor: (staff) => auth.settings(staff) });
  const staffService = createStaffService();
  const adminClinic = createAdminClinicService();
  let owner: StaffRecord;
  let admin: StaffRecord;
  let clinicId = "";
  let counter = 0;
  const phone = () => `+9197${String(30000000 + ++counter)}`;
  const signIn = async (email: string, password: string) => auth.requireStaff(`Bearer ${(await auth.login(email, password)).token}`);
  const paidFor = (days: number) => ({ subscriptionStatus: "active" as const, planExpiresAt: new Date(Date.now() + days * 86_400_000).toISOString(), billingPeriodMonths: 1 as const });

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    await updateClinic(clinicId, { orgId: clinicId, orgPrimary: true, orgFrozen: false, plan: "pro", ...paidFor(30) });
    owner = await signIn("owner@cityclinic.test", "owner12345");
    admin = await signIn("admin@clinicqueue.test", "admin12345");
  });

  after(async () => closeDatabase());

  test("a plan's prices: the plan plus extra seats; a year is 10 months", async () => {
    assert.equal(await extraSeatsPrice("clinic", { doctors: 2, reception: 1, branches: 1 }, 1), 2 * 599 + 299 + 1499);
    assert.equal(await extraSeatsPrice("lab", { reception: 1, collectors: 2, branches: 1 }, 1), 299 + 2 * 299 + 999);
    assert.equal(await extraSeatsPrice("clinic", { doctors: 1 }, 12), 5990);
    // Custom: Enterprise + 7 doctors, 3 reception, 1 branch = ₹16,588 a month.
    assert.equal(await planPriceWithSeats("enterprise", 1, "clinic", { doctors: 7, reception: 3, branches: 1 }), 16588);
    // A lab Custom: Enterprise + 3 reception, 7 collectors, 2 branches = ₹10,987.
    assert.equal(await planPriceWithSeats("enterprise", 1, "lab", { reception: 3, collectors: 7, branches: 2 }), 10987);
  });

  test("seats count across all branches, and an extra seat makes room", async () => {
    // Exactly the Pro seats in use: no free or bought seats.
    await setClinicSeats(clinicId, { extraSeats: NO_SEATS, bonusSeats: NO_SEATS });
    const made = await org.createBranch(owner, { name: "City Clinic West", phone: phone(), address: "SG Highway" });
    owner = { ...owner, clinicId };
    const branchId = made.branch.id;
    const use = await orgSeatUse({ id: clinicId, orgId: clinicId });
    const limits = planLimitsFor(await findClinicById(clinicId));
    assert.equal(limits.maxDoctors, 10);
    // Fill the doctor seats from the branch, then one more is refused there and at the main clinic.
    for (let index = use.doctors; index < limits.maxDoctors; index += 1) {
      await adminClinic.createDoctor(admin, branchId, { name: `Dr Branch ${index}`, specialty: "GP", avgConsultMinutes: 10 });
    }
    assert.equal((await orgSeatUse({ id: branchId, orgId: clinicId })).doctors, 10, "both branches together");
    await assert.rejects(
      adminClinic.createDoctor(admin, clinicId, { name: "Dr Eleven", specialty: "GP", avgConsultMinutes: 10 }),
      /includes 10 doctors across all branches, and 10 are in use.*₹599\/month/,
    );
    await assert.rejects(adminClinic.createDoctor(admin, branchId, { name: "Dr Eleven", specialty: "GP", avgConsultMinutes: 10 }), /10 are in use/);
    // One bought doctor seat: the branch reads it too, and the eleventh doctor fits.
    await setClinicSeats(clinicId, { extraSeats: { ...NO_SEATS, doctors: 1 } });
    const { syncOrgPlanFromPrimary } = await import("../lib/org-branches.ts");
    await syncOrgPlanFromPrimary(clinicId);
    assert.equal(planLimitsFor(await findClinicById(branchId)).maxDoctors, 11);
    await adminClinic.createDoctor(admin, branchId, { name: "Dr Eleven", specialty: "GP", avgConsultMinutes: 10 });
    // Reception is shared the same way: Pro has 2 across both branches.
    const reception = (await orgSeatUse({ id: clinicId, orgId: clinicId })).reception;
    for (let index = reception; index < 2; index += 1) {
      await staffService.createReceptionist(owner, { name: `Desk ${index}`, email: `desk.${index}@example.com`, password: "Desk@2026xyz", profile: { mobile: "9876543210", joinedOn: "2026-01-01" } });
    }
    await assert.rejects(
      staffService.createReceptionist(owner, { name: "Desk Three", email: "desk.three@example.com", password: "Desk@2026xyz", profile: { mobile: "9876543210", joinedOn: "2026-01-01" } }),
      /includes 2 reception logins across all branches.*₹299\/month/,
    );
  });

  test("renewal costs the plan plus bought seats; a plan change keeps everyone working", async () => {
    const primary = (await findClinicById(clinicId))!;
    assert.deepEqual(await extrasForPlan(primary, "pro"), { ...NO_SEATS, doctors: 1 }, "same plan: what was bought");
    // Enterprise includes 20 doctors and 5 reception: nothing extra needed.
    assert.deepEqual(await extrasForPlan(primary, "enterprise"), NO_SEATS);
    // Starter would need extra seats for the doctors, reception and branch in use.
    const toStarter = await extrasForPlan(primary, "starter");
    assert.equal(toStarter.doctors, 9);
    assert.equal(toStarter.branches, 1);

    const summary = await seatSummary(primary);
    assert.equal(summary.planMonthly, 4499);
    assert.equal(summary.extrasMonthly, 599);
    assert.equal(summary.renewal, 4499 + 599);
    assert.equal(summary.canBuy, true);
    assert.deepEqual(summary.kinds, ["doctors", "reception", "branches"], "a clinic has no collectors to buy");
  });

  test("extra seats mid-period: the days left are paid now; fewer apply at once, never below what is in use", async () => {
    const primary = (await findClinicById(clinicId))!;
    await updateClinic(clinicId, paidFor(15));
    const half = await quoteSeatChange((await findClinicById(clinicId))!, { doctors: 2 });
    assert.ok(half.payNow >= 299 && half.payNow <= 320, `about half a month of one doctor seat (₹${half.payNow})`);
    assert.deepEqual(half.added, { ...NO_SEATS, doctors: 1 });
    // Taking away the seat the eleventh doctor uses is refused.
    await assert.rejects(quoteSeatChange(primary, { doctors: 0 }), /11 doctors are in use/);
    await assert.rejects(quoteSeatChange(primary, { collectors: 1 }), /Collector seats are for labs/);
    // During the free trial the plan's seats apply.
    await updateClinic(clinicId, { subscriptionStatus: "trialing" });
    await assert.rejects(quoteSeatChange((await findClinicById(clinicId))!, { doctors: 2 }), /free trial/);
    await updateClinic(clinicId, paidFor(30));

    // Online: a link for the part-period, and the seat appears once Razorpay says it is paid.
    const realFetch = globalThis.fetch;
    const requests: Array<Record<string, unknown>> = [];
    let links = 0;
    process.env.RAZORPAY_KEY_ID = "rzp_test_x";
    process.env.RAZORPAY_KEY_SECRET = "secret";
    process.env.RAZORPAY_WEBHOOK_SECRET = "whsec";
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      requests.push(JSON.parse(init.body) as Record<string, unknown>);
      links += 1;
      return new Response(JSON.stringify({ id: `plink_seats_${links}`, short_url: "https://rzp.io/i/seats" }), { status: 200 });
    }) as typeof fetch;
    try {
      const payments = createPaymentService();
      const result = await payments.changeSeats(owner, { doctors: 2, reception: 1 });
      assert.equal(result.applied, false);
      assert.equal(result.url, "https://rzp.io/i/seats");
      const amount = requests[0]!.amount as number;
      assert.ok(amount >= (599 + 299) * 90 && amount <= (599 + 299) * 100, "about a month of one doctor and one reception seat");
      assert.deepEqual((await findClinicById(clinicId))!.extraSeats, { ...NO_SEATS, doctors: 1 }, "nothing changes before payment");
      await payments.handleWebhook({
        event: "payment_link.paid",
        payload: { payment_link: { entity: { id: "plink_seats_1", amount_paid: amount } }, payment: { entity: { id: "pay_seats" } } },
      });
      assert.deepEqual((await findClinicById(clinicId))!.extraSeats, { ...NO_SEATS, doctors: 2, reception: 1 });
      // The next renewal is the plan plus those seats.
      requests.length = 0;
      await payments.paymentLink(owner, "pro", 1);
      assert.equal(requests[0]!.amount, (4499 + 2 * 599 + 299) * 100);
      assert.match(String(requests[0]!.description), /2 extra doctors, 1 extra reception/);
      // Fewer seats apply at once, with no payment.
      const fewer = await payments.changeSeats(owner, { reception: 0 });
      assert.equal(fewer.applied, true);
      assert.equal((await findClinicById(clinicId))!.extraSeats.reception, 0);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RAZORPAY_KEY_ID;
      delete process.env.RAZORPAY_KEY_SECRET;
      delete process.env.RAZORPAY_WEBHOOK_SECRET;
    }
  });

  test("when plans get fewer seats, people already working keep them free", async () => {
    await setClinicSeats(clinicId, { extraSeats: NO_SEATS, bonusSeats: NO_SEATS });
    const use = await orgSeatUse({ id: clinicId, orgId: clinicId });
    assert.ok(use.doctors > 10);
    await keepSeatsInUse();
    const clinic = (await findClinicById(clinicId))!;
    assert.equal(clinic.bonusSeats.doctors, use.doctors - 10, "the difference, free");
    assert.equal(planLimitsFor(clinic).maxDoctors, use.doctors);
    assert.equal(await planPriceWithSeats("pro", 1, "clinic", clinic.extraSeats), 4499, "and nothing more to pay");
    // Running again gives nothing more.
    await keepSeatsInUse();
    assert.equal((await findClinicById(clinicId))!.bonusSeats.doctors, use.doctors - 10);
    // The free seats reach the branch too.
    const branch = (await collection<{ _id: string; orgPrimary?: boolean }>("clinics").findOne({ orgId: clinicId, orgPrimary: false } as never))!;
    assert.equal((await findClinicById(branch._id))!.bonusSeats.doctors, use.doctors - 10);
  });

  test("Admin sets bought and free seats for one clinic and sees what it pays (Custom)", async () => {
    const seats = createAdminSeatsService();
    const saved = await seats.set(admin, clinicId, { extraSeats: { doctors: 3, branches: 1 }, bonusSeats: { reception: 2 } });
    assert.deepEqual(saved.extraSeats, { doctors: 3, reception: 0, collectors: 0, branches: 1 });
    assert.equal(saved.bonusSeats.reception, 2);
    assert.equal(saved.extrasMonthly, 3 * 599 + 1499);
    assert.equal(saved.planMonthly, 4499);
    assert.equal(saved.custom, true);
    assert.equal(saved.effective.branches, 3, "Pro's 2 and one bought");
    await seats.set(admin, clinicId, { extraSeats: NO_SEATS });
  });

  test("own number: the Meta balance estimate warns at ₹100 and ₹10, once each, and a payment stop alerts at once", async () => {
    // Not for a clinic on the ClinicTurn number.
    await assert.rejects(recordMetaFunds(owner, 500), /own WhatsApp number/);
    await updateClinic(clinicId, {
      whatsappChannelType: "dedicated",
      whatsappPhoneNumberId: "998877665544",
      whatsappDisplayPhone: "+919812300011",
      whatsappOwnLineLiveAt: new Date().toISOString(),
    });
    const view = await recordMetaFunds(owner, 101);
    assert.deepEqual([view?.addedInr, view?.leftInr], [101, 101]);
    const inbox = async () => collection<{ title: string }>("inbox_items").find({ clinicId } as never).toArray();
    const count = async (title: RegExp) => (await inbox()).filter((row) => title.test(row.title)).length;
    // A few utility messages take it under ₹100: one warning, however many more go.
    for (let index = 0; index < 10; index += 1) await chargeOwnNumberMessage((await findClinicById(clinicId))!, "visit_booked");
    assert.equal(await count(/running low/), 1);
    // Down near ₹10: the last warning, once.
    await setMetaFunds(clinicId, { ...(await findClinicById(clinicId))!.metaFunds!, spentInr: 91 });
    await chargeOwnNumberMessage((await findClinicById(clinicId))!, "visit_booked");
    await chargeOwnNumberMessage((await findClinicById(clinicId))!, "visit_booked");
    assert.equal(await count(/almost empty/), 1);
    // Meta stops sending for payment: one alert.
    await ownNumberPaymentBlocked((await findClinicById(clinicId))!);
    await ownNumberPaymentBlocked((await findClinicById(clinicId))!);
    assert.equal(await count(/Meta payment needed/), 1);
    // Noting new money starts over.
    const fresh = await recordMetaFunds(owner, 500);
    assert.equal(fresh?.blockedAt, null);
    // Waiting for template approval (not live): no Meta estimate is kept.
    await updateClinic(clinicId, { whatsappOwnLineLiveAt: null });
    await chargeOwnNumberMessage((await findClinicById(clinicId))!, "visit_booked");
    assert.equal((await findClinicById(clinicId))!.metaFunds?.spentInr, 0);
    await updateClinic(clinicId, { whatsappChannelType: "shared", whatsappPhoneNumberId: null, whatsappDisplayPhone: null });
  });
});
