import { planSeatsOnly, type SeatCounts } from "../domain.ts";
import { collection, mongoOptions } from "../db/database.ts";
import { listClinics, seatCounts, setClinicSeats } from "../repositories/clinic.repository.ts";
import { syncOrgPlanFromPrimary } from "./org-branches.ts";
import { orgSeatUse } from "./seat-use.ts";

const KEYS = ["doctors", "reception", "collectors", "branches"] as const;

/**
 * When the plans' seats go down (new plans, or Admin → Pricing), nobody already working is cut off:
 * an owner using more than plan + bought seats gets the difference as free seats. Returns how many
 * owners got free seats.
 */
export async function keepSeatsInUse(): Promise<number> {
  const clinics = (await listClinics()).filter((row) => !row.deletedAt);
  // One owner's branches share seats; the main clinic holds them.
  const primaries = clinics.filter((row) => row.orgPrimary || !row.orgId || row.orgId === row.id);
  let given = 0;
  for (const primary of primaries) {
    const use = await orgSeatUse(primary);
    const plan = planSeatsOnly(primary);
    const extra = seatCounts(primary.extraSeats);
    const bonus = seatCounts(primary.bonusSeats);
    const next = { ...bonus } as SeatCounts;
    let changed = false;
    for (const key of KEYS) {
      const short = use[key] - plan[key] - extra[key];
      if (short > bonus[key]) {
        next[key] = short;
        changed = true;
      }
    }
    if (!changed) continue;
    await setClinicSeats(primary.id, { bonusSeats: next });
    await syncOrgPlanFromPrimary(primary.id);
    given += 1;
  }
  return given;
}

/** Runs keepSeatsInUse once for a named change (e.g. the November 2026 plans), however many servers start. */
export async function keepSeatsInUseOnce(name: string) {
  try {
    await collection<{ _id: string; at: string }>("system_marks").insertOne({ _id: name, at: new Date().toISOString() }, mongoOptions());
  } catch {
    return 0; // Already done.
  }
  return keepSeatsInUse();
}
