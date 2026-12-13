import {
  CREDIT_PACKS,
  EXTRA_SEAT_PRICES,
  LAB_PLAN_ANNUAL_PRICES,
  LAB_PLAN_LIMITS,
  LAB_PLAN_PRICES,
  META_BALANCE_ALERTS,
  MANUAL_CREDIT_MAX,
  MANUAL_CREDIT_MIN,
  MANUAL_CREDIT_MIN_INR,
  MANUAL_CREDIT_STEP,
  MARKETING_CREDIT_COST,
  PLAN_ANNUAL_PRICES,
  PLAN_LIMITS,
  PLAN_PRICES,
  defaultPlanSeats,
  setSavedPlanSeats,
  DENTAL_LAB_LIMITS,
  DENTAL_LAB_PRICES,
  type BillingPeriodMonths,
  type ClinicKind,
  type ClinicPlan,
  type CreditPackId,
  type ExtraSeatPrices,
  type SeatCounts,
  type StaffRecord,
} from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import {
  readPricing,
  readTemplateCategories,
  savePricing,
  type PlansInput,
  type PricingRecord,
} from "../../repositories/pricing.repository.ts";
import { requireSuperadmin } from "../admin/admin-clinic.service.ts";
import { catalogByName } from "../../whatsapp/template-catalog.ts";

const PLANS: ClinicPlan[] = ["solo", "starter", "pro", "enterprise"];

/** What Meta charges per delivered message in India, with 18% GST. Used only to show margins. */
export const META_COST_INR = { utility: 0.136, marketing: 1.02 } as const;

export const DEFAULT_PRICING: PricingRecord = {
  plans: Object.fromEntries(
    PLANS.map((plan) => [
      plan,
      { monthly: PLAN_PRICES[plan].INR, annual: PLAN_ANNUAL_PRICES[plan].INR, messages: PLAN_LIMITS[plan].monthlyMessageCredits, ...defaultPlanSeats("clinic", plan) },
    ]),
  ) as PricingRecord["plans"],
  packs: CREDIT_PACKS.map((pack) => ({ ...pack })),
  marketingCredits: MARKETING_CREDIT_COST,
  extraSeats: { clinic: { ...EXTRA_SEAT_PRICES.clinic }, lab: { ...EXTRA_SEAT_PRICES.lab } },
  metaAlerts: { ...META_BALANCE_ALERTS },
  updatedAt: null,
  updatedBy: null,
};
// A lab has its own prices, seats and messages.
DEFAULT_PRICING.labPlans = Object.fromEntries(
  PLANS.map((plan) => [
    plan,
    {
      monthly: LAB_PLAN_PRICES[plan].INR,
      annual: LAB_PLAN_ANNUAL_PRICES[plan].INR,
      messages: LAB_PLAN_LIMITS[plan].monthlyMessageCredits,
      ...defaultPlanSeats("lab", plan),
    },
  ]),
) as PricingRecord["plans"];

const SEAT_KEYS = ["doctors", "reception", "collectors", "branches"] as const;
const seatsOf = (row: Partial<PricingRecord["plans"][ClinicPlan]> | undefined) =>
  Object.fromEntries(SEAT_KEYS.filter((key) => typeof row?.[key] === "number").map((key) => [key, row![key]]));

/** The plans a clinic or a lab pays for. */
export function plansFor(pricing: PricingRecord, kind: ClinicKind | null | undefined): PricingRecord["plans"] {
  // A dental lab has one plan; every key shows it, so no screen can offer it another price.
  if (kind === "dental_lab") {
    const one = {
      monthly: DENTAL_LAB_PRICES.monthly,
      annual: DENTAL_LAB_PRICES.annual,
      messages: DENTAL_LAB_LIMITS.monthlyMessageCredits,
      doctors: 0,
      reception: DENTAL_LAB_LIMITS.maxReceptionists,
      collectors: 0,
      branches: 1,
    };
    return { solo: { ...one }, starter: { ...one }, pro: { ...one }, enterprise: { ...one } } as PricingRecord["plans"];
  }
  return kind === "lab" && pricing.labPlans ? pricing.labPlans : pricing.plans;
}

