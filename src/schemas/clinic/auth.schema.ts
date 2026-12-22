import { z } from "zod/v4";
import { AUTOMATION_KEYS } from "../../domain.ts";

/** One switch per automatic WhatsApp message, plus the owner's evening email. */
export const automationSchema = z.object(Object.fromEntries(AUTOMATION_KEYS.map((key) => [key, z.boolean()])) as Record<
  (typeof AUTOMATION_KEYS)[number],
  z.ZodBoolean
>);
export const automationPatchSchema = automationSchema.partial();
import { emailField, passwordField, timeZoneField } from "../../lib/validation.ts";

export const staffSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().email(),
  role: z.enum(["owner", "receptionist", "doctor", "collector", "superadmin"]),
  clinicId: z.string().nullable(),
  doctorId: z.string().nullable(),
  dentalRole:z.string().optional(),
  soloDesk: z.boolean().optional(),
  permissions: z.array(z.string()).nullable().optional(),
});

export const loginResponseSchema = z.object({
  token: z.string(),
  staff: staffSchema,
});

export const settingsResponseSchema = staffSchema.extend({
  clinic: z
    .object({
      id: z.string(),
      slug: z.string(),
      name: z.string(),
      address: z.string().nullable(),
      addressLine: z.string().nullable().optional(),
      city: z.string().nullable().optional(),
      state: z.string().nullable().optional(),
      pincode: z.string().nullable().optional(),
      phone: z.string().nullable(),
      specialty: z.string().nullable().optional(),
      turnAlertAhead: z.number(),
      bookingLink: z.string(),
      checkInLink: z.string(),
      bookingPageUrl: z.string().optional(),
      bookingWhatsAppPhone: z.string().nullable().optional(),
      plan: z.enum(["solo", "starter", "pro", "enterprise"]).default("starter"),
      status: z.enum(["active", "inactive", "suspended"]).default("active"),
      statusReason: z.string().nullable().optional(),
      maxDoctors: z.number().default(1),
      activeDoctorCount: z.number().default(1),
      isDowngradedExceeded: z.boolean().default(false),
      /** Active doctors this branch may keep, after what the owner's other branches use. */
      doctorSeatsHere: z.number().optional(),
      /** Reception logins in use across the owner's branches. */
      receptionInUse: z.number().optional(),
      whatsappChannelType: z.enum(["shared", "dedicated"]).default("shared"),
      whatsappOwnLineLive: z.boolean().default(false),
      whatsappPhoneNumberId: z.string().nullable().optional(),
      whatsappBusinessAccountId: z.string().nullable().optional(),
      whatsappDisplayPhone: z.string().nullable().optional(),
      googleMapsUrl: z.string().nullable().optional(),
      googleReviewUrl: z.string().nullable().optional(),
      deskUpiVpa: z.string().nullable().optional(),
      webBookingHoldEnabled: z.boolean().optional(),
      webBookingHoldAmountInr: z.number().nullable().optional(),
      gstin: z.string().nullable().optional(),
      legalName: z.string().nullable().optional(),
      invoicePrefix: z.string().nullable().optional(),
      gstRatePercent: z.number().optional(),
      /** Clinic connected their own Razorpay (secrets never returned). */
      razorpayConnected: z.boolean().optional(),
      razorpayKeyId: z.string().nullable().optional(),
      razorpayWebhookConfigured: z.boolean().optional(),
      razorpayWebhookUrl: z.string().optional(),
      defaultWalkInPaymentStatus: z.enum(["free", "pending", "paid"]).default("paid"),
      operatingHours: z.string().nullable().optional(),
      clinicOpenTime: z.string().regex(/^\d{2}:\d{2}$/).default("09:00"),
      clinicCloseTime: z.string().regex(/^\d{2}:\d{2}$/).default("21:00"),
      clinicWeeklyHours: z
        .array(
          z.object({
            weekday: z.number().int().min(0).max(6),
            closed: z.boolean(),
            open24Hours: z.boolean().optional().default(false),
            openTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
            closeTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
            shifts: z
              .array(
                z.object({
                  openTime: z.string().regex(/^\d{2}:\d{2}$/),
                  closeTime: z.string().regex(/^\d{2}:\d{2}$/),
                }),
              )
              .optional()
              .default([]),
          }),
        )
        .default([]),
      clinicHolidays: z
        .array(
          z.object({
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            closed: z.boolean(),
            open24Hours: z.boolean().optional().default(false),
            openTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
            closeTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
            label: z.string().max(80).optional(),
            shifts: z
              .array(
                z.object({
                  openTime: z.string().regex(/^\d{2}:\d{2}$/),
                  closeTime: z.string().regex(/^\d{2}:\d{2}$/),
                }),
              )
              .optional()
              .default([]),
          }),
        )
        .optional()
        .default([]),
      clinicHoursConfigured: z.boolean().default(false),
      facilities: z.string().nullable().optional(),
      careTools: z.array(z.string()).default([]),
      careToolsRecommended: z.array(z.string()).default([]),
      careToolsCustom: z.boolean().default(false),
      emergencyPhone: z.string().nullable().optional(),
      logoUrl: z.string().nullable().optional(),
      bannerUrl: z.string().nullable().optional(),
      country: z.enum(["IN"]).default("IN"),
      currency: z.enum(["INR"]).default("INR"),
      currencySymbol: z.string().default("₹"),
      dateFormat: z.enum(["DD/MM/YYYY"]).default("DD/MM/YYYY"),
      timezone: z.string().default("Asia/Kolkata"),
      phoneCountryCode: z.string().default("+91"),
      subscriptionStatus: z.enum(["trialing", "active", "past_due", "cancelled"]).default("trialing"),
      trialEndsAt: z.string().nullable().optional(),
      trialDays: z.number().default(60),
      planExpiresAt: z.string().nullable().optional(),
      billingPeriodMonths: z.number().nullable().optional(),
      isTrialExpired: z.boolean().default(false),
      trialDaysRemaining: z.number().default(0),
      planDaysRemaining: z.number().nullable().optional(),
      requiresAdminApproval: z.boolean().default(false),
      approvalContact: z
        .object({
          name: z.string(),
          phone: z.string(),
          phoneDisplay: z.string(),
        })
        .nullable()
        .optional(),
      needsPlanChoice: z.boolean().default(false),
      /** First-run setup still open: "clinic" (address and hours), then "doctor" (the first doctor). */
      setupStep: z.enum(["clinic", "doctor"]).nullable().default(null),
      kind: z.enum(["clinic", "lab", "dental_lab"]).default("clinic"),
      allowDedicatedWhatsApp: z.boolean().default(false),
      chatRepliesAllowed: z.boolean().default(false),
      allowTvDisplay: z.boolean().default(false),
      allowGoogleReview: z.boolean().default(false),
      allowDigitalRx: z.boolean().default(true),
      allowDeskUpi: z.boolean().default(false),
      allowDeskCard: z.boolean().default(false),
      allowPrioritySupport: z.boolean().default(false),
      allowOwnWhatsAppNumber: z.boolean().default(false),
      allowAdvancedAutomation: z.boolean().default(false),
      allowChooseAutomation: z.boolean().default(false),
      allowReports: z.boolean().default(false),
      allowReportsCsv: z.boolean().default(false),
      allowHomeCollection: z.boolean().default(false),
      maxCollectors: z.number().default(0),
      maxBranches: z.number().default(1),
      orgId: z.string().optional(),
      orgPrimary: z.boolean().optional(),
      orgFrozen: z.boolean().optional(),
      allowStaffInbox: z.boolean().default(false),
      allowReceptionistLogins: z.boolean().default(false),
      maxReceptionists: z.number().default(1),
      customSeats: z.boolean().default(false),
      monthlyPrice: z.number().default(2499),
      planAnnualPrices: z.object({ solo: z.number(), starter: z.number(), pro: z.number(), enterprise: z.number() }).optional(),
      planSeats: z.object({ solo: z.object({ doctors: z.number(), reception: z.number(), collectors: z.number(), branches: z.number() }), starter: z.object({ doctors: z.number(), reception: z.number(), collectors: z.number(), branches: z.number() }), pro: z.object({ doctors: z.number(), reception: z.number(), collectors: z.number(), branches: z.number() }), enterprise: z.object({ doctors: z.number(), reception: z.number(), collectors: z.number(), branches: z.number() }) }).optional(),
      planMessages: z.object({ solo: z.number(), starter: z.number(), pro: z.number(), enterprise: z.number() }).optional(),
      planPrices: z
        .object({
          solo: z.number(),
          starter: z.number(),
          pro: z.number(),
          enterprise: z.number(),
        })
        .optional(),
      lastPaymentAt: z.string().nullable().optional(),
      lastPaymentPlan: z.enum(["solo", "starter", "pro", "enterprise"]).nullable().optional(),
      lastPaymentAmount: z.number().nullable().optional(),
      lastPaymentRef: z.string().nullable().optional(),
      planRequest: z
        .object({
          plan: z.enum(["solo", "starter", "pro", "enterprise"]),
          requestedAt: z.string(),
          requestedByName: z.string(),
          requestedByEmail: z.string().optional(),
        })
        .nullable()
        .optional(),
      automation: automationSchema.optional(),
      onlinePaymentAvailable: z.boolean().default(false),
    })
    .nullable(),
});

