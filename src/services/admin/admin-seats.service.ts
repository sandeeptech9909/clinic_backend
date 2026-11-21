import { planLimitsFor, type ClinicSeatOverrides, type StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { enforceOrgBranchCap } from "../../lib/org-branches.ts";
import { findClinicById, listClinicsByOrgId, setClinicSeatOverrides } from "../../repositories/clinic.repository.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import { currentPricing, monthlyMessages } from "../pricing/pricing.service.ts";
import { requireSuperadmin } from "./admin-clinic.service.ts";

type SeatKey = "doctors" | "reception" | "collectors" | "branches" | "messages";
const SEAT_KEYS: SeatKey[] = ["doctors", "reception", "collectors", "branches", "messages"];

/**
 * Seats for one clinic or lab: what its plan gives, what was agreed with this customer instead,
 * and how many are in use, so the admin sees at a glance whether a change would leave anyone out.
 */
async function seatsFor(clinicId: string) {
  await currentPricing();
  const clinic = await findClinicById(clinicId);
  if (!clinic) throw new AppError(404, "Clinic not found");
  const plan = planLimitsFor({ plan: clinic.plan, kind: clinic.kind });
  const planSeats = {
    doctors: plan.maxDoctors,
    reception: plan.maxReceptionists,
    collectors: plan.maxCollectors,
    branches: plan.maxBranches,
    messages: await monthlyMessages(clinic.plan || "starter", clinic.kind),
  };
  const overrides = clinic.seatOverrides ?? {};
  const effective = Object.fromEntries(SEAT_KEYS.map((key) => [key, overrides[key] ?? planSeats[key]])) as Record<SeatKey, number>;
  const staff = await listClinicStaff(clinic.id);
  const inUse = {
    // A lab's collection counters are not doctor seats.
    doctors: (await listDoctors(clinic.id)).filter((row) => row.isActive && !row.labCounter).length,
    reception: staff.filter((person) => person.role === "receptionist").length,
    collectors: staff.filter((person) => person.role === "collector").length,
    // Branches count across the owner's locations; the limit is read from the main clinic.
    branches: Math.max(1, (await listClinicsByOrgId(clinic.orgId || clinic.id)).length),
  };
  return {
    kind: clinic.kind,
    plan: clinic.plan || "starter",
    planSeats,
    overrides: Object.fromEntries(SEAT_KEYS.map((key) => [key, overrides[key] ?? null])) as Record<SeatKey, number | null>,
    effective,
    inUse,
  };
}

export function createAdminSeatsService() {
  return {
    async get(staff: StaffRecord, clinicId: string) {
      requireSuperadmin(staff);
      return seatsFor(clinicId);
    },

    /** Null for a seat means "the plan's". Saving all nulls clears the deal. */
    async set(staff: StaffRecord, clinicId: string, input: Partial<Record<SeatKey, number | null>>) {
      requireSuperadmin(staff);
      const clinic = await findClinicById(clinicId);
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
      await setClinicSeatOverrides(clinic.id, next);
      // Fewer branches than the owner has: freeze the newest extras, as a plan change would.
      await enforceOrgBranchCap(clinic.id);
      return seatsFor(clinic.id);
    },
  };
}
