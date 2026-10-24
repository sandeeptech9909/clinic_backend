import { z } from "zod/v4";

export const webhookResponseSchema = z.object({
  ok: z.literal(true),
  replies: z.array(z.string()),
});

export const simulateResponseSchema = z.object({
  reply: z.string(),
});
