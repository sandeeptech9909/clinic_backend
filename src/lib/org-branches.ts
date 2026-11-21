import { PLAN_LIMITS, planLimitsFor } from "../domain.ts";
import {
  findClinicById,
  listClinicsByOrgId,
  setClinicSeats,
  updateClinic,
  type ClinicRecord,
} from "../repositories/clinic.repository.ts";

async function resolveOrg(clinicId: string): Promise<{ primary: ClinicRecord; branches: ClinicRecord[] } | null> {
  const clinic = await findClinicById(clinicId);
  if (!clinic) return null;
  const orgId = clinic.orgId || clinic.id;
  const branches = await listClinicsByOrgId(orgId);
  if (branches.length === 0) {
    // Active clinic itself may be the only live row (e.g. mid-create).
    if (!clinic.deletedAt) return { primary: clinic, branches: [clinic] };
    return null;
  }
  const primary =
    branches.find((row) => row.orgPrimary) ?? branches.find((row) => row.id === orgId) ?? branches[0]!;
  return { primary, branches };
}

/** Copy plan / billing fields from the org primary onto every sibling branch. Always pulls FROM primary. */
export async function syncOrgPlanFromPrimary(clinicId: string) {
  const org = await resolveOrg(clinicId);
  if (!org) return;
  const billPrimary = (await findClinicById(org.primary.id)) ?? org.primary;
  for (const branch of org.branches) {
    if (branch.id === billPrimary.id) continue;
    await updateClinic(branch.id, {
      plan: billPrimary.plan,
      subscriptionStatus: billPrimary.subscriptionStatus,
      trialEndsAt: billPrimary.trialEndsAt,
      trialDays: billPrimary.trialDays,
      planExpiresAt: billPrimary.planExpiresAt,
      billingPeriodMonths: billPrimary.billingPeriodMonths,
    });
    // Seats are the owner's, across every branch: each branch reads the same limits.
    await setClinicSeats(branch.id, { extraSeats: billPrimary.extraSeats, bonusSeats: billPrimary.bonusSeats });
  }
}

/** The main (billing) clinic of an owner's branches, or the clinic itself. */
export async function orgPrimaryOf(clinicId: string): Promise<ClinicRecord | null> {
  const org = await resolveOrg(clinicId);
  return org ? ((await findClinicById(org.primary.id)) ?? org.primary) : null;
}

/**
 * Keep at most maxBranches unfrozen clinics in the org (always keep primary).
 * Older extras stay first; newest extras beyond the cap are frozen.
 */
export async function enforceOrgBranchCap(clinicId: string) {
  const org = await resolveOrg(clinicId);
  if (!org) return;
  const { primary, branches } = org;
  const max = planLimitsFor(primary).maxBranches;
  const ordered = [...branches].sort((a, b) => {
    if (a.orgPrimary && !b.orgPrimary) return -1;
    if (!a.orgPrimary && b.orgPrimary) return 1;
    return (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
  });
  const keepIds = new Set(ordered.slice(0, max).map((row) => row.id));
  keepIds.add(primary.id);
  for (const branch of ordered) {
    const shouldFreeze = !keepIds.has(branch.id);
    if (branch.orgFrozen !== shouldFreeze) {
      await updateClinic(branch.id, { orgFrozen: shouldFreeze });
    }
  }
}

/**
 * After the primary clinic is archived, promote the oldest remaining sibling so the org still has a billing clinic.
 */
export async function promoteOrgPrimaryAfterArchive(archivedClinicId: string) {
  const archived = await findClinicById(archivedClinicId);
  if (!archived) return;
  const wasPrimary = archived.orgPrimary || archived.orgId === archived.id || !archived.orgId;
  if (!wasPrimary) return;
  const orgId = archived.orgId || archived.id;
  const siblings = await listClinicsByOrgId(orgId);
  if (siblings.length === 0) return;
  const next = siblings.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""))[0]!;
  await updateClinic(next.id, { orgPrimary: true, orgId, orgFrozen: false });
  for (const sibling of siblings) {
    if (sibling.id === next.id) continue;
    await updateClinic(sibling.id, { orgId, orgPrimary: false });
  }
}

/**
 * Owner whose active clinic was archived/frozen-out: point them at a live sibling (prefer primary).
 * Returns the clinic id they should use, or null if none.
 */
export async function recoverOwnerClinicId(staffClinicId: string | null): Promise<string | null> {
  if (!staffClinicId) return null;
  const current = await findClinicById(staffClinicId);
  if (current && !current.deletedAt && current.status === "active" && !current.orgFrozen) {
    return current.id;
  }
  const orgId = current?.orgId || staffClinicId;
  const siblings = await listClinicsByOrgId(orgId);
  const live = siblings.filter((row) => row.status === "active" && !row.orgFrozen);
  if (live.length === 0) return null;
  return (live.find((row) => row.orgPrimary) ?? live[0])!.id;
}