/** Prices change rarely; a short cache keeps every booking from reading them. */
const TTL_MS = 30_000;
let cached: { at: number; value: PricingRecord } | null = null;
let categories: { at: number; value: Record<string, string> } | null = null;

export async function currentPricing(): Promise<PricingRecord> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  const stored = await readPricing();
  // A stored list fills any gap from the defaults, so a new pack or plan field never comes back empty.
  const value: PricingRecord = stored
    ? {
        plans: Object.fromEntries(PLANS.map((plan) => [plan, { ...DEFAULT_PRICING.plans[plan], ...stored.plans?.[plan] }])) as PricingRecord["plans"],
        // A lab never follows the clinic's prices or seats: it has its own defaults.
        labPlans: Object.fromEntries(
          PLANS.map((plan) => [plan, { ...DEFAULT_PRICING.labPlans![plan], ...stored.labPlans?.[plan] }]),
        ) as PricingRecord["plans"],
        packs: DEFAULT_PRICING.packs.map((pack) => ({ ...pack, ...stored.packs?.find((row) => row.id === pack.id), id: pack.id })),
        marketingCredits: stored.marketingCredits ?? DEFAULT_PRICING.marketingCredits,
        extraSeats: {
          clinic: { ...DEFAULT_PRICING.extraSeats!.clinic, ...stored.extraSeats?.clinic },
          lab: { ...DEFAULT_PRICING.extraSeats!.lab, ...stored.extraSeats?.lab },
        },
        metaAlerts: { ...DEFAULT_PRICING.metaAlerts!, ...stored.metaAlerts },
        updatedAt: stored.updatedAt,
        updatedBy: stored.updatedBy,
      }
    : DEFAULT_PRICING;
  cached = { at: Date.now(), value };
  // Every seat check reads these synchronously (planLimitsFor), so hand them over with the prices.
  setSavedPlanSeats({
    clinic: Object.fromEntries(PLANS.map((plan) => [plan, seatsOf(value.plans[plan])])),
    lab: Object.fromEntries(PLANS.map((plan) => [plan, seatsOf(value.labPlans?.[plan])])),
  });
  return value;
}

export function clearPricingCache() {
  cached = null;
  categories = null;
}

export async function planPrice(plan: ClinicPlan, months: BillingPeriodMonths, kind: ClinicKind = "clinic") {
  // A dental lab has one plan, whatever plan key it is stored under.
  if (kind === "dental_lab") return months === 12 ? DENTAL_LAB_PRICES.annual : DENTAL_LAB_PRICES.monthly;
  const plans = plansFor(await currentPricing(), kind);
  return months === 12 ? plans[plan].annual : plans[plan].monthly;
}

/** Monthly price of one extra seat of each kind, for a clinic or a lab. */
export async function extraSeatPrices(kind: ClinicKind | null | undefined): Promise<ExtraSeatPrices> {
  return (await currentPricing()).extraSeats![kind === "lab" ? "lab" : "clinic"];
}

const PRICE_KEY = { doctors: "doctor", reception: "reception", collectors: "collector", branches: "branch" } as const;

/** What these extra seats cost for a period: a month, or a year at 10 months. */
export async function extraSeatsPrice(kind: ClinicKind | null | undefined, seats: Partial<SeatCounts> | null | undefined, months: BillingPeriodMonths) {
  const prices = await extraSeatPrices(kind);
  const monthly = (Object.keys(PRICE_KEY) as Array<keyof SeatCounts>).reduce(
    (sum, key) => sum + Math.max(0, seats?.[key] ?? 0) * prices[PRICE_KEY[key]],
    0,
  );
  return months === 12 ? monthly * 10 : monthly;
}

/** The plan plus the extra seats this clinic pays for, for one period. */
export async function planPriceWithSeats(
  plan: ClinicPlan,
  months: BillingPeriodMonths,
  kind: ClinicKind | null | undefined,
  extraSeats: Partial<SeatCounts> | null | undefined,
) {
  return (await planPrice(plan, months, kind ?? "clinic")) + (await extraSeatsPrice(kind, extraSeats, months));
}

