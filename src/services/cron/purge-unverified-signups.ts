import { hardDeleteClinic } from "../../repositories/clinic-lifecycle.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { UNVERIFIED_SIGNUP_TTL_MS } from "../clinic/auth.service.ts";

/**
 * Self-serve signups that never finished (no password) lock email + phone.
 * After the cancel/TTL window, delete them so the number and email can be reused.
 * Admin-created invites are left alone (no planChosenAt field → needsPlanChoice false).
 */
export async function purgeAbandonedUnverifiedSignups(now = new Date()) {
  const cutoff = new Date(now.getTime() - UNVERIFIED_SIGNUP_TTL_MS).toISOString();
  let purged = 0;
  for (const row of await listDirectory()) {
    if (row.role !== "owner" || row.passwordSet || row.deletedAt || !row.clinicId) continue;
    const clinic = await findClinicById(row.clinicId);
    if (!clinic || clinic.deletedAt) continue;
    // Self-serve only: register always writes planChosenAt: null.
    if (!clinic.needsPlanChoice) continue;
    if (!clinic.createdAt || clinic.createdAt >= cutoff) continue;
    try {
      await hardDeleteClinic(clinic.id);
      purged += 1;
    } catch (err) {
      console.error(`purge unverified signup failed for clinic ${clinic.id}`, err);
    }
  }
  return { purged };
}
