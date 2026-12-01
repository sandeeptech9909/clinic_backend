import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { needsCall, signupStage } from "../lib/signup-stage.ts";
import { findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { clinicRows } from "../services/admin/admin-clinic.service.ts";
import { sendSetupReminders } from "../services/cron/setup-reminders.ts";

const HOUR = 60 * 60 * 1000;

describe("signup stages, reminders and the call list", () => {
  let clinicId = "";
  let ownerId = "";
  const sent: Array<{ to: string; round: string; gaps: string[] }> = [];
  const send = async (input: { to: string; round: string; gaps: string[] }) => {
    sent.push({ to: input.to, round: input.round, gaps: input.gaps });
    return true;
  };

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    ownerId = (await collection<{ _id: string; email: string }>("staff").findOne({ email: "owner@cityclinic.test" }))!._id;
  });

  after(async () => closeDatabase());

  test("the stage of a signup, and what is left", () => {
    const base = { needsPlanChoice: false, ownerPasswordSet: true, addressDone: true, hoursDone: true, doctorCount: 1 };
    assert.deepEqual(signupStage({ ...base, needsPlanChoice: true, ownerPasswordSet: false }), { stage: "unverified", gaps: ["verify"] });
    assert.deepEqual(signupStage({ ...base, needsPlanChoice: true }), { stage: "no_plan", gaps: ["plan"] });
    assert.deepEqual(signupStage({ ...base, doctorCount: 0, hoursDone: false }), { stage: "setup", gaps: ["hours", "doctor"] });
    assert.deepEqual(signupStage(base), { stage: "ready", gaps: [] });
    // Admin-made clinics with a pending owner invite are real clinics, not abandoned signups.
    assert.equal(signupStage({ ...base, ownerPasswordSet: false }).stage, "ready");
  });

  test("a trial 3+ days old with no doctor or no booking is worth a call", () => {
    const now = new Date("2026-11-23T10:00:00Z");
    const old = new Date(now.getTime() - 4 * 24 * HOUR).toISOString();
    const fresh = new Date(now.getTime() - 1 * 24 * HOUR).toISOString();
    assert.deepEqual(needsCall({ stage: "setup", subscriptionStatus: "trialing", createdAt: old, visitCount: 0, now }), { yes: true, reason: "No doctor added yet", days: 4 });
    assert.equal(needsCall({ stage: "ready", subscriptionStatus: "trialing", createdAt: old, visitCount: 0, now }).reason, "No bookings yet");
    assert.equal(needsCall({ stage: "ready", subscriptionStatus: "trialing", createdAt: old, visitCount: 5, now }).yes, false);
    assert.equal(needsCall({ stage: "setup", subscriptionStatus: "trialing", createdAt: fresh, visitCount: 0, now }).yes, false, "not before 3 days");
    assert.equal(needsCall({ stage: "setup", subscriptionStatus: "active", createdAt: old, visitCount: 0, now }).yes, false, "a paying clinic is not on this list");
  });

  test("reminders go 1 hour and 24 hours after signup, once each, only to verified owners who stopped", async () => {
    const created = new Date("2026-11-20T09:00:00Z");
    // A verified owner who stopped before choosing a plan.
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { createdAt: created.toISOString(), planChosenAt: null } } as never);

    assert.equal(await sendSetupReminders(new Date(created.getTime() + 30 * 60 * 1000), send as never), 0, "not before 1 hour");
    assert.equal(await sendSetupReminders(new Date(created.getTime() + 1 * HOUR + 60_000), send as never), 1);
    assert.deepEqual(sent.at(-1), { to: "owner@cityclinic.test", round: "first", gaps: ["plan"] });
    assert.equal(await sendSetupReminders(new Date(created.getTime() + 5 * HOUR), send as never), 0, "once");
    assert.equal(await sendSetupReminders(new Date(created.getTime() + 25 * HOUR), send as never), 1);
    assert.equal(sent.at(-1)!.round, "second");
    assert.equal(await sendSetupReminders(new Date(created.getTime() + 30 * HOUR), send as never), 0);
    assert.equal(await sendSetupReminders(new Date(created.getTime() + 100 * HOUR), send as never), 0, "never after 3 days");

    // An owner who never verified is not emailed: the address may be wrong.
    const other = new Date("2026-11-21T09:00:00Z");
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { createdAt: other.toISOString() } } as never);
    await collection("staff").updateOne({ _id: ownerId } as never, { $set: { passwordSet: false } } as never);
    const before = sent.length;
    await sendSetupReminders(new Date(other.getTime() + 2 * HOUR), send as never);
    assert.equal(sent.length, before);
    await collection("staff").updateOne({ _id: ownerId } as never, { $set: { passwordSet: true } } as never);
  });

  test("the admin list says how far each clinic got", async () => {
    // Unverified self-serve signup: kept apart from real clinics.
    await collection("staff").updateOne({ _id: ownerId } as never, { $set: { passwordSet: false } } as never);
    let row = (await clinicRows(clinicId))[0]!;
    assert.equal(row.signupStage, "unverified");
    await collection("staff").updateOne({ _id: ownerId } as never, { $set: { passwordSet: true } } as never);
    // A trial with doctors but no booking after 4 days is worth a call.
    await updateClinic(clinicId, { subscriptionStatus: "trialing", planChosenAt: new Date().toISOString() });
    await collection("clinics").updateOne({ _id: clinicId } as never, { $set: { createdAt: new Date(Date.now() - 4 * 24 * HOUR).toISOString() } } as never);
    await collection("appointments").deleteMany({ clinicId } as never);
    row = (await clinicRows(clinicId))[0]!;
    assert.equal(row.signupStage, "ready");
    assert.equal(row.visitCount, 0);
    assert.equal(row.needsCall, true);
    assert.equal(row.needsCallReason, "No bookings yet");
    assert.ok(row.createdAt);
  });
});
