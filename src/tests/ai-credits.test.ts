import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { markAiConfiguredForTests, spendAiCredits } from "../lib/ai/access.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { insertPayment } from "../repositories/payment.repository.ts";
import { createAiAddonService } from "../services/clinic/ai-addon.service.ts";
import { createPaymentService } from "../services/clinic/payment.service.ts";

const staff = (role: StaffRecord["role"], clinicId: string | null) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId: null, deletedAt: null }) as StaffRecord;
const paid = (id: string, amountPaise: number) => ({
  event: "payment_link.paid",
  payload: { payment_link: { entity: { id, amount_paid: amountPaise } }, payment: { entity: { id: `pay_${id}` } } },
});

describe("AI credits: bought online, given by ClinicTurn, low balance", () => {
  let clinicId = "";
  const ai = createAiAddonService();

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    markAiConfiguredForTests(true);
    await updateClinic(clinicId, { ai: { enabled: false, activeUntil: null, credits: 0 } });
  });
  after(async () => {
    markAiConfiguredForTests(false);
    await closeDatabase();
  });

  test("the owner sees the packs; only the owner may buy", async () => {
    const view = await ai.get(staff("owner", clinicId));
    assert.deepEqual(
      view.packs.map((pack) => [pack.credits, pack.priceInr]),
      [
        [800, 199],
        [2200, 499],
        [4800, 999],
      ],
    );
    await assert.rejects(ai.buyPack(staff("receptionist", clinicId), "ai_800"), /owner/);
    await assert.rejects(ai.buyPack(staff("owner", clinicId), "ai_free"), /Choose a credit pack/);
  });

  test("a paid pack adds credits, a year of the add-on and switches AI on, once", async () => {
    await insertPayment({ id: "plink_ai_1", clinicId, kind: "ai_credits", plan: "pro", months: 1, credits: 2200, amountPaise: 49_900 });
    const payments = createPaymentService();
    await payments.handleWebhook(paid("plink_ai_1", 49_900));
    await payments.handleWebhook(paid("plink_ai_1", 49_900)); // Razorpay redelivers
    const clinic = (await findClinicById(clinicId))!;
    assert.equal(clinic.ai.credits, 2200, "credited once");
    assert.equal(clinic.ai.enabled, true);
    const days = (Date.parse(clinic.ai.activeUntil!) - Date.now()) / 86_400_000;
    assert.ok(days > 364 && days <= 365, "a year from today");

    // A second pack extends from the current end, not from today.
    await insertPayment({ id: "plink_ai_2", clinicId, kind: "ai_credits", plan: "pro", months: 1, credits: 800, amountPaise: 19_900 });
    await payments.handleWebhook(paid("plink_ai_2", 19_900));
    const again = (await findClinicById(clinicId))!;
    assert.equal(again.ai.credits, 3000);
    assert.ok((Date.parse(again.ai.activeUntil!) - Date.now()) / 86_400_000 > 729);

    // A wrong amount gives nothing.
    await insertPayment({ id: "plink_ai_3", clinicId, kind: "ai_credits", plan: "pro", months: 1, credits: 4800, amountPaise: 99_900 });
    await payments.handleWebhook(paid("plink_ai_3", 100));
    assert.equal((await findClinicById(clinicId))!.ai.credits, 3000);

    const view = await ai.get(staff("owner", clinicId));
    assert.equal(view.ledger.filter((row) => row.kind === "purchase").length, 2);
    assert.equal(view.ledger[0]!.amountInr, 199);
  });

  test("ClinicTurn can add, take back (never below zero) and end the add-on; others cannot", async () => {
    await assert.rejects(ai.grant(staff("owner", clinicId), clinicId, { addCredits: 500 }), /ClinicTurn admins/);
    await assert.rejects(ai.adminView(staff("owner", clinicId), clinicId), /ClinicTurn admins/);
    const admin = staff("superadmin", null);
    let view = await ai.grant(admin, clinicId, { addCredits: 500, note: "Trial, paid by UPI" });
    assert.equal(view.credits, 3500);
    assert.equal(view.ledger[0]!.note, "Trial, paid by UPI");
    view = await ai.grant(admin, clinicId, { addCredits: -9000 });
    assert.equal(view.credits, 0, "never below zero");
    await assert.rejects(ai.grant(admin, clinicId, {}), /Add credits or set an end date/);
    view = await ai.grant(admin, clinicId, { activeUntil: null });
    assert.equal(view.activeUntil, null);
    assert.equal(view.enabled, false, "ending the add-on switches AI off");
    assert.equal((await ai.adminView(admin, clinicId)).ledger[0]!.kind, "validity");
  });

  test("the owner is told once when credits run low and once when they run out", async () => {
    await ai.grant(staff("superadmin", null), clinicId, { addCredits: 102, activeUntil: new Date(Date.now() + 86_400_000 * 30).toISOString() });
    await updateClinic(clinicId, { ai: { ...(await findClinicById(clinicId))!.ai, enabled: true } });
    const alerts = () => collection<{ title: string }>("inbox_items").find({ clinicId, title: /AI credits/ } as never).toArray();
    assert.ok(await spendAiCredits(clinicId, "frontDesk")); // 101 left
    assert.equal((await alerts()).length, 0);
    assert.ok(await spendAiCredits(clinicId, "frontDesk")); // 100 left: low
    assert.ok(await spendAiCredits(clinicId, "frontDesk")); // 99: no repeat
    assert.deepEqual((await alerts()).map((row) => row.title), ["AI credits running low"]);
    await ai.grant(staff("superadmin", null), clinicId, { addCredits: -98 }); // 1 left
    assert.ok(await spendAiCredits(clinicId, "frontDesk")); // 0
    assert.equal(await spendAiCredits(clinicId, "frontDesk"), false);
    assert.deepEqual((await alerts()).map((row) => row.title).sort(), ["AI credits running low", "AI credits used up"]);
  });
});
