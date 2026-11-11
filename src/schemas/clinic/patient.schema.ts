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

export const patientVisitSchema = z.object({
  visitDate: z.string(),
  tokenNo: z.number(),
  status: z.string(),
  doctorName: z.string(),
  source: z.string().optional(),
  timeSlot: z.string().nullable().optional(),
  consultationFee: z.number().nullable().optional(),
  paymentStatus: z.string().nullable().optional(),
  patientId: z.string().optional(),
  patientName: z.string().optional(),
  rescheduledFromDate: z.string().nullable().optional(),
  rescheduledFromToken: z.number().nullable().optional(),
  rescheduledToDate: z.string().nullable().optional(),
  rescheduledToToken: z.number().nullable().optional(),
});

export const patientDetailResponseSchema = patientSchema.extend({
  guardianName: z.string().nullable().optional(),
  recallEveryMonths: z.number().nullable().optional(),
  nextRecallDate: z.string().nullable().optional(),
  visits: z.array(patientVisitSchema),
});

/** Desk phone lookup — full number is not returned; the caller already typed it. */
export const patientsByPhoneResponseSchema = z.object({
  matched: z.boolean(),
  count: z.number(),
  patients: z.array(
    patientSchema.extend({
      guardianName: z.string().nullable().optional(),
      visitCount: z.number(),
      lastVisit: patientVisitSchema.nullable(),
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
  patientId: z.string().max(64).nullable().optional(),
  forceNewPatient: z.boolean().optional(),
  age: z.number().int().min(0).max(130).nullable().optional(),
  guardianName: z.string().max(120).nullable().optional(),
});

export const createPatientResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  ok: z.literal(true),
  existing: z.boolean().optional(),
});
