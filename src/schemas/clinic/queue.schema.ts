import { z } from "zod/v4";
import { isoDateField } from "../../lib/validation.ts";

export const vitalsSchema = z.object({
  bpSystolic: z.number().nullable().optional(),
  bpDiastolic: z.number().nullable().optional(),
  pulse: z.number().nullable().optional(),
  weightKg: z.number().nullable().optional(),
  temperatureF: z.number().nullable().optional(),
  spo2: z.number().nullable().optional(),
});

export const prescriptionItemSchema = z.object({
  medicineName: z.string().max(200).catch(""),
  dosage: z.string().max(100).catch(""),
  duration: z.string().max(100).catch(""),
  instruction: z.string().max(300).catch(""),
  pattern: z.string().max(20).nullable().optional().catch(null),
  timing: z.enum(["after_food", "before_food", "empty_stomach", "bedtime", "with_food"]).nullable().optional().catch(null),
  days: z.number().int().min(1).max(365).nullable().optional().catch(null),
});

export const digitalRxSchema = z.object({
  accentColor: z.string().optional(),
  rxId: z.string().optional(),
  doseReminders: z.boolean().optional(),
  doctorId: z.string().optional(),
  doctorName: z.string().optional(),
  createdAt: z.string().optional(),
  complaints: z.string().nullable().optional(),
  diagnosis: z.string().nullable().optional(),
  advice: z.string().nullable().optional(),
  followUpDays: z.number().nullable().optional().catch(null),
  medicines: z.array(prescriptionItemSchema).catch([]).default([]),
  instructions: z.string().nullable().optional(),
  language: z.enum(["en", "hi", "gu"]).optional().catch(undefined),
});

export const paymentModeSchema = z.enum(["cash", "upi", "card", "other"]);

export const cardSchema = z.object({
  caseId: z.string().optional(),
  patientAddress: z.string().nullable().optional(),
  patientBirthDate: z.string().nullable().optional(),
  patientGuardian: z.string().nullable().optional(),
  doctorId: z.string().optional(),
  visitDate: z.string().optional(),
  id: z.string(),
  tokenNo: z.number(),
  patientName: z.string(),
  firstName: z.string().nullable().optional(),
  lastName: z.string().nullable().optional(),
  gender: z.enum(["male", "female", "other"]).nullable().optional().catch(null),
  age: z.number().nullable().optional().catch(null),
  source: z.enum(["whatsapp", "walkin", "web"]).catch("walkin"),
  status: z.string(),
  phoneMasked: z.string().nullable().optional(),
  patientId: z.string(),
  position: z.number().catch(0),
  waitLabel: z.string().nullable().optional().catch(null),
  followUpDate: z.string().nullable().optional(),
  followUpNotes: z.string().nullable().optional(),
  followUpStatus: z.string().nullable().optional(),
  timeSlot: z.string().nullable().optional(),
  /** A timed appointment against the clock: due (goes ahead of walk-ins), early, late, or none. */
  slotState: z.enum(["none", "early", "due", "late"]).optional(),
  priority: z.enum(["normal", "high", "emergency"]).catch("normal").default("normal"),
  isHold: z.boolean().catch(false).default(false),
  holdReason: z.string().nullable().optional(),
  patientReply: z.enum(["coming", "on_way", "late"]).nullable().optional().catch(null),
  patientReplyAt: z.string().nullable().optional(),
  /** When they reached the clinic and when the doctor called them in, for the room timer. */
  arrivedAt: z.string().nullable().optional(),
  /** Marked missed, then came: they stand in the line from this moment. */
  cameBackAt: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  /** Waiting list only: can the patient get WhatsApp, and when they were alerted / asked to come in. */
  hasWhatsApp: z.boolean().optional(),
  alertedAt: z.string().nullable().optional(),
  remindedAt: z.string().nullable().optional(),
  online: z.boolean().optional(),
  phoneVerified: z.boolean().nullable().optional(),
  consultationFee: z.number().nullable().optional().catch(null),
  paymentStatus: z.enum(["paid", "pending", "free"]).catch("pending").default("pending"),
  paymentMode: paymentModeSchema.nullable().optional().catch(null),
  advancePaidInr: z.number().nullable().optional().catch(null),
  paymentSource: z.enum(["razorpay", "desk"]).nullable().optional().catch(null),
  paidOnline: z.boolean().optional().catch(false),
  billingLines: z
    .array(
      z.object({
        id: z.string(),
        kind: z.enum(["consultation", "procedure", "addon", "other"]),
        description: z.string(),
        amountInr: z.number(),
      }),
    )
    .nullable()
    .optional()
    .catch(null),
  refundOutsideAt: z.string().nullable().optional().catch(null),
  refundOutsideNote: z.string().nullable().optional().catch(null),
  creditNoteDocumentId: z.string().nullable().optional().catch(null),
  referredBy: z
    .object({ name: z.string(), phone: z.string().nullable() })
    .nullable()
    .optional()
    .catch(null),
  vitals: vitalsSchema.nullable().optional().catch(null),
  digitalRx: digitalRxSchema.nullable().optional().catch(null),
});