export const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(128),
  nextPassword: passwordField,
});

export const registerClinicBodySchema = z.object({
  /** A clinic with doctors, or a diagnostic lab. */
  kind: z.enum(["clinic", "lab"]).optional(),
  clinicName: z.string().trim().min(2).max(120),
  slug: z.string().trim().max(40).optional(),
  ownerName: z.string().trim().min(2).max(120),
  ownerEmail: emailField,
  phone: z.string().min(8).max(32),
  specialty: z.string().max(500).nullable().optional(),
  /** Optional: signup stays short and the owner adds the address from the clinic profile. */
  location: z
    .object({
      addressLine: z.string().max(200),
      city: z.string().max(80),
      state: z.string().max(80),
      pincode: z.string().max(10),
    })
    .optional(),
  country: z.enum(["IN"]).optional(),
  currency: z.enum(["INR"]).optional(),
  currencySymbol: z.string().max(4).optional(),
  dateFormat: z.enum(["DD/MM/YYYY"]).optional(),
  timezone: timeZoneField.optional(),
  phoneCountryCode: z.string().regex(/^\+\d{1,4}$/).optional(),
  /** Every signup starts on the Pro trial; the plan itself is chosen at the last step. */
  plan: z.literal("pro").optional(),
});

export const registerClinicResponseSchema = z.object({
  verificationRequired: z.literal(true),
  email: z.string(),
  clinicName: z.string(),
  verificationEmailSent: z.boolean(),
  plan: z.enum(["solo", "starter", "pro", "enterprise"]),
  slug: z.string(),
  cancelToken: z.string(),
  /** Local development only (no mail provider): the code the email would carry. */
  devCode: z.string().optional(),
});

export const registerAvailabilityResponseSchema = z.object({
  slug: z.object({ available: z.boolean(), suggestion: z.string().nullable() }).optional(),
  phone: z.object({ available: z.boolean() }).optional(),
});

export const verifyOutcomeSchema = z.union([
  loginResponseSchema,
  z.object({
    passwordRequired: z.literal(true),
    setupToken: z.string(),
    email: z.string(),
  }),
]);
