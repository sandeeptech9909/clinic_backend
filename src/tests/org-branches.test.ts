import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { PLAN_LIMITS, type StaffRecord } from "../domain.ts";
import { enforceOrgBranchCap, syncOrgPlanFromPrimary } from "../lib/org-branches.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { findStaffByEmail } from "../repositories/staff.repository.ts";
import { applyPlanCompliance } from "../lib/plan-compliance.ts";
import { insertDoctor, listDoctors } from "../repositories/doctor.repository.ts";
import { createDoctorService } from "../services/clinic/doctor.service.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { createOrgService } from "../services/clinic/org.service.ts";

describe("Multi-branch same owner", () => {
  const auth = createAuthService("test-secret-test-secret-test-secret");
  const org = createOrgService({ sessionFor: (staff) => auth.settings(staff) });
  let owner: StaffRecord;
  let clinicId = "";
  let deskToken = "";
  let counter = 0;
  const phone = () => `+9198${String(40000000 + ++counter)}`;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    const clinic = await findClinicBySlug("city-clinic");
    assert.ok(clinic);
    clinicId = clinic.id;
    await updateClinic(clinicId, {
      orgId: clinicId,
      orgPrimary: true,
      orgFrozen: false,
      plan: "pro",
      subscriptionStatus: "active",
      planExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
    deskToken = (await auth.login("desk@cityclinic.test", "desk12345")).token;
  });
  after(async () => closeDatabase());

  test("plan caps: starter 1, pro 2, enterprise 3", () => {
    assert.equal(PLAN_LIMITS.starter.maxBranches, 1);
    assert.equal(PLAN_LIMITS.pro.maxBranches, 2);
    assert.equal(PLAN_LIMITS.enterprise.maxBranches, 3);
  });

  test("Pro owner can add a second branch, not a third", async () => {
    const first = await org.createBranch(owner, {
      name: "City Clinic West",
      phone: phone(),
      address: "SG Highway",
    });
    assert.equal(first.branch.orgPrimary, false);
    owner = { ...owner, clinicId: first.branch.id };

    const listed = await org.listBranches(owner);
    assert.equal(listed.branches.length, 2);
    assert.equal(listed.canAdd, false);

    await assert.rejects(
      org.createBranch(owner, { name: "City Clinic East", phone: phone() }),
      (err: { statusCode?: number }) => err.statusCode === 409,
    );
  });

  test("reception cannot list or create branches", async () => {
    const desk = await auth.requireStaff(`Bearer ${deskToken}`);
    await assert.rejects(org.listBranches(desk), (err: { statusCode?: number }) => err.statusCode === 403);
    await assert.rejects(
      org.createBranch(desk, { name: "Nope", phone: phone() }),
      (err: { statusCode?: number }) => err.statusCode === 403,
    );
  });

  test("owner can switch back to primary; session clinic id changes", async () => {
    const listed = await org.listBranches(owner);
    const primary = listed.branches.find((row) => row.orgPrimary);
    assert.ok(primary);
    const session = (await org.switchBranch(owner, primary.id)) as { clinic: { id: string } };
    assert.equal(session.clinic.id, primary.id);
    owner = { ...owner, clinicId: primary.id };
    const staff = await findStaffByEmail("owner@cityclinic.test");
    assert.equal(staff?.clinicId, primary.id);
  });

  test("primary plan sync copies to sibling; downgrade freezes extra", async () => {
    const listed = await org.listBranches(owner);
    assert.ok(listed.branches.length >= 2);
    const primary = listed.branches.find((row) => row.orgPrimary)!;
    const sibling = listed.branches.find((row) => !row.orgPrimary)!;

    await updateClinic(primary.id, {
      plan: "enterprise",
      subscriptionStatus: "active",
      planExpiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString(),
    });
    await syncOrgPlanFromPrimary(primary.id);
    const synced = await findClinicById(sibling.id);
    assert.equal(synced?.plan, "enterprise");

    await updateClinic(primary.id, { plan: "starter", subscriptionStatus: "active", planExpiresAt: null });
    await syncOrgPlanFromPrimary(primary.id);
    await enforceOrgBranchCap(primary.id);
    const frozen = await findClinicById(sibling.id);
    assert.equal(frozen?.orgFrozen, true);
    assert.equal((await findClinicById(primary.id))?.orgFrozen, false);

    // Restore Pro so later tests / local seed stay usable if reused.
    await updateClinic(primary.id, {
      plan: "pro",
      subscriptionStatus: "active",
      planExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    await syncOrgPlanFromPrimary(primary.id);
    await enforceOrgBranchCap(primary.id);
  });

  test("a downgrade closes the extra branch, keeps the main clinic's doctors, and never locks the owner out", async () => {
    const branches = (await org.listBranches({ ...owner, clinicId })).branches;
    const branchId = branches.find((row) => !row.orgPrimary)!.id;
    for (const name of ["Dr. West A", "Dr. West B"]) {
      await insertDoctor({ id: `branch-${name}`, clinicId: branchId, name, specialty: null, avgConsultMinutes: 10 });
    }
    const active = async (id: string) => (await listDoctors(id)).filter((row) => row.isActive).length;
    assert.deepEqual([await active(clinicId), await active(branchId)], [2, 2]);
    await updateClinic(clinicId, { plan: "starter", subscriptionStatus: "active", planExpiresAt: null });
    await applyPlanCompliance(clinicId);
    assert.equal((await findClinicById(branchId))?.orgFrozen, true);
    assert.equal(await active(clinicId), 2, "Starter's 2 seats are the main clinic's: a closed branch holds none");
    const boss = { ...owner, clinicId };
    const session = (await auth.settings(boss)).clinic!;
    assert.deepEqual([session.activeDoctorCount, session.isDowngradedExceeded], [2, false]);

    const setOverrides = (id: string, seatOverrides: { doctors: number } | null) => collection("clinics").updateOne({ _id: id } as never, { $set: { seatOverrides } });
    // Two open branches sharing one seat: each can settle its own choice, so the popup always closes.
    await updateClinic(clinicId, { plan: "pro" });
    await syncOrgPlanFromPrimary(clinicId);
    await enforceOrgBranchCap(clinicId);
    for (const id of [clinicId, branchId]) await setOverrides(id, { doctors: 1 });
    const doctors = createDoctorService({} as never);
    for (const id of [clinicId, branchId]) {
      const here = { ...owner, clinicId: id };
      const before = (await auth.settings(here)).clinic!;
      assert.deepEqual([before.isDowngradedExceeded, before.doctorSeatsHere], [true, 1]);
      await doctors.enforcePlanSeats(here, [(await listDoctors(id))[0]!.id]);
      assert.equal((await auth.settings(here)).clinic?.isDowngradedExceeded, false, "the popup closes");
    }
    for (const id of [clinicId, branchId]) await setOverrides(id, null);
  });

  test("Starter cannot create a branch", async () => {
    await updateClinic(clinicId, { plan: "starter", subscriptionStatus: "active", planExpiresAt: null });
    await syncOrgPlanFromPrimary(clinicId);
    await enforceOrgBranchCap(clinicId);
    // Owner may be on primary after earlier switch.
    owner = { ...owner, clinicId: clinicId };
    await assert.rejects(
      org.createBranch(owner, { name: "Blocked", phone: phone() }),
      (err: { statusCode?: number }) => err.statusCode === 403 || err.statusCode === 409,
    );
  });
});
