import { z } from "zod/v4";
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
          name: z.string().trim().min(2).max(120),
          address: z.string().max(300).nullable(),
          location: z
            .object({ addressLine: z.string().max(200), city: z.string().max(80), state: z.string().max(80), pincode: z.string().max(10) })
            .optional(),
          phone: z.string().max(32).nullable(),
          specialty: z.string().max(500).nullable().optional(),
          turnAlertAhead: z.number().int().min(1).max(5),
          googleMapsUrl: optionalHttpUrl.nullable().optional(),
          googleReviewUrl: optionalHttpUrl.nullable().optional(),
          deskUpiVpa: z.string().max(320).nullable().optional(),
          defaultWalkInPaymentStatus: z.enum(["free", "pending", "paid"]).optional(),
          operatingHours: z.string().max(200).nullable().optional(),
          clinicOpenTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
          clinicCloseTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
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
            .optional(),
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
            .optional(),
          facilities: z.string().max(500).nullable().optional(),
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
        }),
        response: { 200: settingsResponseSchema },
      },
    },
    async (request) => controller.updateSettings(request.headers.authorization, request.body),
  );

  app.post(
    "/settings/plan-request",
    {
      schema: {
        body: z.object({ plan: z.enum(["starter", "pro", "enterprise"]) }),
        response: { 200: settingsResponseSchema },
      },
    },
    async (request) => controller.requestPlanChange(request.headers.authorization, request.body.plan),
  );

  app.post(
    "/settings/choose-plan",
    {
      schema: {
        body: z.object({ plan: z.enum(["starter", "pro", "enterprise"]) }),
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
