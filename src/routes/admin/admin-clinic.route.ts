import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import { emailField, isoDateField, optionalHttpUrl, passwordField, timeZoneField } from "../../lib/validation.ts";
import {
  adminClinicResponseSchema,
  adminClinicsResponseSchema,
  adminDoctorsResponseSchema,
  adminStaffResponseSchema,
} from "../../schemas/admin/admin-clinic.schema.ts";
import {
  createdAccountResponseSchema,
  createdResponseSchema,
  okResponseSchema,
  resetStaffPasswordResponseSchema,
} from "../../schemas/common.schema.ts";
import type { createAdminClinicController } from "../../controllers/admin/admin-clinic.controller.ts";

type AdminClinicController = ReturnType<typeof createAdminClinicController>;

export function registerAdminClinicRoutes(app: AppInstance, controller: AdminClinicController) {
  const header = (authorization: string | undefined) => authorization;

  app.get("/admin/clinics", { schema: { response: { 200: adminClinicsResponseSchema } } }, async (request) =>
    controller.adminClinics(header(request.headers.authorization)),
  );

  app.get("/admin/doctors", { schema: { response: { 200: adminDoctorsResponseSchema } } }, async (request) =>
    controller.adminDoctors(header(request.headers.authorization)),
  );

  app.get("/admin/staff", { schema: { response: { 200: adminStaffResponseSchema } } }, async (request) =>
    controller.adminStaff(header(request.headers.authorization)),
  );

  app.post(
    "/admin/clinics",
    {
      schema: {
        body: z.object({
          clinicName: z.string().trim().min(2).max(120),
          slug: z.string().trim().min(2).max(40),
          address: z.string().max(300).nullable(),
          location: z
            .object({ addressLine: z.string().max(200), city: z.string().max(80), state: z.string().max(80), pincode: z.string().max(10) })
            .optional(),
          phone: z.string().max(32).nullable(),
          plan: z.enum(["solo", "starter", "pro", "enterprise"]).optional(),
          billingMonths: z.union([z.literal(1), z.literal(12)]).optional(),
          startProTrial: z.boolean().optional(),
          /** A dental lab (dental art): one plan, a 10-day trial, free months, or a paid period. */
          kind: z.enum(["clinic", "lab", "dental_lab"]).optional(),
          labAccess: z.enum(["trial", "free", "paid"]).optional(),
          freeMonths: z.number().int().min(1).max(36).optional(),
          gstin: z.string().max(15).nullable().optional(),
          upiId: z.string().max(120).nullable().optional(),
          status: z.enum(["active", "inactive", "suspended"]).optional(),
          statusReason: z.string().max(300).nullable().optional(),
          ownerName: z.string().trim().min(2).max(120),
          ownerEmail: emailField,
          googleMapsUrl: optionalHttpUrl.nullable().optional(),
          googleReviewUrl: optionalHttpUrl.nullable().optional(),
          operatingHours: z.string().max(200).nullable().optional(),
          facilities: z.string().max(500).nullable().optional(),
          emergencyPhone: z.string().max(32).nullable().optional(),
          whatsappChannelType: z.enum(["shared", "dedicated"]).optional(),
          whatsappPhoneNumberId: z.string().max(64).nullable().optional(),
          whatsappBusinessAccountId: z.string().max(64).nullable().optional(),
          whatsappDisplayPhone: z.string().max(32).nullable().optional(),
          country: z.enum(["IN"]).optional(),
          currency: z.enum(["INR"]).optional(),
          currencySymbol: z.string().max(4).optional(),
          dateFormat: z.enum(["DD/MM/YYYY"]).optional(),
          timezone: timeZoneField.optional(),
          phoneCountryCode: z.string().regex(/^\+\d{1,4}$/).optional(),
        }),
        response: {
          200: z.object({
            clinicId: z.string(),
            ownerId: z.string(),
            email: z.string(),
            inviteSent: z.literal(true),
            devInviteUrl: z.string().optional(),
          }),
        },
      },
    },
    async (request) => controller.createClinic(header(request.headers.authorization), request.body),
  );

  app.post(
    "/admin/clinics/:clinicId/resend-invite",
    {
      schema: {
        params: z.object({ clinicId: z.string().max(64) }),
        response: { 200: z.object({ ok: z.literal(true), email: z.string(), devInviteUrl: z.string().optional() }) },
      },
    },
    async (request) => controller.resendOwnerInvite(header(request.headers.authorization), request.params.clinicId),
  );

  app.post(
    "/admin/whatsapp/check-number",
    {
      schema: {
        body: z.object({ phoneNumberId: z.string().max(40), businessAccountId: z.string().max(40).optional() }),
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
    async (request) => controller.checkWhatsApp(header(request.headers.authorization), request.body),
  );

  app.get(
    "/admin/clinics/:clinicId",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        response: { 200: adminClinicResponseSchema },
      },
    },
    async (request) => controller.adminClinic(header(request.headers.authorization), request.params.clinicId),
  );

  app.patch(
    "/admin/clinics/:clinicId",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({
          name: z.string().trim().min(2).max(120),
          address: z.string().max(300).nullable(),
          location: z
            .object({ addressLine: z.string().max(200), city: z.string().max(80), state: z.string().max(80), pincode: z.string().max(10) })
            .optional(),
          phone: z.string().max(32).nullable(),
          turnAlertAhead: z.number().int().min(1).max(5),
          plan: z.enum(["solo", "starter", "pro", "enterprise"]).optional(),
          status: z.enum(["active", "inactive", "suspended"]).optional(),
          statusReason: z.string().max(300).nullable().optional(),
          billingMonths: z.union([z.literal(1), z.literal(12)]).optional(),
          googleMapsUrl: optionalHttpUrl.nullable().optional(),
          googleReviewUrl: optionalHttpUrl.nullable().optional(),
          operatingHours: z.string().max(200).nullable().optional(),
          facilities: z.string().max(500).nullable().optional(),
          emergencyPhone: z.string().max(32).nullable().optional(),
          whatsappChannelType: z.enum(["shared", "dedicated"]).optional(),
          whatsappPhoneNumberId: z.string().max(64).nullable().optional(),
          whatsappBusinessAccountId: z.string().max(64).nullable().optional(),
          whatsappDisplayPhone: z.string().max(32).nullable().optional(),
          country: z.enum(["IN"]).optional(),
          currency: z.enum(["INR"]).optional(),
          currencySymbol: z.string().max(4).optional(),
          dateFormat: z.enum(["DD/MM/YYYY"]).optional(),
          timezone: timeZoneField.optional(),
          phoneCountryCode: z.string().regex(/^\+\d{1,4}$/).optional(),
        }),
        response: { 200: adminClinicResponseSchema },
      },
    },
    async (request) => controller.adminUpdateClinic(header(request.headers.authorization), request.params.clinicId, request.body),
  );

  app.post(
    "/admin/clinics/:clinicId/plan-request/accept",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({
          billingMonths: z.union([z.literal(1), z.literal(12)]),
        }),
        response: { 200: adminClinicResponseSchema },
      },
    },
    async (request) =>
      controller.acceptPlanRequest(header(request.headers.authorization), request.params.clinicId, request.body.billingMonths),
  );

  app.post(
    "/admin/clinics/:clinicId/approve-plan",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({
          plan: z.enum(["solo", "starter", "pro", "enterprise"]),
          billingMonths: z.union([z.literal(1), z.literal(12)]),
        }),
        response: { 200: adminClinicResponseSchema },
      },
    },
    async (request) =>
      controller.approvePlan(header(request.headers.authorization), request.params.clinicId, request.body),
  );

  app.post(
    "/admin/clinics/:clinicId/approve",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        response: { 200: adminClinicResponseSchema },
      },
    },
    async (request) => controller.approveAccess(header(request.headers.authorization), request.params.clinicId),
  );

  app.post(
    "/admin/clinics/:clinicId/plan-request/decline",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        response: { 200: adminClinicResponseSchema },
      },
    },
    async (request) => controller.declinePlanRequest(header(request.headers.authorization), request.params.clinicId),
  );

  app.patch(
    "/admin/clinics/:clinicId/doctors/:doctorId",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), doctorId: z.string().uuid() }),
        body: z.object({
          name: z.string().trim().min(2).max(120),
          specialty: z.string().max(120).nullable(),
          avgConsultMinutes: z.number().int().min(1).max(60),
          isActive: z.boolean(),
          whatsappPhone: z.string().max(32).nullable().optional(),
          qualification: z.string().max(200).nullable().optional(),
          experienceYears: z.number().min(0).max(80).nullable().optional(),
          registrationNumber: z.string().max(64).nullable().optional(),
          consultationFee: z.number().min(0).max(1_000_000).nullable().optional(),
          followUpFee: z.number().min(0).max(1_000_000).nullable().optional(),
          roomNumber: z.string().max(32).nullable().optional(),
          bio: z.string().max(1000).nullable().optional(),
        }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) =>
      controller.adminUpdateDoctor(
        header(request.headers.authorization),
        request.params.clinicId,
        request.params.doctorId,
        request.body,
      ),
  );

  app.post(
    "/admin/clinics/:clinicId/doctors",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({
          name: z.string().trim().min(2).max(120),
          email: z.string().max(254).pipe(z.email()).nullable().optional(),
          specialty: z.string().max(120).nullable(),
          avgConsultMinutes: z.number().int().min(1).max(60),
          whatsappPhone: z.string().max(32).nullable().optional(),
          qualification: z.string().max(200).nullable().optional(),
          experienceYears: z.number().min(0).max(80).nullable().optional(),
          registrationNumber: z.string().max(64).nullable().optional(),
          consultationFee: z.number().min(0).max(1_000_000).nullable().optional(),
          followUpFee: z.number().min(0).max(1_000_000).nullable().optional(),
          roomNumber: z.string().max(32).nullable().optional(),
          bio: z.string().max(1000).nullable().optional(),
        }),
        response: {
          200: createdResponseSchema.extend({
            loginEmail: z.string().optional(),
            passwordSent: z.boolean().optional(),
            temporaryPassword: z.string().optional(),
          }),
        },
      },
    },
    async (request) =>
      controller.adminCreateDoctor(header(request.headers.authorization), request.params.clinicId, request.body),
  );

  app.put(
    "/admin/clinics/:clinicId/doctors/:doctorId/schedules",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), doctorId: z.string().uuid() }),
        body: z.object({
          rows: z
            .array(
              z.object({
                weekday: z.number().int().min(0).max(6),
                startTime: z
                  .string()
                  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, "Use HH:MM")
                  .transform((value) => value.slice(0, 5)),
                endTime: z
                  .string()
                  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, "Use HH:MM")
                  .transform((value) => value.slice(0, 5)),
                maxTokens: z.number().int().min(1).max(500),
              }),
            )
            .max(50),
        }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) =>
      controller.adminSaveDoctorSchedule(
        header(request.headers.authorization),
        request.params.clinicId,
        request.params.doctorId,
        request.body.rows,
      ),
  );

  app.post(
    "/admin/clinics/:clinicId/doctors/:doctorId/leaves",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), doctorId: z.string().uuid() }),
        body: z.object({
          leaveDate: isoDateField,
          reason: z.string().max(200).nullable(),
        }),
        response: { 200: createdResponseSchema },
      },
    },
    async (request) =>
      controller.adminAddDoctorLeave(
        header(request.headers.authorization),
        request.params.clinicId,
        request.params.doctorId,
        request.body,
      ),
  );

  app.delete(
    "/admin/clinics/:clinicId/doctors/:doctorId/leaves/:leaveDate",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), doctorId: z.string().uuid(), leaveDate: z.string() }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) =>
      controller.adminDeleteDoctorLeave(
        header(request.headers.authorization),
        request.params.clinicId,
        request.params.doctorId,
        request.params.leaveDate,
      ),
  );

  app.post(
    "/admin/clinics/:clinicId/staff",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({
          name: z.string().trim().min(2).max(120),
          email: emailField,
          password: passwordField,
          role: z.enum(["owner", "receptionist", "doctor"]),
          specialty: z.string().max(120).nullable(),
          whatsappPhone: z.string().max(32).nullable().optional(),
          qualification: z.string().max(200).nullable().optional(),
          experienceYears: z.number().min(0).max(80).nullable().optional(),
          registrationNumber: z.string().max(64).nullable().optional(),
          consultationFee: z.number().min(0).max(1_000_000).nullable().optional(),
          followUpFee: z.number().min(0).max(1_000_000).nullable().optional(),
          roomNumber: z.string().max(32).nullable().optional(),
          bio: z.string().max(1000).nullable().optional(),
        }),
        response: { 200: createdAccountResponseSchema },
      },
    },
    async (request) => controller.adminCreateStaff(header(request.headers.authorization), request.params.clinicId, request.body),
  );

  app.post(
    "/admin/clinics/:clinicId/archive",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({ reason: z.string().max(300).optional() }),
        response: { 200: adminClinicResponseSchema },
      },
    },
    async (request) => controller.archiveClinic(header(request.headers.authorization), request.params.clinicId, request.body.reason ?? ""),
  );

  app.post(
    "/admin/clinics/:clinicId/restore",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        response: { 200: adminClinicResponseSchema },
      },
    },
    async (request) => controller.restoreClinic(header(request.headers.authorization), request.params.clinicId),
  );

  app.delete(
    "/admin/clinics/:clinicId",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({ confirmName: z.string().min(2).max(120) }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) =>
      controller.destroyClinic(header(request.headers.authorization), request.params.clinicId, request.body.confirmName),
  );

  app.post(
    "/admin/clinics/:clinicId/doctors/:doctorId/archive",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), doctorId: z.string().uuid() }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.archiveDoctor(header(request.headers.authorization), request.params.clinicId, request.params.doctorId),
  );

  app.post(
    "/admin/clinics/:clinicId/doctors/:doctorId/restore",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), doctorId: z.string().uuid() }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.restoreDoctor(header(request.headers.authorization), request.params.clinicId, request.params.doctorId),
  );

  app.delete(
    "/admin/clinics/:clinicId/doctors/:doctorId",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), doctorId: z.string().uuid() }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.destroyDoctor(header(request.headers.authorization), request.params.clinicId, request.params.doctorId),
  );

  app.post(
    "/admin/clinics/:clinicId/staff/:staffId/archive",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), staffId: z.string().uuid() }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.archiveStaff(header(request.headers.authorization), request.params.clinicId, request.params.staffId),
  );

  app.post(
    "/admin/clinics/:clinicId/staff/:staffId/restore",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), staffId: z.string().uuid() }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.restoreStaff(header(request.headers.authorization), request.params.clinicId, request.params.staffId),
  );

  app.post(
    "/admin/clinics/:clinicId/staff/:staffId/reset-password",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), staffId: z.string().uuid() }),
        response: { 200: resetStaffPasswordResponseSchema },
      },
    },
    async (request) =>
      controller.resetStaffPassword(header(request.headers.authorization), request.params.clinicId, request.params.staffId),
  );

  app.delete(
    "/admin/clinics/:clinicId/staff/:staffId",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), staffId: z.string().uuid() }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.destroyStaff(header(request.headers.authorization), request.params.clinicId, request.params.staffId),
  );
}
