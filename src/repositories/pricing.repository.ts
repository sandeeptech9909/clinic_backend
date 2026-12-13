import { collection, mongoOptions } from "../db/database.ts";
import type { ClinicPlan, CreditPackId, ExtraSeatPrices } from "../domain.ts";

export type PlanPrice = {
  monthly: number;
  annual: number;
  messages: number;
  /** Seats on this plan, set in Admin → Pricing. Missing: the code defaults (PLAN_LIMITS / LAB_PLAN_LIMITS). */
  doctors?: number;
  reception?: number;
  collectors?: number;
  branches?: number;
};

/** Plan prices as an admin sends them: a screen from before Solo may leave Solo out. */
export type PlansInput = Omit<Record<ClinicPlan, PlanPrice>, "solo"> & { solo?: PlanPrice };

export type PricingRecord = {
  plans: Record<ClinicPlan, PlanPrice>;
  /** A diagnostic lab's own prices for the same three plans. Missing: the clinic prices. */
  labPlans?: Record<ClinicPlan, PlanPrice>;
  packs: Array<{ id: CreditPackId; credits: number; priceInr: number }>;
  marketingCredits: number;
  /** One seat more than the plan, per month, for clinics and labs. Missing: the code defaults. */
  extraSeats?: Record<"clinic" | "lab", ExtraSeatPrices>;
  /** Own WhatsApp number: warn the owner when the Meta balance estimate falls to these (₹). */
  metaAlerts?: { firstInr: number; lastInr: number };
  updatedAt: string | null;
  updatedBy: string | null;
};

type PricingDoc = Omit<PricingRecord, never> & { _id: "current" };

/** The one live price list. Missing means the code defaults apply. */
export async function readPricing(): Promise<PricingRecord | null> {
  const row = await collection<PricingDoc>("pricing").findOne({ _id: "current" }, mongoOptions());
  if (!row) return null;
  const { _id, ...rest } = row;
  return rest;
}

export async function savePricing(input: Omit<PricingRecord, "updatedAt">) {
  await collection<PricingDoc>("pricing").updateOne(
    { _id: "current" },
    { $set: { ...input, updatedAt: new Date().toISOString() } },
    { ...mongoOptions(), upsert: true },
  );
}

type TemplateCategoryDoc = { _id: string; category: string; updatedAt: string };

/** Meta decides each template's billing category; we keep the last one it reported. */
export async function saveTemplateCategories(categories: Record<string, string>) {
  const rows = Object.entries(categories);
  if (rows.length === 0) return;
  const now = new Date().toISOString();
  await collection<TemplateCategoryDoc>("whatsapp_template_categories").bulkWrite(
    rows.map(([name, category]) => ({
      updateOne: { filter: { _id: name }, update: { $set: { category, updatedAt: now } }, upsert: true },
    })),
    mongoOptions(),
  );
}

export async function readTemplateCategories(): Promise<Record<string, string>> {
  const rows = await collection<TemplateCategoryDoc>("whatsapp_template_categories").find({}, mongoOptions()).toArray();
  return Object.fromEntries(rows.map((row) => [row._id, row.category]));
}
