import {
  CREDIT_PACKS,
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
  type BillingPeriodMonths,
  type ClinicPlan,
  type CreditPackId,
  type StaffRecord,
} from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import {
  readPricing,
  readTemplateCategories,
  savePricing,
  type PricingRecord,
} from "../../repositories/pricing.repository.ts";
import { requireSuperadmin } from "../admin/admin-clinic.service.ts";
import { catalogByName } from "../../whatsapp/template-catalog.ts";

const PLANS: ClinicPlan[] = ["starter", "pro", "enterprise"];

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
  updatedAt: null,
  updatedBy: null,
};
// Labs start on the clinic prices until Admin → Pricing sets their own.
DEFAULT_PRICING.labPlans = Object.fromEntries(
  PLANS.map((plan) => [plan, { ...DEFAULT_PRICING.plans[plan], ...defaultPlanSeats("lab", plan) }]),
) as PricingRecord["plans"];

const SEAT_KEYS = ["doctors", "reception", "collectors", "branches"] as const;
const seatsOf = (row: Partial<PricingRecord["plans"][ClinicPlan]> | undefined) =>
  Object.fromEntries(SEAT_KEYS.filter((key) => typeof row?.[key] === "number").map((key) => [key, row![key]]));

/** The plans a clinic or a lab pays for. */
export function plansFor(pricing: PricingRecord, kind: "clinic" | "lab" | null | undefined): PricingRecord["plans"] {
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
        // A lab price not set yet follows the clinic price for that plan.
        // Lab seats never follow the clinic's: a lab has its own defaults.
        labPlans: Object.fromEntries(
          PLANS.map((plan) => [
            plan,
            {
              ...DEFAULT_PRICING.plans[plan],
              ...stored.plans?.[plan],
              ...stored.labPlans?.[plan],
              ...defaultPlanSeats("lab", plan),
              ...seatsOf(stored.labPlans?.[plan]),
            },
          ]),
        ) as PricingRecord["plans"],
        packs: DEFAULT_PRICING.packs.map((pack) => ({ ...pack, ...stored.packs?.find((row) => row.id === pack.id), id: pack.id })),
        marketingCredits: stored.marketingCredits ?? DEFAULT_PRICING.marketingCredits,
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

export async function planPrice(plan: ClinicPlan, months: BillingPeriodMonths, kind: "clinic" | "lab" = "clinic") {
  const plans = plansFor(await currentPricing(), kind);
  return months === 12 ? plans[plan].annual : plans[plan].monthly;
}

export async function monthlyMessages(plan: ClinicPlan, kind: "clinic" | "lab" = "clinic") {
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

    async update(
      staff: StaffRecord,
      input: { plans: PricingRecord["plans"]; labPlans?: PricingRecord["plans"]; packs: PricingRecord["packs"]; marketingCredits: number },
    ) {
      requireSuperadmin(staff);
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
      return this.forAdmin(staff);
    },
  };
}
