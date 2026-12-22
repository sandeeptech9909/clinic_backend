import { z } from "zod/v4";

export const adminClinicSchema = z.object({
  createdAt: z.string().nullable().optional(),
  /** How far the signup got: unverified, no_plan, setup or ready. */
  signupStage: z.enum(["unverified", "no_plan", "setup", "ready"]).optional(),
  setupGaps: z.array(z.enum(["verify", "plan", "address", "hours", "doctor"])).optional(),
  visitCount: z.number().optional(),
  /** On the trial 3+ days with no doctor or no booking: worth a call. */
  needsCall: z.boolean().optional(),
  needsCallReason: z.string().nullable().optional(),
  daysSinceSignup: z.number().optional(),
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  address: z.string().nullable(),
  addressLine: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  pincode: z.string().nullable().optional(),
  phone: z.string().nullable(),
  turnAlertAhead: z.number(),
  /** The desk may type its own WhatsApp messages. */
  chatRepliesAllowed: z.boolean().default(false),
  plan: z.enum(["solo", "starter", "pro", "enterprise"]).default("starter"),
  status: z.enum(["active", "inactive", "suspended"]).default("active"),
  statusReason: z.string().nullable().optional(),
  whatsappChannelType: z.enum(["shared", "dedicated"]).default("shared"),
  whatsappPhoneNumberId: z.string().nullable().optional(),
  whatsappBusinessAccountId: z.string().nullable().optional(),
  whatsappDisplayPhone: z.string().nullable().optional(),
  ownerName: z.string().nullable(),
  ownerEmail: z.string().nullable(),
  staffCount: z.number(),
  doctorCount: z.number(),
  kind: z.enum(["clinic", "lab", "dental_lab"]).default("clinic"),
  googleMapsUrl: z.string().nullable().optional(),
  googleReviewUrl: z.string().nullable().optional(),
  operatingHours: z.string().nullable().optional(),
  /** The clinic's own weekly hours and holidays, as the owner set them (same shape as settings). */
  clinicWeeklyHours: z.array(z.record(z.string(), z.unknown())).default([]),
  clinicHolidays: z.array(z.record(z.string(), z.unknown())).default([]),
  clinicHoursConfigured: z.boolean().default(false),
  facilities: z.string().nullable().optional(),
  emergencyPhone: z.string().nullable().optional(),
  country: z.enum(["IN"]).default("IN"),
  currency: z.enum(["INR"]).default("INR"),
  currencySymbol: z.string().default("₹"),
  dateFormat: z.enum(["DD/MM/YYYY"]).default("DD/MM/YYYY"),
  timezone: z.string().default("Asia/Kolkata"),
  phoneCountryCode: z.string().default("+91"),
  logoUrl: z.string().nullable().optional(),
  bannerUrl: z.string().nullable().optional(),
  subscriptionStatus: z.enum(["trialing", "active", "past_due", "cancelled"]).default("trialing"),
  trialEndsAt: z.string().nullable().optional(),
  trialDaysRemaining: z.number().default(0),
  isTrialExpired: z.boolean().default(false),
  planExpiresAt: z.string().nullable().optional(),
  billingPeriodMonths: z.number().nullable().optional(),
  planDaysRemaining: z.number().nullable().optional(),
  planRequest: z
    .object({
      plan: z.enum(["solo", "starter", "pro", "enterprise"]),
      requestedAt: z.string(),
      requestedByName: z.string(),
      requestedByEmail: z.string().optional(),
    })
    .nullable()
    .optional(),
  /** Self-serve register: desk locked until ClinicTurn admin Approves. */
  requiresAdminApproval: z.boolean().default(false),
  deletedAt: z.string().nullable().default(null),
});

export const adminClinicsResponseSchema = z.object({
  clinics: z.array(adminClinicSchema),
});

export const adminClinicResponseSchema = z.object({
  clinic: adminClinicSchema,
  staff: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.enum(["owner", "receptionist", "doctor", "collector"]),
      deletedAt: z.string().nullable().default(null),
      passwordSet: z.boolean().default(true),
    }),
  ),
  doctors: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      specialty: z.string().nullable(),
      isActive: z.boolean(),
      onDuty: z.boolean().default(true),
      whatsappPhone: z.string().nullable().optional(),
      qualification: z.string().nullable().optional(),
      experienceYears: z.number().nullable().optional(),
      registrationNumber: z.string().nullable().optional(),
      consultationFee: z.number().nullable().optional(),
      followUpFee: z.number().nullable().optional(),
      roomNumber: z.string().nullable().optional(),
      bio: z.string().nullable().optional(),
      deletedAt: z.string().nullable().default(null),
      schedules: z.array(
        z.object({
          id: z.string(),
          doctorId: z.string(),
          weekday: z.number(),
          startTime: z.string(),
          endTime: z.string(),
          maxTokens: z.number(),
        }),
      ).optional(),
      leaves: z.array(
        z.object({
          id: z.string(),
          doctorId: z.string(),
          leaveDate: z.string(),
          reason: z.string().nullable(),
        }),
      ).optional(),
    }),
  ),
});

export const adminDoctorListItemSchema = z.object({
  id: z.string(),
  clinicId: z.string(),
  clinicName: z.string(),
  clinicKind: z.enum(["clinic", "lab", "dental_lab"]).default("clinic"),
  /** When the doctor was added; null for older rows. */
  createdAt: z.string().nullable().default(null),
  clinicSlug: z.string(),
  clinicPlan: z.enum(["solo", "starter", "pro", "enterprise"]).default("starter"),
  clinicCountry: z.enum(["IN"]).default("IN"),
  clinicCurrencySymbol: z.string().default("₹"),
  name: z.string(),
  specialty: z.string().nullable(),
  isActive: z.boolean(),
  onDuty: z.boolean().default(true),
  avgConsultMinutes: z.number().default(8),
  whatsappPhone: z.string().nullable().optional(),
  qualification: z.string().nullable().optional(),
  experienceYears: z.number().nullable().optional(),
  registrationNumber: z.string().nullable().optional(),
  consultationFee: z.number().nullable().optional(),
  followUpFee: z.number().nullable().optional(),
  roomNumber: z.string().nullable().optional(),
  bio: z.string().nullable().optional(),
  deletedAt: z.string().nullable().default(null),
  schedules: z.array(
    z.object({
      id: z.string(),
      doctorId: z.string(),
      weekday: z.number(),
      startTime: z.string(),
      endTime: z.string(),
      maxTokens: z.number(),
    }),
  ).optional(),
  leaves: z.array(
    z.object({
      id: z.string(),
      doctorId: z.string(),
      leaveDate: z.string(),
      reason: z.string().nullable(),
    }),
  ).optional(),
});

export const adminDoctorsResponseSchema = z.object({
  doctors: z.array(adminDoctorListItemSchema),
});

/** Every login that is not a doctor: owners, reception and lab collectors, with their clinic. */
export const adminStaffResponseSchema = z.object({
  staff: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.enum(["owner", "receptionist", "collector"]),
      clinicId: z.string(),
      clinicName: z.string(),
      clinicSlug: z.string(),
      clinicKind: z.enum(["clinic", "lab", "dental_lab"]),
      clinicPlan: z.enum(["solo", "starter", "pro", "enterprise"]),
      passwordSet: z.boolean(),
      deletedAt: z.string().nullable(),
      createdAt: z.string().nullable(),
    }),
  ),
});