/** The doctor stopped calling patients (rounds, a break) until they resume. */
export const pauseSchema = z.object({ since: z.string(), note: z.string().nullable() }).nullable();

export const queueResponseSchema = z.object({
  doctor: z.object({ id: z.string(), name: z.string() }),
  delayMinutes: z.number(),
  paused: pauseSchema.default(null),
  /** What a walk-in joining now would wait, with the booked patients due before them counted. */
  walkInWaitMinutes: z.number().optional(),
  /** When a booked time next starts or runs out, so the desk refreshes then instead of polling. */
  refreshInSeconds: z.number().nullable().optional(),
  nowServing: cardSchema.nullable(),
  waiting: z.array(cardSchema),
  done: z.array(cardSchema),
});

export const walkInResponseSchema = z.object({
  caseId: z.string().optional(),
  id: z.string(),
  tokenNo: z.number(),
  patientId: z.string(),
  status: z.string(),
});
export const nextResponseSchema = z.object({
  ok: z.literal(true),
  appointmentId: z.string().nullable(),
  /** Who was called in, or null when nobody can be seen now. */
  called: z.object({ tokenNo: z.number(), patientName: z.string() }).nullable().optional(),
  /** When nobody was called: the time of the next booked patient, if one is due later today. */
  nextAt: z.string().nullable().optional(),
});

export const updatePriorityBodySchema = z.object({
  priority: z.enum(["normal", "high", "emergency"]),
});

export const updateHoldBodySchema = z.object({
  isHold: z.boolean(),
  holdReason: z.string().max(200).optional(),
});

export const updateVitalsBodySchema = z.object({
  bpSystolic: z.number().int().min(40).max(300).nullable().optional(),
  bpDiastolic: z.number().int().min(30).max(200).nullable().optional(),
  pulse: z.number().int().min(30).max(250).nullable().optional(),
  weightKg: z.number().min(0.5).max(300).nullable().optional(),
  temperatureF: z.number().min(90).max(110).nullable().optional(),
  spo2: z.number().int().min(50).max(100).nullable().optional(),
});

export const updatePaymentBodySchema = z.object({
  consultationFee: z.number().min(0).max(1_000_000).optional(),
  paymentStatus: z.enum(["paid", "pending", "free"]),
  paymentMode: paymentModeSchema.optional(),
});

export const savePrescriptionBodySchema = z.object({
  accentColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  complaints: z.string().max(1000).optional(),
  diagnosis: z.string().max(2000).optional(),
  advice: z.string().max(2000).optional(),
  followUpDays: z.number().int().positive().max(365).optional(),
  medicines: z.array(prescriptionItemSchema).max(30),
  language: z.enum(["en", "hi", "gu"]).optional(),
  doseReminders: z.boolean().optional(),
  /** Optional: the doctor's medical council number, when the profile has none yet. */
  registrationNumber: z.string().trim().max(64).optional(),
});

export const appointmentItemSchema = z.object({
  caseId: z.string().optional(),
  id: z.string(),
  tokenNo: z.number(),
  doctorId: z.string(),
  doctorName: z.string(),
  patientId: z.string(),
  patientName: z.string(),
  patientFirstName: z.string().nullable().optional(),
  patientLastName: z.string().nullable().optional(),
  patientGender: z.enum(["male", "female", "other"]).nullable().optional(),
  patientAge: z.number().nullable(),
  patientPhoneMasked: z.string(),
  source: z.enum(["whatsapp", "walkin", "web"]),
  status: z.string(),
  visitDate: z.string(),
  estWaitMinutes: z.number(),
  avgConsultMinutes: z.number(),
  followUpDate: z.string().nullable().optional(),
  timeSlot: z.string().nullable().optional(),
  priority: z.enum(["normal", "high", "emergency"]).default("normal"),
  isHold: z.boolean().default(false),
  holdReason: z.string().nullable().optional(),
  patientReply: z.enum(["coming", "on_way", "late"]).nullable().optional().catch(null),
  patientReplyAt: z.string().nullable().optional(),
  online: z.boolean().optional(),
  phoneVerified: z.boolean().nullable().optional(),
  consultationFee: z.number().nullable().optional(),
  paymentStatus: z.enum(["paid", "pending", "free"]).default("pending"),
  paymentMode: paymentModeSchema.nullable().optional(),
  advancePaidInr: z.number().nullable().optional().catch(null),
  paymentSource: z.enum(["razorpay", "desk"]).nullable().optional().catch(null),
  paidOnline: z.boolean().optional().catch(false),
  vitals: vitalsSchema.nullable().optional(),
  digitalRx: digitalRxSchema.nullable().optional(),
});

