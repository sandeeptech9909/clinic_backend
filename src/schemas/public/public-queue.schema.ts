import { z } from "zod/v4";

export const publicQueueResponseSchema = z.object({
  clinicName: z.string(),
  clinicLogoUrl: z.string().nullable().optional(),
  doctorName: z.string(),
  doctorSpecialty: z.string().nullable().optional(),
  doctorPhotoUrl: z.string().nullable().optional(),
  roomNumber: z.string().nullable().optional(),
  doctorAway: z.boolean().default(false),
  nowServing: z.number().nullable(),
  nowServingPatientName: z.string().nullable().optional(),
  /** Most recent completed tokens (oldest → newest), so patients can see who already went. */
  recentCompleted: z.array(z.number()).default([]),
  /** Last token that finished consultation; useful when the room is briefly empty. */
  lastCalled: z.number().nullable().optional(),
  waitingTokens: z.array(z.number()),
  waitingList: z
    .array(
      z.object({
        tokenNo: z.number(),
        patientName: z.string(),
        gender: z.string().nullable().optional(),
        age: z.number().nullable().optional(),
        status: z.string().optional(),
        position: z.number().optional(),
        priority: z.string().optional(),
        isHold: z.boolean().optional(),
      }),
    )
    .optional(),
  yourToken: z
    .object({
      tokenNo: z.number(),
      status: z.string(),
      position: z.number(),
      estWaitMinutes: z.number().nullable().optional(),
      timeSlot: z.string().nullable().optional(),
      slotState: z.enum(["none", "early", "due", "late"]).optional(),
    })
    .nullable(),
});