export async function metaAlertLevels() {
  return (await currentPricing()).metaAlerts!;
}

export async function monthlyMessages(plan: ClinicPlan, kind: ClinicKind = "clinic") {
  return plansFor(await currentPricing(), kind)[plan].messages;
}

export async function creditPack(id: CreditPackId) {
  const pack = (await currentPricing()).packs.find((row) => row.id === id);
  if (!pack) throw new AppError(400, "Choose a credit pack");
  return pack;
}

/** ₹ per credit for custom top-ups: at least MANUAL_CREDIT_MIN_INR, else the dearest pack rate. */
export async function manualCreditRateInr() {
  const packs = (await currentPricing()).packs;
  const packRate = Math.max(...packs.map((pack) => pack.priceInr / Math.max(1, pack.credits)), 0);
  return Math.max(MANUAL_CREDIT_MIN_INR, packRate);
}

/** Quote a clinic-chosen credit count for Razorpay (rounded up to step). */
export async function quoteManualCredits(credits: number) {
  if (!Number.isFinite(credits) || !Number.isInteger(credits)) {
    throw new AppError(400, "Enter a whole number of credits");
  }
  if (credits < MANUAL_CREDIT_MIN || credits > MANUAL_CREDIT_MAX) {
    throw new AppError(400, `Choose between ${MANUAL_CREDIT_MIN.toLocaleString("en-IN")} and ${MANUAL_CREDIT_MAX.toLocaleString("en-IN")} credits`);
  }
  if (credits % MANUAL_CREDIT_STEP !== 0) {
    throw new AppError(400, `Credits must be in steps of ${MANUAL_CREDIT_STEP}`);
  }
  const rate = await manualCreditRateInr();
  const priceInr = Math.max(1, Math.ceil(credits * rate));
  if (priceInr / credits < META_COST_INR.utility) {
    throw new AppError(400, "That credit price is below Meta’s cost — ask ClinicTurn to update pricing");
  }
  return { credits, priceInr, rateInr: rate };
}

/** Credits one message costs: Meta's Marketing category costs far more than Utility. */
export async function templateCreditCost(template: string) {
  if (!categories || Date.now() - categories.at > TTL_MS) {
    categories = { at: Date.now(), value: await readTemplateCategories() };
  }
  const catalog = catalogByName(template);
  const category = (
    categories.value[template] ??
    (catalog?.next && template === catalog.next.metaName ? catalog.next.category : undefined) ??
    catalog?.category ??
    "UTILITY"
  ).toUpperCase();
  return category === "MARKETING" ? (await currentPricing()).marketingCredits : 1;
}

/** The public price list: what the landing page and the clinic app show. */
export async function publicPricing() {
  const pricing = await currentPricing();
  const shown = (plans: PricingRecord["plans"]) =>
    Object.fromEntries(
      PLANS.map((plan) => {
        const row = plans[plan];
        return [
          plan,
          {
            ...row,
            annualMonthly: Math.round(row.annual / 12),
            save: Math.max(0, row.monthly * 12 - row.annual),
          },
        ];
      }),
    ) as Record<ClinicPlan, PricingRecord["plans"][ClinicPlan] & { annualMonthly: number; save: number }>;
  return {
    plans: shown(pricing.plans),
    labPlans: shown(plansFor(pricing, "lab")),
    packs: pricing.packs,
    marketingCredits: pricing.marketingCredits,
    extraSeats: pricing.extraSeats!,
    metaAlerts: pricing.metaAlerts!,
    updatedAt: pricing.updatedAt,
  };
}

