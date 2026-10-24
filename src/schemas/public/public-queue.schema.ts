import { z } from "zod/v4";

export const publicQueueResponseSchema = z.object({
  clinicName: z.string(),
  clinicLogoUrl: z.string().nullable().optional(),
  doctorName: z.string(),
  doctorSpecialty: z.string().nullable().optional(),
  doctorPhotoUrl: z.string().nullable().optional(),
  nowServing: z.number().nullable(),
  nowServingPatientName: z.string().nullable().optional(),
  waitingTokens: z.array(z.number()),
  waitingList: z
    .array(
      z.object({
        tokenNo: z.number(),
        patientName: z.string(),
        gender: z.string().nullable().optional(),
        age: z.number().nullable().optional(),
      }),
    )
    .optional(),
  yourToken: z
    .object({ tokenNo: z.number(), status: z.string(), position: z.number() })
    .nullable(),
});
