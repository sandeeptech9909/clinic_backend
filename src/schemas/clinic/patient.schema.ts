import { z } from "zod/v4";
import { isoDateField } from "../../lib/validation.ts";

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
  items: z.array(
    patientSchema.extend({
      /** Finished visits, the last one, and the next one booked (YYYY-MM-DD). */
      visits: z.number(),
      lastVisit: z.string().nullable(),
      nextVisit: z.string().nullable(),
    }),
  ),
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
  address: z.string().nullable().optional(),
  guardianName: z.string().nullable().optional(),
  birthDate: z.string().nullable().optional(),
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
      address: z.string().nullable().optional(),
      guardianName: z.string().nullable().optional(),
      birthDate: z.string().nullable().optional(),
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
  address: z.string().trim().max(240).nullable().optional(),
  guardianName: z.string().max(120).nullable().optional(),
  birthDate: isoDateField.nullable().optional(),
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
  exportVersion: z.literal(2),
  labReports: z.array(z.object({
    id: z.string(), fileName: z.string(), mimeType: z.string(), size: z.number(),
    uploadedAt: z.string(), results: z.array(z.unknown()), filePath: z.string(),
  })),
  generatedAt: z.string(),
  clinic: z.object({ name: z.string(), address: z.string().nullable(), phone: z.string().nullable() }),
  patient: z.object({
    name: z.string(),
    gender: z.string().nullable(),
    age: z.number().nullable(),
    phone: z.string(),
    address: z.string().nullable().optional(),
    guardianName: z.string().nullable(),
    registeredAt: z.string(),
    recallEveryMonths: z.number().nullable(),
    allergies: z.array(z.string()).optional(),
    conditions: z.array(z.string()).optional(),
    bloodGroup: z.string().nullable().optional(),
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
      doctorNotes: z.string().nullable().optional(),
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

const vitalsShape = z.object({
  bpSystolic: z.number().nullable().optional(),
  bpDiastolic: z.number().nullable().optional(),
  pulse: z.number().nullable().optional(),
  weightKg: z.number().nullable().optional(),
  temperatureF: z.number().nullable().optional(),
  spo2: z.number().nullable().optional(),
});

export const patientMedicalSchema = z.object({
  allergies: z.array(z.string()),
  conditions: z.array(z.string()),
  bloodGroup: z.string().nullable(),
  note: z.string().nullable(),
  updatedAt: z.string().nullable(),
  updatedByName: z.string().nullable(),
});

export const patientMedicalBodySchema = z.object({
  allergies: z.array(z.string().max(60)).max(30),
  conditions: z.array(z.string().max(60)).max(30),
  bloodGroup: z.string().max(4).nullable(),
  note: z.string().max(500).nullable(),
});

export const patientHistoryResponseSchema = z.object({
  patient: z.object({ id: z.string(), name: z.string(), age: z.number().nullable(), gender: z.enum(["male", "female", "other"]).nullable(), language: z.string() }),
  medical: patientMedicalSchema,
  visits: z.array(
    z.object({
      id: z.string(),
      visitDate: z.string(),
      status: z.string(),
      doctorId: z.string(),
      doctorName: z.string(),
      vitals: vitalsShape.nullable(),
      rx: z
        .object({
          complaints: z.string().nullable().optional(),
          diagnosis: z.string().nullable().optional(),
          advice: z.string().nullable().optional(),
          followUpDays: z.number().nullable().optional(),
          medicines: z.array(
            z.object({
              medicineName: z.string(),
              dosage: z.string(),
              duration: z.string(),
              instruction: z.string(),
              pattern: z.string().nullable().optional(),
              timing: z.string().nullable().optional(),
              days: z.number().nullable().optional(),
            }),
          ),
          language: z.string().optional(),
        })
        .nullable(),
      notes: z.string().nullable(),
    }),
  ),
  vitalsTrend: z.array(vitalsShape.extend({ visitDate: z.string() })),
  summary: z.object({
    visitCount: z.number(),
    firstVisit: z.string().nullable(),
    lastVisit: z.string().nullable(),
    lastDiagnosis: z.string().nullable(),
  }),
});
