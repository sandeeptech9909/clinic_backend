import { planLimitsFor, planSeatsOnly, type ClinicSeatOverrides, type SeatCounts, type StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { enforceOrgBranchCap, orgPrimaryOf, syncOrgPlanFromPrimary } from "../../lib/org-branches.ts";
import { orgSeatUse } from "../../lib/seat-use.ts";
import { findClinicById, seatCounts, setClinicSeatOverrides, setClinicSeats } from "../../repositories/clinic.repository.ts";
import { currentPricing, extraSeatPrices, extraSeatsPrice, monthlyMessages, planPrice } from "../pricing/pricing.service.ts";
import { requireSuperadmin } from "./admin-clinic.service.ts";

type SeatKey = "doctors" | "reception" | "collectors" | "branches" | "messages";
const SEAT_KEYS: SeatKey[] = ["doctors", "reception", "collectors", "branches", "messages"];
const COUNT_KEYS = ["doctors", "reception", "collectors", "branches"] as const;

/**
 * Seats for one clinic or lab (read from the owner's main clinic, since all branches share them):
 * what the plan gives, a deal agreed instead, seats bought on top and seats given free, how many are
 * in use, and what the owner pays each month for it.
 */
async function seatsFor(clinicId: string) {
  await currentPricing();
  const clinic = (await orgPrimaryOf(clinicId)) ?? (await findClinicById(clinicId));
  if (!clinic) throw new AppError(404, "Clinic not found");
  const kind: "clinic" | "lab" = clinic.kind === "lab" ? "lab" : "clinic";
  const plan = clinic.plan || "starter";
  const included = planSeatsOnly({ plan, kind });
  const planSeats = { ...included, messages: await monthlyMessages(plan, kind) };
  const overrides = clinic.seatOverrides ?? {};
  const limits = planLimitsFor(clinic);
  const effective = {
    doctors: limits.maxDoctors,
    reception: limits.maxReceptionists,
    collectors: limits.maxCollectors,
    branches: limits.maxBranches,
    messages: overrides.messages ?? planSeats.messages,
  };
  const use = await orgSeatUse(clinic);
  const extraSeats = seatCounts(clinic.extraSeats);
  const bonusSeats = seatCounts(clinic.bonusSeats);
  const planMonthly = await planPrice(plan, 1, kind);
  const extrasMonthly = await extraSeatsPrice(kind, extraSeats, 1);
  return {
    kind,
    plan,
    planSeats,
    overrides: Object.fromEntries(SEAT_KEYS.map((key) => [key, overrides[key] ?? null])) as Record<SeatKey, number | null>,
    effective,
    inUse: { doctors: use.doctors, reception: use.reception, collectors: use.collectors, branches: use.branches },
    extraSeats,
    bonusSeats,
    prices: await extraSeatPrices(kind),
    planMonthly,
    extrasMonthly,
    /** Custom: the owner pays for seats beyond Enterprise's (or has a deal or free seats). */
    custom: COUNT_KEYS.some((key) => extraSeats[key] > 0 || bonusSeats[key] > 0) || Object.keys(overrides).length > 0,
  };
}

export function createAdminSeatsService() {
  return {
    async get(staff: StaffRecord, clinicId: string) {
      requireSuperadmin(staff);
      return seatsFor(clinicId);
    },

    /**
     * Null for a seat means "the plan's". Saving all nulls clears the deal. `extraSeats` are charged
     * with the plan; `bonusSeats` are free.
     */
    async set(
      staff: StaffRecord,
      clinicId: string,
      input: Partial<Record<SeatKey, number | null>> & { extraSeats?: Partial<SeatCounts>; bonusSeats?: Partial<SeatCounts> },
    ) {
      requireSuperadmin(staff);
      const clinic = (await orgPrimaryOf(clinicId)) ?? (await findClinicById(clinicId));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const next: ClinicSeatOverrides = {};
      for (const key of SEAT_KEYS) {
        const value = input[key];
        if (value === null || value === undefined) continue;
        if (!Number.isInteger(value) || value < 0) throw new AppError(400, `Enter a whole number for ${key}`);
        if ((key === "branches" || (key === "doctors" && clinic.kind !== "lab")) && value < 1) {
          throw new AppError(400, key === "branches" ? "A clinic needs at least 1 branch" : "A clinic needs at least 1 doctor seat");
        }
        next[key] = value;
      }
      // Only extra or free seats sent: the agreed numbers stay as they are.
      if (SEAT_KEYS.some((key) => input[key] !== undefined)) await setClinicSeatOverrides(clinic.id, next);
      for (const group of [input.extraSeats, input.bonusSeats]) {
        for (const value of Object.values(group ?? {})) {
          if (!Number.isInteger(value) || value < 0 || value > 500) throw new AppError(400, "Enter a whole number of seats");
        }
      }
      if (input.extraSeats || input.bonusSeats) {
        await setClinicSeats(clinic.id, {
          ...(input.extraSeats ? { extraSeats: { ...seatCounts(clinic.extraSeats), ...input.extraSeats } } : {}),
          ...(input.bonusSeats ? { bonusSeats: { ...seatCounts(clinic.bonusSeats), ...input.bonusSeats } } : {}),
        });
      }
      // Every branch reads the same seats.
      await syncOrgPlanFromPrimary(clinic.id);
      // Fewer branches than the owner has: freeze the newest extras, as a plan change would.
      await enforceOrgBranchCap(clinic.id);
      return seatsFor(clinic.id);
    },
  };
}
