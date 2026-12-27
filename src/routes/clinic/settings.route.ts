import { clinicHolidaysSchema, clinicWeeklyHoursSchema } from "../../schemas/clinic/hours.schema.ts";
import { z } from "zod/v4";
import { CARE_TOOLS } from "../../lib/care-tools.ts";
import type { AppInstance } from "../types.ts";
import { createWhatsAppConnectionService } from "../../services/clinic/whatsapp-connection.service.ts";
import { optionalHttpUrl, timeZoneField } from "../../lib/validation.ts";
import { automationPatchSchema, settingsResponseSchema } from "../../schemas/clinic/auth.schema.ts";
import type { createSettingsController } from "../../controllers/clinic/settings.controller.ts";

type SettingsController = ReturnType<typeof createSettingsController>;

export function registerSettingsRoutes(app: AppInstance, controller: SettingsController) {
  app.patch(
    "/settings",
    {
      schema: {
        body: z.object({
          name: z.string().trim().min(2).max(120).optional(),
          address: z.string().max(300).nullable().optional(),
          location: z
            .object({ addressLine: z.string().max(200), city: z.string().max(80), state: z.string().max(80), pincode: z.string().max(10) })
            .optional(),
          phone: z.string().max(32).nullable().optional(),
          specialty: z.string().max(500).nullable().optional(),
          turnAlertAhead: z.number().int().min(1).max(5).optional(),
          googleMapsUrl: optionalHttpUrl.nullable().optional(),
          googleReviewUrl: optionalHttpUrl.nullable().optional(),
          deskUpiVpa: z.string().max(320).nullable().optional(),
          webBookingHoldEnabled: z.boolean().optional(),
          webBookingHoldAmountInr: z.number().int().min(0).max(100_000).nullable().optional(),
          defaultWalkInPaymentStatus: z.enum(["free", "pending", "paid"]).optional(),
          gstin: z.string().max(15).nullable().optional(),
          legalName: z.string().max(120).nullable().optional(),
          invoicePrefix: z.string().max(12).nullable().optional(),
          gstRatePercent: z.number().min(0).max(28).nullable().optional(),
          operatingHours: z.string().max(200).nullable().optional(),
          clinicOpenTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
          clinicCloseTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
          clinicWeeklyHours: clinicWeeklyHoursSchema.optional(),
          clinicHolidays: clinicHolidaysSchema.optional(),
          facilities: z.string().max(500).nullable().optional(),
          careTools: z.array(z.enum(CARE_TOOLS)).max(10).nullable().optional(),
          emergencyPhone: z.string().max(32).nullable().optional(),
          whatsappDisplayPhone: z.string().max(32).nullable().optional(),
          whatsappPhoneNumberId: z.string().max(64).nullable().optional(),
          whatsappBusinessAccountId: z.string().max(64).nullable().optional(),
          logoUrl: optionalHttpUrl.nullable().optional(),
          bannerUrl: optionalHttpUrl.nullable().optional(),
          country: z.enum(["IN"]).optional(),
          currency: z.enum(["INR"]).optional(),
          currencySymbol: z.string().max(4).optional(),
          dateFormat: z.enum(["DD/MM/YYYY"]).optional(),
          timezone: timeZoneField.optional(),
          phoneCountryCode: z.string().regex(/^\+\d{1,4}$/).optional(),
          automation: automationPatchSchema.optional(),
        }).refine((body) => Object.keys(body).length > 0, "Choose a setting to update"),
        response: { 200: settingsResponseSchema },
      },
    },
    async (request) => controller.updateSettings(request.headers.authorization, request.body),
  );

  app.post(
    "/settings/hours-preview",
    {
      schema: {
        body: z.object({ clinicWeeklyHours: clinicWeeklyHoursSchema.optional(), clinicHolidays: clinicHolidaysSchema.optional() }),
        response: {
          200: z.object({
            visits: z.array(
              z.object({
                id: z.string(),
                patientName: z.string(),
                doctorName: z.string(),
                visitDate: z.string(),
                timeSlot: z.string().nullable(),
                dayClosed: z.boolean(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => controller.previewHours(request.headers.authorization, request.body),
  );

  // Optional: clinic's own Razorpay so online advances settle to their account (not ClinicTurn).
  app.put(
    "/settings/razorpay",
    {
      schema: {
        body: z.object({
          keyId: z.string().trim().min(8).max(64),
          /** Omit when already connected and only updating the webhook secret. */
          keySecret: z.string().trim().min(20).max(128).nullable().optional(),
          webhookSecret: z.string().trim().max(128).nullable().optional(),
        }),
        response: {
          200: z.object({
            connected: z.boolean(),
            keyId: z.string().nullable(),
            webhookConfigured: z.boolean(),
            webhookUrl: z.string(),
          }),
        },
      },
    },
    async (request) => controller.connectRazorpay(request.headers.authorization, request.body),
  );

  app.delete(
    "/settings/razorpay",
    {
      schema: {
        response: {
          200: z.object({
            connected: z.boolean(),
            keyId: z.string().nullable(),
            webhookConfigured: z.boolean(),
            webhookUrl: z.string(),
          }),
        },
      },
    },
    async (request) => controller.disconnectRazorpay(request.headers.authorization),
  );

  app.post(
    "/settings/plan-request",
    {
      schema: {
        body: z.object({ plan: z.enum(["solo", "starter", "pro", "enterprise"]) }),
        response: { 200: settingsResponseSchema },
      },
    },
    async (request) => controller.requestPlanChange(request.headers.authorization, request.body.plan),
  );

  app.post(
    "/settings/choose-plan",
    {
      schema: {
        body: z.object({ plan: z.enum(["solo", "starter", "pro", "enterprise"]) }),
        response: { 200: settingsResponseSchema },
      },
    },
    async (request) => controller.choosePlan(request.headers.authorization, request.body.plan),
  );

  // Pro / Enterprise: does ClinicTurn reach the clinic's own WhatsApp number? Checked against Meta before saving.
  const connection = createWhatsAppConnectionService();
  app.post(
    "/settings/whatsapp/check",
    {
      schema: {
        body: z.object({ phoneNumberId: z.string().max(40).optional(), businessAccountId: z.string().max(40).optional() }),
        response: {
          200: z.object({
            ok: z.boolean(),
            message: z.string(),
            displayPhone: z.string().nullable(),
            verifiedName: z.string().nullable(),
            nameStatus: z.string().nullable(),
            qualityRating: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => connection.check(await controller.actor(request.headers.authorization), request.body.phoneNumberId, request.body.businessAccountId),
  );
}