export const appointmentsResponseSchema = z.array(appointmentItemSchema);

export const bookAppointmentBodySchema = z.object({
  doctorId: z.string().max(64),
  visitDate: isoDateField,
  name: z.string().max(120).optional(),
  firstName: z.string().max(60).optional(),
  lastName: z.string().max(60).optional(),
  gender: z.enum(["male", "female", "other"]).nullable().optional(),
  phone: z.string().min(8).max(32),
  patientId: z.string().max(64).nullable().optional(),
  forceNewPatient: z.boolean().optional(),
  age: z.number().int().min(0).max(130).nullable().optional(),
  address: z.string().trim().max(240).nullable().optional(),
  guardianName: z.string().max(120).nullable().optional(),
  birthDate: isoDateField.nullable().optional(),
  source: z.enum(["whatsapp", "walkin", "web"]).default("web"),
  consent: z.boolean().default(true),
  timeSlot: z.string().max(40).nullable().optional(),
  priority: z.enum(["normal", "high", "emergency"]).optional(),
  consultationFee: z.number().min(0).max(1_000_000).optional(),
  paymentStatus: z.enum(["paid", "pending", "free"]).optional(),
  paymentMode: paymentModeSchema.optional(),
  vitals: vitalsSchema.optional(),
});

export const bookAppointmentResponseSchema = z.object({
  id: z.string(),
  tokenNo: z.number(),
  visitDate: z.string(),
  doctorName: z.string(),
  patientName: z.string(),
  estWaitMinutes: z.number(),
});

export const availableDaySchema = z.object({
  date: z.string(),
  remaining: z.number(),
});

export const availableDaysResponseSchema = z.array(availableDaySchema);

export const dashboardDoctorSchema = z.object({
  id: z.string(),
  name: z.string(),
  specialty: z.string().nullable().optional(),
  avgConsultMinutes: z.number().optional(),
  roomNumber: z.string().nullable().optional(),
  qualification: z.string().nullable().optional(),
  experienceYears: z.number().nullable().optional(),
  photoUrl: z.string().nullable().optional(),
});

export const dashboardLaneSchema = z.object({
  doctor: dashboardDoctorSchema,
  delayMinutes: z.number(),
  paused: pauseSchema.default(null),
  nowServing: cardSchema.nullable(),
  waiting: z.array(cardSchema),
  done: z.array(cardSchema),
  patientsCheckedTotal: z.number().default(0),
});

export const dashboardOverviewResponseSchema = z.object({
  date: z.string(),
  /** When a booked time next starts or runs out on any lane. */
  refreshInSeconds: z.number().nullable().optional(),
  summary: z.object({
    waiting: z.number(),
    serving: z.number(),
    done: z.number(),
    delayedLanes: z.number(),
    whatsappWaiting: z.number(),
    walkinWaiting: z.number(),
    webWaiting: z.number(),
    totalToday: z.number(),
    completionRate: z.number(),
    avgConsultMinutes: z.number(),
    patientsCheckedTotal: z.number().default(0),
  }),
  serving: z.array(
    z.object({
      doctor: dashboardDoctorSchema,
      card: cardSchema,
    }),
  ),
  nextUp: z.array(
    z.object({
      doctor: dashboardDoctorSchema,
      card: cardSchema,
    }),
  ),
  lanes: z.array(dashboardLaneSchema),
});

export const visitHistoryQuerySchema = z.object({
  fromDate: isoDateField,
  toDate: isoDateField,
  doctorId: z.string().max(64).optional(),
  status: z.enum(["booked", "arrived", "in_consultation", "done", "no_show", "cancelled"]).optional(),
  source: z.enum(["whatsapp", "walkin", "web"]).optional(),
  payment: z.enum(["paid", "pending", "free"]).optional(),
  q: z.string().max(100).optional().default(""),
  page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
  pageSize: z.coerce.number().int().min(10).max(100).optional().default(20),
});

export const visitHistoryResponseSchema = z.object({
  items: z.array(
    z.object({
      caseId: z.string(),
      id: z.string(),
      tokenNo: z.number(),
      visitDate: z.string(),
      timeSlot: z.string().nullable(),
      doctorId: z.string(),
      doctorName: z.string(),
      patientId: z.string(),
      patientName: z.string(),
      patientGender: z.string().nullable(),
      patientAge: z.number().nullable(),
      patientPhoneMasked: z.string(),
      source: z.string(),
      online: z.boolean(),
      status: z.string(),
      priority: z.string(),
      consultationFee: z.number().nullable(),
      paymentStatus: z.string(),
      paymentMode: z.string().nullable(),
      createdAt: z.string(),
      arrivedAt: z.string().nullable(),
    }),
  ),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  byStatus: z.record(z.string(), z.number()),
  bySource: z.record(z.string(), z.number()),
});
