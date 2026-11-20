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

export const patientsPageQuerySchema = z.object({
  q: z.string().max(100).optional().default(""),
  gender: z.enum(["all", "male", "female", "other"]).optional().default("all"),
  sort: z.enum(["name-asc", "name-desc", "age-asc", "age-desc", "recent"]).optional().default("name-asc"),
  page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
  pageSize: z.coerce.number().int().min(5).max(100).optional().default(20),
});

export const patientsPageResponseSchema = z.object({
  items: z.array(patientSchema),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  counts: z.object({ total: z.number(), male: z.number(), female: z.number(), other: z.number() }),
});

export const patientVisitSchema = z.object({
  id: z.string().optional(),
  visitDate: z.string(),
  tokenNo: z.number(),
  status: z.string(),
  doctorName: z.string(),
  source: z.string().optional(),
  timeSlot: z.string().nullable().optional(),
  consultationFee: z.number().nullable().optional(),
  paymentStatus: z.string().nullable().optional(),
  paymentMode: z.string().nullable().optional(),
  advancePaidInr: z.number().nullable().optional(),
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
  dues: z
    .object({
      totalDueInr: z.number(),
      openVisits: z.number(),
      items: z.array(
        z.object({
          id: z.string(),
          visitDate: z.string(),
          tokenNo: z.number(),
          doctorName: z.string(),
          dueInr: z.number(),
          status: z.string(),
        }),
      ),
    })
    .optional(),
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

const consentRow = z.object({
  event: z.enum(["given", "messages_withdrawn", "messages_restored"]),
  channel: z.enum(["whatsapp", "desk", "walkin", "web"]),
  version: z.string().nullable(),
  at: z.string(),
});

export const patientExportResponseSchema = z.object({
  generatedAt: z.string(),
  clinic: z.object({ name: z.string(), address: z.string().nullable(), phone: z.string().nullable() }),
  patient: z.object({
    name: z.string(),
    gender: z.string().nullable(),
    age: z.number().nullable(),
    phone: z.string(),
    guardianName: z.string().nullable(),
    registeredAt: z.string(),
    recallEveryMonths: z.number().nullable(),
  }),
  consent: z.array(consentRow.extend({ actor: z.string() })),
  visits: z.array(
    z.object({
      visitDate: z.string(),
      tokenNo: z.number(),
      status: z.string(),
      doctor: z.string().nullable(),
      bookedVia: z.string(),
      timeSlot: z.string().nullable(),
      consultationFee: z.number().nullable(),
      paymentStatus: z.string().nullable(),
      paymentMode: z.string().nullable(),
      vitals: z.unknown(),
      prescription: z.unknown(),
      followUpDate: z.string().nullable(),
      bookedAt: z.string(),
    }),
  ),
  whatsapp: z.array(
    z.object({
      direction: z.enum(["from_patient", "to_patient"]),
      template: z.string().nullable(),
      status: z.string(),
      text: z.string().nullable(),
      at: z.string(),
    }),
  ),
});

export const patientAccessLogResponseSchema = z.object({
  access: z.array(z.object({ action: z.string(), by: z.string(), at: z.string() })),
  consent: z.array(consentRow.extend({ by: z.string() })),
});
