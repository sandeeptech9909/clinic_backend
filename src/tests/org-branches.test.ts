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

  test("an owner who sees patients is the right doctor in each branch", async () => {
    const { branches } = await org.listBranches(owner);
    const primary = branches.find((row) => row.orgPrimary)!;
    const side = branches.find((row) => !row.orgPrimary)!;
    const doctors = createDoctorService({} as never);
    const addSelf = async (branchId: string) => {
      const session = (await org.switchBranch(owner, branchId)) as { doctorId: string | null };
      owner = { ...owner, clinicId: branchId, doctorId: session.doctorId };
      if (session.doctorId) return session.doctorId;
      return (await doctors.create(owner, { name: "Dr. Owner", self: true, specialty: null, avgConsultMinutes: 10 })).id;
    };
    const here = await addSelf(side.id);
    const main = await addSelf(primary.id);
    assert.notEqual(here, main);
    const week = (startTime: string, endTime: string) => [{ weekday: 2, startTime, endTime, maxTokens: 20 }];
    // Now in the main clinic. No hours in the branch yet, so nothing runs into it.
    assert.equal((await doctors.saveSchedule(owner, main, week("10:00", "18:00"))).otherBranch, null);
    owner = await auth.requireStaff(`Bearer ${(await auth.login("owner@cityclinic.test", "owner12345")).token}`);
    await org.switchBranch(owner, side.id);
    owner = { ...owner, clinicId: side.id, doctorId: here };
    assert.match(String((await doctors.saveSchedule(owner, here, week("17:00", "20:00"))).otherBranch), /^Tuesday: .* from 10:00 AM to 6:00 PM/);
    assert.equal((await doctors.saveSchedule(owner, here, week("18:00", "20:00"))).otherBranch, null, "back to back is fine");
    const inSide = (await org.switchBranch(owner, side.id)) as { doctorId: string | null };
    assert.equal(inSide.doctorId, here);
    const inMain = (await org.switchBranch({ ...owner, clinicId: side.id }, primary.id)) as { doctorId: string | null };
    assert.equal(inMain.doctorId, main);
    owner = { ...owner, clinicId: primary.id, doctorId: main };
    // The seat tests below count the doctors that were there before.
    await collection("doctors").deleteMany({ _id: { $in: [here, main] } } as never);
    await collection("schedules").deleteMany({ doctorId: { $in: [here, main] } } as never);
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

  test("a branch with booked patients cannot be archived until they are dealt with", async () => {
    owner = { ...owner, clinicId };
    const side = (await org.listBranches(owner)).branches.find((row) => !row.orgPrimary)!;
    const booked = { _id: "side-visit", clinicId: side.id, doctorId: "branch-Dr. West A", visitDate: "2099-01-05", status: "booked", deletedAt: null };
    await collection("appointments").insertOne(booked as never);
    await assert.rejects(org.retireBranch(owner, side.id), /1 patient is still booked or waiting at City Clinic West/);
    assert.ok(!(await findClinicById(side.id))?.deletedAt);
    await collection("appointments").updateOne({ _id: "side-visit" } as never, { $set: { status: "cancelled" } });
    await org.retireBranch(owner, side.id);
    assert.equal((await org.listBranches(owner)).branches.length, 1);
    assert.equal((await findStaffByEmail("owner@cityclinic.test"))?.clinicId, clinicId, "the owner's login stays with the main clinic");
  });
});
