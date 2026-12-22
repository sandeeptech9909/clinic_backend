import { planLimitsFor, planSeatsOnly, type BillingPeriodMonths, type ClinicKind, type ClinicPlan, type SeatCounts, type StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { orgPrimaryOf, syncOrgPlanFromPrimary, enforceOrgBranchCap } from "../../lib/org-branches.ts";
import { orgSeatUse } from "../../lib/seat-use.ts";
import { seatCounts, setClinicSeats, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { extraSeatPrices, extraSeatsPrice, planPrice } from "../pricing/pricing.service.ts";

const KEYS = ["doctors", "reception", "collectors", "branches"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The seat kinds a clinic or a lab can buy: a lab has no doctors, a clinic no collectors. */
export function seatKindsFor(kind: ClinicKind | null | undefined): Array<keyof SeatCounts> {
  return kind === "lab" ? ["reception", "collectors", "branches"] : ["doctors", "reception", "branches"];
}

/**
 * The extra seats a clinic pays for on a plan. Renewing the same plan keeps what it bought; moving
 * to another plan keeps everyone working: extra seats only for people in use beyond the new plan.
 */
export async function extrasForPlan(primary: ClinicRecord, plan: ClinicPlan): Promise<SeatCounts> {
  if ((primary.plan || "starter") === plan) return seatCounts(primary.extraSeats);
  const use = await orgSeatUse(primary, { withFrozen: true });
  const included = planSeatsOnly({ ...primary, plan });
  return Object.fromEntries(
    KEYS.map((key) => [key, Math.max(0, use[key] - included[key] - (primary.bonusSeats?.[key] ?? 0))]),
  ) as SeatCounts;
}

/** Stores the extra seats on the main clinic and copies them to every branch. */
export async function applyExtraSeats(primaryId: string, seats: SeatCounts) {
  await setClinicSeats(primaryId, { extraSeats: seats });
  await syncOrgPlanFromPrimary(primaryId);
  await enforceOrgBranchCap(primaryId);
}

async function ownerPrimary(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can change seats");
  const primary = await orgPrimaryOf(clinicOf(staff));
  if (!primary) throw new AppError(404, "Clinic not found");
  return primary;
}

/** Days left in the paid period, and its length, for a fair part-period price. */
function periodLeft(clinic: ClinicRecord, now = Date.now()) {
  const end = clinic.planExpiresAt ? new Date(clinic.planExpiresAt).getTime() : NaN;
  if (!Number.isFinite(end) || end <= now) return null;
  const months = (clinic.billingPeriodMonths === 12 ? 12 : 1) as BillingPeriodMonths;
  const length = months === 12 ? 365 : 30;
  return { months, daysLeft: Math.min(length, Math.ceil((end - now) / DAY_MS)), length };
}

/** Why extra seats cannot be bought online right now, in the owner's words. */
function cannotBuyReason(clinic: ClinicRecord) {
  if (clinic.subscriptionStatus === "trialing") return "During the free trial you have the plan's seats. Pay for the plan to add extra seats.";
  // Plans ClinicTurn manages by hand have no end date: ClinicTurn adds the seats.
  if (clinic.subscriptionStatus === "active" && !clinic.planExpiresAt) return "Ask ClinicTurn to add extra seats to your plan (Support).";
  return "Renew the plan first, then add extra seats.";
}

/** What the Settings "Extra seats" panel shows. */
export async function seatSummary(primary: ClinicRecord) {
  const kind: "clinic" | "lab" = primary.kind === "lab" ? "lab" : "clinic";
  const plan = primary.plan || "starter";
  const months = (primary.billingPeriodMonths === 12 ? 12 : 1) as BillingPeriodMonths;
  const use = await orgSeatUse(primary);
  const extra = seatCounts(primary.extraSeats);
  const limits = planLimitsFor(primary);
  const left = periodLeft(primary);
  const canBuy = primary.subscriptionStatus === "active" && Boolean(left);
  return {
    kind,
    plan,
    months,
    kinds: seatKindsFor(kind),
    planSeats: planSeatsOnly(primary),
    extraSeats: extra,
    bonusSeats: seatCounts(primary.bonusSeats),
    total: { doctors: limits.maxDoctors, reception: limits.maxReceptionists, collectors: limits.maxCollectors, branches: limits.maxBranches },
    inUse: { doctors: use.doctors, reception: use.reception, collectors: use.collectors, branches: use.branches },
    prices: await extraSeatPrices(kind),
    planMonthly: await planPrice(plan, 1, kind),
    extrasMonthly: await extraSeatsPrice(kind, extra, 1),
    /** What the next renewal costs: the plan plus the extra seats, for the clinic's billing period. */
    renewal: (await planPrice(plan, months, kind)) + (await extraSeatsPrice(kind, extra, months)),
    canBuy,
    whyNot: canBuy ? null : cannotBuyReason(primary),
  };
}

/**
 * The owner sets how many extra seats they want. Fewer apply at once (no refund; the next renewal
 * costs less). More are paid now for the days left in the period, then renew with the plan.
 */
export async function quoteSeatChange(primary: ClinicRecord, wanted: Partial<SeatCounts>) {
  const kind = primary.kind === "lab" ? "lab" : "clinic";
  const allowed = new Set(seatKindsFor(kind));
  const current = seatCounts(primary.extraSeats);
  const next = { ...current };
  for (const key of KEYS) {
    const value = wanted[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 0 || value > 500) throw new AppError(400, "Enter a whole number of seats");
    if (!allowed.has(key) && value > 0) throw new AppError(400, kind === "lab" ? "A lab has no doctor seats" : "Collector seats are for labs");
    // Solo stays one doctor alone: a bigger team is Starter or Pro, through Settings → Plan.
    if (primary.plan === "solo" && value > 0) throw new AppError(400, "Solo is one doctor working alone. Ask for Starter or Pro in Settings → Plan to grow the team.");
    next[key] = value;
  }
  // Fewer seats only once fewer are in use: nobody is switched off by a seat change.
  const use = await orgSeatUse(primary);
  const limits = planLimitsFor({ ...primary, extraSeats: next });
  const after = { doctors: limits.maxDoctors, reception: limits.maxReceptionists, collectors: limits.maxCollectors, branches: limits.maxBranches };
  const words = { doctors: "doctors", reception: "reception logins", collectors: "collector logins", branches: "branches" } as const;
  for (const key of KEYS) {
    if (next[key] < current[key] && use[key] > after[key]) {
      throw new AppError(400, `${use[key]} ${words[key]} are in use. Remove or switch some off first, then lower the extra seats.`);
    }
  }
  const added = Object.fromEntries(KEYS.map((key) => [key, Math.max(0, next[key] - current[key])])) as SeatCounts;
  const addsAny = KEYS.some((key) => added[key] > 0);
  let payNow = 0;
  if (addsAny) {
    const left = periodLeft(primary);
    if (primary.subscriptionStatus !== "active" || !left) {
      throw new AppError(400, cannotBuyReason(primary));
    }
    // The part of this period that is left, at the period's own price (a year is 10 months).
    payNow = Math.max(1, Math.ceil(((await extraSeatsPrice(kind, added, left.months)) * left.daysLeft) / left.length));
  }
  return { next, added, payNow };
}

export function createExtraSeatsService(payments: {
  seatsPaymentLink(clinic: ClinicRecord, seats: SeatCounts, amountInr: number, customer: { name: string; email: string }): Promise<string>;
}) {
  return {
    async summary(staff: StaffRecord) {
      return seatSummary(await ownerPrimary(staff));
    },

    async change(staff: StaffRecord, wanted: Partial<SeatCounts>) {
      const primary = await ownerPrimary(staff);
      const quote = await quoteSeatChange(primary, wanted);
      if (quote.payNow === 0) {
        await applyExtraSeats(primary.id, quote.next);
        return { applied: true as const, url: null, summary: await seatSummary((await orgPrimaryOf(primary.id)) ?? primary) };
      }
      const url = await payments.seatsPaymentLink(primary, quote.next, quote.payNow, { name: staff.name, email: staff.email });
      return { applied: false as const, url, summary: await seatSummary(primary) };
    },
  };
}
