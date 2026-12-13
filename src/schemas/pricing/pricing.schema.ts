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

const extraSeatRow = z.object({
  doctor: z.number().int().min(0).max(1_00_000),
  reception: z.number().int().min(0).max(1_00_000),
  collector: z.number().int().min(0).max(1_00_000),
  branch: z.number().int().min(0).max(1_00_000),
});
const extraSeatsSchema = z.object({ clinic: extraSeatRow, lab: extraSeatRow });
const metaAlertsSchema = z.object({ firstInr: z.number().int().min(0).max(1_00_000), lastInr: z.number().int().min(0).max(1_00_000) });

export const pricingUpdateSchema = z.object({
  plans: z.object({ solo: planRow.optional(), starter: planRow, pro: planRow, enterprise: planRow }),
  /** A diagnostic lab's prices for the same plans. Left out: they stay as they are. */
  labPlans: z.object({ solo: planRow.optional(), starter: planRow, pro: planRow, enterprise: planRow }).optional(),
  packs: z.array(packRow).length(3),
  marketingCredits: z.number().int().min(1).max(50),
  /** Price of one seat more than the plan, per month. Left out: unchanged. */
  extraSeats: extraSeatsSchema.optional(),
  /** Own-number Meta balance warnings (₹). Left out: unchanged. */
  metaAlerts: metaAlertsSchema.optional(),
});

const publicPlan = planRow.extend({ annualMonthly: z.number(), save: z.number() });

export const publicPricingSchema = z.object({
  plans: z.object({ solo: publicPlan, starter: publicPlan, pro: publicPlan, enterprise: publicPlan }),
  labPlans: z.object({ solo: publicPlan, starter: publicPlan, pro: publicPlan, enterprise: publicPlan }),
  packs: z.array(packRow),
  marketingCredits: z.number(),
  extraSeats: extraSeatsSchema,
  metaAlerts: metaAlertsSchema,
  updatedAt: z.string().nullable(),
});

export const adminPricingSchema = publicPricingSchema.extend({
  metaCost: z.object({ utility: z.number(), marketing: z.number() }),
  updatedBy: z.string().nullable(),
});
