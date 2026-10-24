import { z } from "zod/v4";

export const messagesResponseSchema = z.array(
  z.object({
    id: z.string(),
    direction: z.string(),
    template: z.string().nullable(),
    status: z.string(),
    attempts: z.number(),
    error: z.string().nullable(),
    body: z.string().nullable(),
    createdAt: z.string(),
    tokenNo: z.number().nullable(),
    patientName: z.string().nullable(),
    to: z.string().nullable().optional(),
  }),
);
