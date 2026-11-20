import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import { isoDateField } from "../../lib/validation.ts";
import {
  appointmentsResponseSchema,
  availableDaysResponseSchema,
  bookAppointmentBodySchema,
  bookAppointmentResponseSchema,
  dashboardOverviewResponseSchema,
  digitalRxSchema,
  nextResponseSchema,
  queueResponseSchema,
  savePrescriptionBodySchema,
  updateHoldBodySchema,
  updatePaymentBodySchema,
  updatePriorityBodySchema,
  updateVitalsBodySchema,
  vitalsSchema,
  walkInResponseSchema,
} from "../../schemas/clinic/queue.schema.ts";
import { createdResponseSchema, okResponseSchema, sentResponseSchema } from "../../schemas/common.schema.ts";
import type { createQueueController } from "../../controllers/clinic/queue.controller.ts";

type QueueController = ReturnType<typeof createQueueController>;
const dateField = isoDateField;

export function registerQueueRoutes(app: AppInstance, controller: QueueController) {
  app.get(
    "/dashboard/overview",
    {
      schema: {
        querystring: z.object({ date: dateField.optional() }),
        response: { 200: dashboardOverviewResponseSchema },
      },
    },
    async (request) => controller.dashboardOverview(request.headers.authorization, request.query.date),
  );

  app.get(
    "/queue",
    { schema: { querystring: z.object({ doctorId: z.string(), date: dateField }), response: { 200: queueResponseSchema } } },
    async (request) => controller.queue(request.headers.authorization, request.query.doctorId, request.query.date),
  );

  app.get(
    "/appointments",
    {
      schema: {
        querystring: z.object({
          doctorId: z.string().max(64).optional(),
          visitDate: dateField.optional(),
          fromDate: dateField.optional(),
          toDate: dateField.optional(),
        }),
        response: { 200: appointmentsResponseSchema },
      },
    },
    async (request) => controller.listAppointments(request.headers.authorization, request.query),
  );

  app.post(
    "/appointments",
    {
      schema: {
        body: bookAppointmentBodySchema,
        response: { 200: bookAppointmentResponseSchema },
      },
    },
    async (request) => controller.bookAppointment(request.headers.authorization, request.body),
  );

  app.get(
    "/doctors/:doctorId/available-days",
    {
      schema: {
        params: z.object({ doctorId: z.string() }),
        response: { 200: availableDaysResponseSchema },
      },
    },
    async (request) => controller.availableDoctorDays(request.headers.authorization, request.params.doctorId),
  );

  app.post(
    "/walk-ins",
    {
      schema: {
        body: z.object({
          doctorId: z.string(),
          name: z.string().max(120).optional(),
          firstName: z.string().max(60).optional(),
          lastName: z.string().max(60).optional(),
          gender: z.enum(["male", "female", "other"]).nullable().optional(),
          phone: z.string().min(8).max(32),
          patientId: z.string().max(64).nullable().optional(),
          forceNewPatient: z.boolean().optional(),
          age: z.number().int().min(0).max(130).nullable().optional(),
          guardianName: z.string().max(120).nullable().optional(),
          consent: z.boolean(),
          priority: z.enum(["normal", "high", "emergency"]).optional(),
          consultationFee: z.number().min(0).max(1_000_000).nullable().optional(),
          paymentStatus: z.enum(["paid", "pending", "free"]).optional(),
          paymentMode: z.enum(["cash", "upi", "card", "other"]).nullable().optional(),
          vitals: vitalsSchema.nullable().optional(),
        }),
        response: { 200: walkInResponseSchema },
      },
    },
    async (request) => controller.walkIn(request.headers.authorization, request.body),
  );

  app.patch(
    "/appointments/:appointmentId/status",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        body: z.object({ status: z.enum(["arrived", "in_consultation", "done", "no_show", "cancelled"]) }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.setStatus(request.headers.authorization, request.params.appointmentId, request.body.status),
  );

  // "You are next": asks a waiting patient on WhatsApp to come in now. Once per visit.
  app.post(
    "/appointments/:appointmentId/remind",
    { schema: { params: z.object({ appointmentId: z.string().max(64) }), response: { 200: z.object({ ok: z.literal(true), alreadySent: z.boolean() }) } } },
    async (request) => controller.remindNext(request.headers.authorization, request.params.appointmentId),
  );

  app.post(
    "/appointments/:appointmentId/cancel",
    { schema: { params: z.object({ appointmentId: z.string() }), response: { 200: okResponseSchema } } },
    async (request) => controller.cancelVisit(request.headers.authorization, request.params.appointmentId),
  );

  app.post(
    "/appointments/:appointmentId/reschedule",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        body: z.object({
          visitDate: dateField,
          timeSlot: z.string().max(40).nullable().optional(),
        }),
        response: { 200: createdResponseSchema },
      },
    },
    async (request) =>
      controller.rescheduleVisit(request.headers.authorization, request.params.appointmentId, request.body),
  );

  app.post(
    "/doctors/:doctorId/delay",
    {
      schema: {
        params: z.object({ doctorId: z.string() }),
        body: z.object({ minutes: z.number().int().min(0).max(180) }),
        response: { 200: sentResponseSchema },
      },
    },
    async (request) => controller.delay(request.headers.authorization, request.params.doctorId, request.body.minutes),
  );

  app.post(
    "/doctors/:doctorId/pause",
    {
      schema: {
        params: z.object({ doctorId: z.string() }),
        body: z.object({
          paused: z.boolean(),
          finishCurrent: z.boolean().optional(),
          note: z.string().max(80).nullable().optional(),
          /** How long until the doctor is back, told to the waiting patients; null: not sure. */
          backInMinutes: z.number().int().min(5).max(240).nullable().optional(),
        }),
        response: { 200: z.object({ ok: z.literal(true), paused: z.boolean(), told: z.number() }) },
      },
    },
    async (request) => controller.pauseQueue(request.headers.authorization, request.params.doctorId, request.body),
  );

  app.post(
    "/doctors/:doctorId/next",
    { schema: { params: z.object({ doctorId: z.string() }), response: { 200: nextResponseSchema } } },
    async (request) => controller.nextPatient(request.headers.authorization, request.params.doctorId),
  );

  app.post(
    "/appointments/:appointmentId/finish",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        body: z.object({
          followUpDays: z.number().int().positive().max(365).optional(),
          followUpDate: dateField.optional(),
          notes: z.string().max(1000).optional(),
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            appointmentId: z.string(),
            followUpDate: z.string().nullable(),
            nextAppointmentId: z.string().nullable(),
            nextTokenNo: z.number().nullable(),
            nextBooked: z.boolean(),
          }),
        },
      },
    },
    async (request) =>
      controller.finishWithFollowUp(request.headers.authorization, request.params.appointmentId, request.body),
  );

  app.post(
    "/appointments/:appointmentId/handoff",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        body: z.object({
          targetDoctorId: z.string().max(64),
          notes: z.string().max(1000).optional(),
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            targetDoctorName: z.string(),
            tokenNo: z.number(),
            appointmentId: z.string(),
          }),
        },
      },
    },
    async (request) =>
      controller.handoff(request.headers.authorization, request.params.appointmentId, request.body),
  );

  app.patch(
    "/appointments/:appointmentId/priority",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        body: updatePriorityBodySchema,
        response: { 200: z.object({ ok: z.literal(true), appointmentId: z.string(), priority: z.string() }) },
      },
    },
    async (request) =>
      controller.setPriority(request.headers.authorization, request.params.appointmentId, request.body.priority),
  );

  app.patch(
    "/appointments/:appointmentId/hold",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        body: updateHoldBodySchema,
        response: {
          200: z.object({
            ok: z.literal(true),
            appointmentId: z.string(),
            isHold: z.boolean(),
            holdReason: z.string().nullable(),
          }),
        },
      },
    },
    async (request) =>
      controller.setHold(request.headers.authorization, request.params.appointmentId, request.body),
  );

  app.patch(
    "/appointments/:appointmentId/vitals",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        body: updateVitalsBodySchema,
        response: {
          200: z.object({
            ok: z.literal(true),
            appointmentId: z.string(),
            vitals: vitalsSchema,
          }),
        },
      },
    },
    async (request) =>
      controller.setVitals(request.headers.authorization, request.params.appointmentId, request.body),
  );

  app.patch(
    "/appointments/:appointmentId/payment",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        body: updatePaymentBodySchema,
        response: {
          200: z.object({
            ok: z.literal(true),
            appointmentId: z.string(),
            payment: z.object({
              consultationFee: z.number().nullable().optional(),
              paymentStatus: z.string(),
              paymentMode: z.string().nullable().optional(),
            }),
          }),
        },
      },
    },
    async (request) =>
      controller.setPayment(request.headers.authorization, request.params.appointmentId, request.body),
  );

  app.post(
    "/appointments/:appointmentId/prescription",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        body: savePrescriptionBodySchema,
        response: {
          200: z.object({
            ok: z.literal(true),
            appointmentId: z.string(),
            rx: digitalRxSchema,
          }),
        },
      },
    },
    async (request) =>
      controller.savePrescription(request.headers.authorization, request.params.appointmentId, request.body),
  );
}
