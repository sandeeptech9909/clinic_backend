import { z } from "zod/v4";

export const patientSchema = z.object({
  id: z.string(),
  name: z.string(),
  firstName: z.string().nullable().optional(),
  lastName: z.string().nullable().optional(),
  gender: z.enum(["male", "female", "other"]).nullable().optional(),
  age: z.number().nullable(),
  phoneMasked: z.string(),
});

export const patientsResponseSchema = z.array(patientSchema);

export const patientDetailResponseSchema = patientSchema.extend({
  recallEveryMonths: z.number().nullable().optional(),
  nextRecallDate: z.string().nullable().optional(),
  visits: z.array(
    z.object({
      visitDate: z.string(),
      tokenNo: z.number(),
      status: z.string(),
      doctorName: z.string(),
      source: z.string().optional(),
      timeSlot: z.string().nullable().optional(),
      consultationFee: z.number().nullable().optional(),
      paymentStatus: z.string().nullable().optional(),
      rescheduledFromDate: z.string().nullable().optional(),
      rescheduledFromToken: z.number().nullable().optional(),
      rescheduledToDate: z.string().nullable().optional(),
      rescheduledToToken: z.number().nullable().optional(),
    }),
  ),
});

export const revealResponseSchema = z.object({ phone: z.string() });

export const createPatientBodySchema = z.object({
  firstName: z.string().max(60).optional(),
  lastName: z.string().max(60).optional(),
  name: z.string().max(120).optional(),
  gender: z.enum(["male", "female", "other"]).nullable().optional(),
  phone: z.string().min(10).max(32),
  age: z.number().int().min(0).max(130).nullable().optional(),
  guardianName: z.string().max(120).nullable().optional(),
});

export const createPatientResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  ok: z.literal(true),
});
