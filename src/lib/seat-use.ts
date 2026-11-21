import { EXTRA_SEAT_PRICES, planLimitsFor, type PlanLimits, type SeatCounts } from "../domain.ts";
import { AppError } from "./errors.ts";
import { findClinicById, listClinicsByOrgId, type ClinicRecord } from "../repositories/clinic.repository.ts";
import { listDoctors } from "../repositories/doctor.repository.ts";
import { listClinicStaff } from "../repositories/staff.repository.ts";

/**
 * Seats in use across all of an owner's branches: a plan's doctors, reception and collectors are
 * shared by every branch. Only active doctors hold a seat; a lab's collection counters never do.
 */
export async function orgSeatUse(clinic: { id: string; orgId?: string | null }): Promise<SeatCounts & { byClinic: Map<string, SeatCounts> }> {
  const branches = await listClinicsByOrgId(clinic.orgId || clinic.id);
  const ids = branches.length > 0 ? branches.map((row) => row.id) : [clinic.id];
  const byClinic = new Map<string, SeatCounts>();
  for (const id of ids) {
    const doctors = (await listDoctors(id)).filter((row) => row.isActive && !row.labCounter).length;
    const staff = await listClinicStaff(id);
    byClinic.set(id, {
      doctors,
      reception: staff.filter((person) => person.role === "receptionist").length,
      collectors: staff.filter((person) => person.role === "collector").length,
      branches: 1,
    });
  }
  const total = (key: keyof SeatCounts) => [...byClinic.values()].reduce((sum, row) => sum + row[key], 0);
  return { doctors: total("doctors"), reception: total("reception"), collectors: total("collectors"), branches: Math.max(1, ids.length), byClinic };
}

const SEAT_WORDS = {
  doctors: { one: "doctor", many: "doctors", price: "doctor" },
  reception: { one: "reception login", many: "reception logins", price: "reception" },
  collectors: { one: "collector login", many: "collector logins", price: "collector" },
  branches: { one: "branch", many: "branches", price: "branch" },
} as const;

const LIMIT_KEY = { doctors: "maxDoctors", reception: "maxReceptionists", collectors: "maxCollectors", branches: "maxBranches" } as const;

/** "Your Pro plan includes 4 doctors across all branches, and 4 are in use. Add one for ₹599/month …" */
export function seatFullMessage(clinic: Pick<ClinicRecord, "kind">, limits: PlanLimits, key: keyof SeatCounts, inUse: number) {
  const words = SEAT_WORDS[key];
  const max = limits[LIMIT_KEY[key]];
  const price = EXTRA_SEAT_PRICES[clinic.kind === "lab" ? "lab" : "clinic"][words.price];
  return (
    `Your ${limits.label} plan includes ${max} ${max === 1 ? words.one : words.many} across all branches, and ${inUse} ${inUse === 1 ? "is" : "are"} in use. ` +
    `Add one more for ₹${price.toLocaleString("en-IN")}/month in Settings → Plan → Extra seats, or move to a bigger plan.`
  );
}

/**
 * Throws when one more seat of this kind would go past the owner's limit (plan + extra + free seats).
 * `adding` is how many more are about to be used (1 for a new doctor or login).
 */
export async function assertSeatFree(clinicId: string, key: Exclude<keyof SeatCounts, "branches">, adding = 1) {
  const clinic = await findClinicById(clinicId);
  if (!clinic) throw new AppError(404, "Clinic not found");
  const limits = planLimitsFor(clinic);
  const use = await orgSeatUse(clinic);
  if (use[key] + adding > limits[LIMIT_KEY[key]]) throw new AppError(400, seatFullMessage(clinic, limits, key, use[key]));
  return { clinic, limits, use };
}