export function createPricingService() {
  return {
    publicPricing,

    async forAdmin(staff: StaffRecord) {
      requireSuperadmin(staff);
      return { ...(await publicPricing()), metaCost: META_COST_INR, updatedBy: (await currentPricing()).updatedBy };
    },

    /**
     * Saves the code's default plan prices, seats, messages and extra-seat prices over the stored list
     * (after a price change ships). Credit packs and the marketing rate are not plan prices: they stay.
     */
    async resetToDefaults(staff: StaffRecord) {
      requireSuperadmin(staff);
      const current = await currentPricing();
      const { updatedAt: _a, updatedBy: _b, ...defaults } = structuredClone(DEFAULT_PRICING);
      await savePricing({ ...defaults, packs: current.packs, marketingCredits: current.marketingCredits, updatedBy: staff.email });
      clearPricingCache();
      await currentPricing();
      // Fewer seats on a plan never cut off people already working: they keep them free.
      const { keepSeatsInUse } = await import("../../lib/seat-migration.ts");
      await keepSeatsInUse();
      return this.forAdmin(staff);
    },

    async update(
      staff: StaffRecord,
      sent: {
        plans: PlansInput;
        labPlans?: PlansInput;
        packs: PricingRecord["packs"];
        marketingCredits: number;
        extraSeats?: PricingRecord["extraSeats"];
        metaAlerts?: PricingRecord["metaAlerts"];
      },
    ) {
      requireSuperadmin(staff);
      const current = await currentPricing();
      // An admin screen from before Solo sends no Solo row: it keeps the stored one.
      let input = {
        ...sent,
        plans: { ...sent.plans, solo: sent.plans.solo ?? current.plans.solo } as PricingRecord["plans"],
        labPlans: sent.labPlans
          ? ({ ...sent.labPlans, solo: sent.labPlans.solo ?? current.labPlans?.solo ?? current.plans.solo } as PricingRecord["plans"])
          : undefined,
      };
      for (const [who, prices] of Object.entries(input.extraSeats ?? {})) {
        for (const [seat, price] of Object.entries(prices)) {
          if (!Number.isInteger(price) || price < 0) throw new AppError(400, `Enter a whole rupee price for an extra ${who} ${seat}`);
        }
      }
      if (input.metaAlerts && !(input.metaAlerts.firstInr > input.metaAlerts.lastInr && input.metaAlerts.lastInr >= 0)) {
        throw new AppError(400, "The first Meta balance warning must be above the last one");
      }
      input = { ...input, extraSeats: input.extraSeats ?? current.extraSeats, metaAlerts: input.metaAlerts ?? current.metaAlerts };
      for (const [who, list] of [["clinic", input.plans], ["lab", input.labPlans]] as const) {
        if (!list) continue;
        for (const plan of PLANS) {
          const row = list[plan];
          if (!row) throw new AppError(400, `Missing ${who} ${plan} prices`);
          if (row.annual > row.monthly * 12) throw new AppError(400, `The yearly ${who} ${plan} price is more than 12 months`);
          if (row.doctors !== undefined && who === "clinic" && row.doctors < 1) throw new AppError(400, `Clinic ${plan} needs at least 1 doctor`);
          if (row.branches !== undefined && row.branches < 1) throw new AppError(400, `${who === "lab" ? "Lab" : "Clinic"} ${plan} needs at least 1 branch`);
        }
        if (list.starter.monthly > list.pro.monthly || list.pro.monthly > list.enterprise.monthly) {
          throw new AppError(400, `${who === "lab" ? "Lab plans" : "Plans"} must cost more as they grow: Starter ≤ Pro ≤ Enterprise`);
        }
        if (who === "clinic" && list.solo && list.solo.monthly > list.starter.monthly) {
          throw new AppError(400, "Solo must not cost more than Starter");
        }
      }
      if (!input.labPlans) input = { ...input, labPlans: (await currentPricing()).labPlans };
      for (const pack of input.packs) {
        if (!CREDIT_PACKS.some((row) => row.id === pack.id)) throw new AppError(400, "Unknown credit pack");
        // Never sell a credit for less than the Meta Utility message it pays for.
        if (pack.priceInr / pack.credits < META_COST_INR.utility) {
          throw new AppError(400, `${pack.credits} credits for ₹${pack.priceInr} is below Meta's cost per message`);
        }
      }
      await savePricing({ ...input, updatedBy: staff.email });
      clearPricingCache();
      await currentPricing();
      const { keepSeatsInUse } = await import("../../lib/seat-migration.ts");
      await keepSeatsInUse();
      return this.forAdmin(staff);
    },
  };
}
