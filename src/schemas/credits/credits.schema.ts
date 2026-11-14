import { z } from "zod/v4";

export const creditPackIdSchema = z.enum(["credits_1k", "credits_5k", "credits_20k"]);

export const creditSummarySchema = z.object({
  month: z.string(),
  allowance: z.number(),
  used: z.number(),
  planLeft: z.number(),
  extra: z.number(),
  extraUsed: z.number(),
  available: z.number(),
  blocked: z.number(),
  usage: z.record(z.string(), z.number()),
  ledger: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["purchase", "grant", "adjust"]),
      credits: z.number(),
      amountInr: z.number().nullable(),
      note: z.string().nullable(),
      by: z.string(),
      createdAt: z.string(),
    }),
  ),
  packs: z.array(z.object({ id: creditPackIdSchema, credits: z.number(), priceInr: z.number() })),
  marketingCredits: z.number(),
  /** ₹ per credit for custom / manual top-ups (higher than bulk pack rates). */
  manualRateInr: z.number(),
  onlinePaymentAvailable: z.boolean(),
});
