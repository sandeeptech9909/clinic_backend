import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import { isoDateField, optionalHttpUrl } from "../../lib/validation.ts";
import { doctorsResponseSchema } from "../../schemas/clinic/doctor.schema.ts";
import { okResponseSchema, sentResponseSchema } from "../../schemas/common.schema.ts";
import type { createDoctorController } from "../../controllers/clinic/doctor.controller.ts";

type DoctorController = ReturnType<typeof createDoctorController>;
const dateField = isoDateField;

export function registerDoctorRoutes(app: AppInstance, controller: DoctorController) {
  app.get("/doctors", { schema: { response: { 200: doctorsResponseSchema } } }, async (request) =>
    controller.listDoctors(request.headers.authorization),
  );

  app.post(
    "/doctors/enforce-plan-seats",
    {
      schema: {
        body: z.object({
          keepActiveIds: z.array(z.string().min(1).max(64)).min(1).max(100),
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            activeCount: z.number(),
            maxDoctors: z.number(),
            plan: z.string(),
            compliance: z
              .object({
                plan: z.string(),
                whatsappChannelType: z.enum(["shared", "dedicated"]),
                clearedDedicatedWhatsApp: z.boolean(),
                clearedGoogleReview: z.boolean(),
                clearedDoctorLines: z.number(),
                activeDoctors: z.number(),
                maxDoctors: z.number(),
                seatsExceeded: z.boolean(),
              })
              .optional(),
          }),
        },
      },
    },
    async (request) => controller.enforcePlanSeats(request.headers.authorization, request.body),
  );

  app.post(
    "/doctors",
    {
      schema: {
        body: z
          .object({
          name: z.string().trim().min(2).max(120),
          // The doctor's own login email; left out when the owner adds themself (`self`).
          email: z.string().max(254).pipe(z.email()).nullable().optional(),
          self: z.boolean().optional(),
          specialty: z.string().max(120).nullable(),
          avgConsultMinutes: z.number().int().min(1).max(240),
          whatsappPhone: z.string().max(32).nullable().optional(),
          qualification: z.string().max(200).nullable().optional(),
          experienceYears: z.number().min(0).max(80).nullable().optional(),
          registrationNumber: z.string().max(64).nullable().optional(),
          consultationFee: z.number().min(0).max(1_000_000).nullable().optional(),
          followUpFee: z.number().min(0).max(1_000_000).nullable().optional(),
          roomNumber: z.string().max(32).nullable().optional(),
          bio: z.string().max(1000).nullable().optional(),
          photoUrl: optionalHttpUrl.nullable().optional(),
          })
          .refine((body) => body.self === true || Boolean(body.email), { message: "Enter the doctor's email", path: ["email"] }),
        response: {
          200: z.object({
            id: z.string(),
            loginEmail: z.string(),
            passwordSent: z.boolean(),
            // Null when the owner added themself: no new login, so no password.
            temporaryPassword: z.string().min(1).nullable(),
          }),
        },
      },
    },
    async (request) => controller.createDoctor(request.headers.authorization, request.body),
  );

  app.patch(
    "/doctors/:doctorId",
    {
      schema: {
        params: z.object({ doctorId: z.string().max(64) }),
        body: z.object({
          name: z.string().trim().min(2).max(120),
          specialty: z.string().max(120).nullable(),
          avgConsultMinutes: z.number().int().min(1).max(240),
          isActive: z.boolean(),
          whatsappPhone: z.string().max(32).nullable().optional(),
          qualification: z.string().max(200).nullable().optional(),
          experienceYears: z.number().min(0).max(80).nullable().optional(),
          registrationNumber: z.string().max(64).nullable().optional(),
          consultationFee: z.number().min(0).max(1_000_000).nullable().optional(),
          followUpFee: z.number().min(0).max(1_000_000).nullable().optional(),
          payoutSharePercent: z.number().min(0).max(100).nullable().optional(),
          roomNumber: z.string().max(32).nullable().optional(),
          bio: z.string().max(1000).nullable().optional(),
          photoUrl: optionalHttpUrl.nullable().optional(),
        }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.updateDoctor(request.headers.authorization, request.params.doctorId, request.body),
  );

  app.patch(
    "/doctors/:doctorId/duty",
    {
      schema: {
        params: z.object({ doctorId: z.string().max(64) }),
        body: z.object({ onDuty: z.boolean() }),
        response: { 200: z.object({ ok: z.literal(true), onDuty: z.boolean() }) },
      },
    },
    async (request) => controller.setDuty(request.headers.authorization, request.params.doctorId, request.body.onDuty),
  );

  app.put(
    "/doctors/:doctorId/schedules",
    {
      schema: {
        params: z.object({ doctorId: z.string().max(64) }),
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
        response: {
          200: okResponseSchema.extend({ patientsTold: z.number(), outsideHours: z.number(), otherBranch: z.string().nullable() }),
        },
      },
    },
    async (request) => controller.saveSchedule(request.headers.authorization, request.params.doctorId, request.body.rows),
  );

  app.post(
    "/doctors/:doctorId/leaves",
    {
      schema: {
        params: z.object({ doctorId: z.string().max(64) }),
        body: z.object({ leaveDate: dateField, reason: z.string().max(200).nullable() }),
        response: { 200: sentResponseSchema },
      },
    },
    async (request) =>
      controller.addLeave(request.headers.authorization, request.params.doctorId, request.body.leaveDate, request.body.reason),
  );

  app.get(
    "/doctors/:doctorId/leaves/impact",
    {
      schema: {
        params: z.object({ doctorId: z.string().max(64) }),
        querystring: z.object({ dates: z.string().max(60 * 11) }),
        response: {
          200: z.object({
            today: z.string(),
            days: z.array(
              z.object({
                date: z.string(),
                visits: z.array(z.object({ id: z.string(), tokenNo: z.number(), patientName: z.string(), status: z.string() })),
              }),
            ),
            takers: z.array(z.object({ id: z.string(), name: z.string(), free: z.number() })),
          }),
        },
      },
    },
    async (request) =>
      controller.leaveImpact(request.headers.authorization, request.params.doctorId, request.query.dates.split(",").filter(Boolean)),
  );

  app.post(
    "/doctors/:doctorId/leaves/batch",
    {
      schema: {
        params: z.object({ doctorId: z.string().max(64) }),
        body: z.object({ leaveDates: z.array(dateField).min(1).max(60), reason: z.string().max(200).nullable() }),
        response: { 200: z.object({ sent: z.number(), added: z.number(), skipped: z.number(), inClinic: z.number() }) },
      },
    },
    async (request) =>
      controller.addLeaves(request.headers.authorization, request.params.doctorId, request.body.leaveDates, request.body.reason),
  );

  app.delete(
    "/doctors/:doctorId/leaves/:leaveDate",
    {
      schema: {
        params: z.object({ doctorId: z.string().max(64), leaveDate: dateField }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) =>
      controller.deleteLeave(request.headers.authorization, request.params.doctorId, request.params.leaveDate),
  );

  app.delete(
    "/doctors/:doctorId",
    {
      schema: {
        params: z.object({ doctorId: z.string().max(64) }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.deleteDoctor(request.headers.authorization, request.params.doctorId),
  );
}
