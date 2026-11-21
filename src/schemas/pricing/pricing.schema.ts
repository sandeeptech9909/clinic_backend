import { z } from "zod/v4";

const planRow = z.object({
  monthly: z.number().int().min(1).max(10_00_000),
  annual: z.number().int().min(1).max(1_00_00_000),
  messages: z.number().int().min(0).max(10_00_000),
  // Seats on the plan (Admin → Pricing). Left out: unchanged.
  doctors: z.number().int().min(0).max(500).optional(),
  reception: z.number().int().min(0).max(500).optional(),
  collectors: z.number().int().min(0).max(500).optional(),
  branches: z.number().int().min(1).max(100).optional(),
});

const packRow = z.object({
  id: z.enum(["credits_1k", "credits_5k", "credits_20k"]),
  credits: z.number().int().min(100).max(10_00_000),
  priceInr: z.number().int().min(1).max(10_00_000),
});

export const pricingUpdateSchema = z.object({
  plans: z.object({ starter: planRow, pro: planRow, enterprise: planRow }),
  /** A diagnostic lab's prices for the same plans. Left out: they stay as they are. */
  labPlans: z.object({ starter: planRow, pro: planRow, enterprise: planRow }).optional(),
  packs: z.array(packRow).length(3),
  marketingCredits: z.number().int().min(1).max(50),
});

const publicPlan = planRow.extend({ annualMonthly: z.number(), save: z.number() });

export const publicPricingSchema = z.object({
  plans: z.object({ starter: publicPlan, pro: publicPlan, enterprise: publicPlan }),
  labPlans: z.object({ starter: publicPlan, pro: publicPlan, enterprise: publicPlan }),
  packs: z.array(packRow),
  marketingCredits: z.number(),
  updatedAt: z.string().nullable(),
});

export const adminPricingSchema = publicPricingSchema.extend({
  metaCost: z.object({ utility: z.number(), marketing: z.number() }),
  updatedBy: z.string().nullable(),
});
