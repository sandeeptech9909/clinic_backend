import { z } from "zod/v4";

export const healthResponseSchema = z.object({
  ok: z.boolean(),
  service: z.literal("clinic-queue-api"),
  checkedAt: z.iso.datetime(),
  databaseConfigured: z.boolean(),
  queueConfigured: z.boolean(),
  /** Last finished reminder run. An uptime monitor can alert when this stops moving. */
  lastCronRunAt: z.string().nullable().optional(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
