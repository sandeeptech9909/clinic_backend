import { z } from "zod/v4";

export const okResponseSchema = z.object({ ok: z.literal(true) });
export const createdResponseSchema = z.object({ id: z.string() });
export const createdAccountResponseSchema = z.object({ id: z.string(), email: z.string() });
export const resetStaffPasswordResponseSchema = z.object({
  id: z.string(),
  email: z.string(),
  password: z.string().min(8),
});
export const sentResponseSchema = z.object({ sent: z.number().int() });
