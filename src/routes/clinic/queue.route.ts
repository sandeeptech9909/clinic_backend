import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import { isoDateField } from "../../lib/validation.ts";
import {
  visitHistoryQuerySchema,
  visitHistoryResponseSchema,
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

  app.get(
    "/appointments/history",
    { schema: { querystring: visitHistoryQuerySchema, response: { 200: visitHistoryResponseSchema } } },
    async (request) => {
      const { fromDate, toDate, doctorId, status, source, payment, q, page, pageSize } = request.query;
      return controller.visitHistory(request.headers.authorization, { fromDate, toDate, doctorId, status, source, payment, q, page, pageSize });
    },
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

  app.get(
    "/doctors/:doctorId/slots",
    {
      schema: {
        params: z.object({ doctorId: z.string() }),
        querystring: z.object({ date: dateField }),
        response: { 200: z.array(z.object({ slot: z.string(), start: z.string(), free: z.boolean() })) },
      },
    },
    async (request) => controller.doctorSlots(request.headers.authorization, request.params.doctorId, request.query.date),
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
          address: z.string().trim().max(240).nullable().optional(),
          guardianName: z.string().max(120).nullable().optional(),
          birthDate: isoDateField.nullable().optional(),
          consent: z.boolean(),
          priority: z.enum(["normal", "high", "emergency"]).optional(),
          consultationFee: z.number().min(0).max(1_000_000).nullable().optional(),
          paymentStatus: z.enum(["paid", "pending", "free"]).optional(),
          paymentMode: z.enum(["cash", "upi", "card", "other"]).nullable().optional(),
          vitals: vitalsSchema.nullable().optional(),
          seeNow: z.boolean().optional(),
          /** A walk-in who will come back: a free time later today instead of a place in the line. */
          timeSlot: z.string().max(40).nullable().optional(),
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
        body: z.object({ expectedStatus: z.literal("booked").optional(), status: z.enum(["arrived", "in_consultation", "done", "no_show", "cancelled"]) }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => controller.setStatus(request.headers.authorization, request.params.appointmentId, request.body.status, request.body.expectedStatus),
  );

  // "You are next": asks a waiting patient on WhatsApp to come in now. Once per visit.
  app.post(
    "/appointments/:appointmentId/remind",
    { schema: { params: z.object({ appointmentId: z.string().max(64) }), response: { 200: z.object({ ok: z.literal(true), alreadySent: z.boolean() }) } } },
    async (request) => controller.remindNext(request.headers.authorization, request.params.appointmentId),
  );

  // Due fee: WhatsApp pay reminder (Razorpay / UPI / pay at desk). Once per visit.
  app.post(
    "/appointments/:appointmentId/remind-payment",
    {
      schema: {
        params: z.object({ appointmentId: z.string().max(64) }),
        response: {
          200: z.object({
            ok: z.literal(true),
            alreadySent: z.boolean(),
            delivery: z.enum(["sent", "queued", "failed"]).optional(),
            failReason: z.string().nullable().optional(),
          }),
        },
      },
    },
    async (request) => controller.remindPayment(request.headers.authorization, request.params.appointmentId),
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
          timeSlot: z.string().max(40).nullable().default(null),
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

  app.post(
    "/doctors/:doctorId/today/handoff",
    {
      schema: {
        params: z.object({ doctorId: z.string().max(64) }),
        body: z.object({ targetDoctorId: z.string().max(64) }),
        response: {
          200: z.object({
            ok: z.literal(true),
            moved: z.number(),
            targetDoctorName: z.string(),
            left: z.array(z.object({ tokenNo: z.number(), patientName: z.string(), reason: z.string() })),
          }),
        },
      },
    },
    async (request) =>
      controller.handoffDay(request.headers.authorization, request.params.doctorId, request.body.targetDoctorId),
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

  app.patch(
    "/appointments/:appointmentId/billing-lines",
    {
      schema: {
        params: z.object({ appointmentId: z.string().max(64) }),
        body: z.object({
          lines: z
            .array(
              z.object({
                kind: z.enum(["consultation", "procedure", "addon", "other"]).optional(),
                description: z.string().min(1).max(80),
                amountInr: z.number().min(0).max(10_000_000),
              }),
            )
            .max(20),
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            appointmentId: z.string(),
            billingLines: z.array(
              z.object({
                id: z.string(),
                kind: z.enum(["consultation", "procedure", "addon", "other"]),
                description: z.string(),
                amountInr: z.number(),
              }),
            ),
            consultationFee: z.number(),
          }),
        },
      },
    },
    async (request) =>
      controller.setBillingLines(request.headers.authorization, request.params.appointmentId, request.body.lines),
  );

  app.get(
    "/appointments/:appointmentId/invoice.pdf",
    { schema: { params: z.object({ appointmentId: z.string().max(64) }) } },
    async (request, reply) => {
      const { pdf, fileName } = await controller.invoicePdf(request.headers.authorization, request.params.appointmentId);
      reply.header("Content-Type", "application/pdf");
      reply.header("Content-Disposition", `inline; filename="${fileName.replace(/"/g, "")}"`);
      reply.header("Cache-Control", "private, no-store");
      return reply.send(pdf);
    },
  );

  app.get(
    "/appointments/:appointmentId/credit-note.pdf",
    { schema: { params: z.object({ appointmentId: z.string().max(64) }) } },
    async (request, reply) => {
      const { pdf, fileName } = await controller.creditNotePdf(
        request.headers.authorization,
        request.params.appointmentId,
      );
      reply.header("Content-Type", "application/pdf");
      reply.header("Content-Disposition", `inline; filename="${fileName.replace(/"/g, "")}"`);
      reply.header("Cache-Control", "private, no-store");
      return reply.send(pdf);
    },
  );

  app.post(
    "/appointments/:appointmentId/send-receipt",
    {
      schema: {
        params: z.object({ appointmentId: z.string().max(64) }),
        response: {
          200: z.object({
            ok: z.literal(true),
            alreadySent: z.boolean(),
            delivery: z.enum(["sent", "queued", "failed"]),
            failReason: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => controller.sendReceipt(request.headers.authorization, request.params.appointmentId),
  );

  app.get(
    "/dashboard/day-close",
    {
      schema: {
        querystring: z.object({ date: dateField.optional() }),
        response: {
          200: z.object({
            date: z.string(),
            collected: z.number(),
            modes: z.object({
              cash: z.number(),
              upi: z.number(),
              card: z.number(),
              online: z.number(),
              other: z.number(),
            }),
            pending: z.object({ count: z.number(), amount: z.number() }),
            advance: z.number(),
            refundOnline: z.number(),
            refundDesk: z.number(),
            refundOnlineOpen: z.number(),
            refundDeskOpen: z.number(),
            visits: z.number(),
            deskTotal: z.number(),
            onlineTotal: z.number(),
            expectedCash: z.number(),
            expenses: z.array(
              z.object({
                id: z.string(),
                label: z.string(),
                amountInr: z.number(),
                mode: z.enum(["cash", "upi", "other"]),
                note: z.string().nullable(),
                createdAt: z.string(),
                createdBy: z.string(),
              }),
            ),
            expensesTotalInr: z.number(),
            netExpectedCash: z.number(),
            overpayOpen: z.number(),
            closed: z
              .object({
                id: z.string(),
                note: z.string().nullable(),
                cashCountedInr: z.number().nullable(),
                expectedCash: z.number(),
                deskTotal: z.number(),
                onlineTotal: z.number(),
                pendingAmount: z.number(),
                closedAt: z.string(),
              })
              .nullable(),
          }),
        },
      },
    },
    async (request) => controller.dayCloseSummary(request.headers.authorization, request.query.date),
  );

  app.post(
    "/dashboard/day-close",
    {
      schema: {
        body: z.object({
          date: dateField.optional(),
          note: z.string().max(500).nullable().optional(),
          cashCountedInr: z.number().min(0).max(10_000_000).nullable().optional(),
        }),
      },
    },
    async (request) => controller.closeDay(request.headers.authorization, request.body),
  );

  app.get(
    "/dashboard/refunds",
    {
      schema: {
        querystring: z.object({ date: dateField.optional() }),
        response: {
          200: z.object({
            date: z.string(),
            openOnline: z.number(),
            openDesk: z.number(),
            items: z.array(
              z.object({
                id: z.string(),
                tokenNo: z.number(),
                patientName: z.string(),
                doctorName: z.string(),
                status: z.enum(["cancelled", "no_show"]),
                onlineInr: z.number(),
                deskInr: z.number(),
                amountInr: z.number(),
                refundOutsideAt: z.string().nullable(),
                refundOutsideNote: z.string().nullable(),
                creditNoteDocumentId: z.string().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => controller.refundRiskList(request.headers.authorization, request.query.date),
  );

  app.post(
    "/appointments/:appointmentId/refund-outside",
    {
      schema: {
        params: z.object({ appointmentId: z.string().max(64) }),
        body: z.object({
          done: z.boolean(),
          note: z.string().max(200).nullable().optional(),
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            appointmentId: z.string(),
            refundOutsideAt: z.string().nullable(),
            refundOutsideNote: z.string().nullable(),
            creditNoteDocumentId: z.string().nullable(),
            creditNoteNo: z.string().nullable(),
          }),
        },
      },
    },
    async (request) =>
      controller.setRefundOutside(request.headers.authorization, request.params.appointmentId, request.body),
  );

  app.get(
    "/dashboard/overpays",
    {
      schema: {
        querystring: z.object({ date: dateField.optional() }),
        response: {
          200: z.object({
            date: z.string(),
            openTotal: z.number(),
            items: z.array(
              z.object({
                id: z.string(),
                tokenNo: z.number(),
                patientName: z.string(),
                doctorName: z.string(),
                amountInr: z.number(),
                overpayOpenAt: z.string().nullable(),
                overpayClearedAt: z.string().nullable(),
                overpayClearedNote: z.string().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => controller.overpayRiskList(request.headers.authorization, request.query.date),
  );

  app.post(
    "/appointments/:appointmentId/overpay-cleared",
    {
      schema: {
        params: z.object({ appointmentId: z.string().max(64) }),
        body: z.object({
          done: z.boolean(),
          note: z.string().max(200).nullable().optional(),
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            appointmentId: z.string(),
            overpayClearedAt: z.string().nullable(),
            overpayClearedNote: z.string().nullable(),
          }),
        },
      },
    },
    async (request) =>
      controller.setOverpayCleared(request.headers.authorization, request.params.appointmentId, request.body),
  );

  app.post(
    "/dashboard/day-expense",
    {
      schema: {
        body: z.object({
          date: dateField.optional(),
          label: z.string().min(2).max(80),
          amountInr: z.number().positive().max(10_000_000),
          mode: z.enum(["cash", "upi", "other"]).optional(),
          note: z.string().max(200).nullable().optional(),
        }),
      },
    },
    async (request) => controller.addDayExpense(request.headers.authorization, request.body),
  );

  app.post(
    "/dashboard/day-expense/remove",
    {
      schema: {
        body: z.object({
          date: dateField.optional(),
          expenseId: z.string().min(1).max(64),
        }),
      },
    },
    async (request) => controller.removeDayExpense(request.headers.authorization, request.body),
  );

  app.get(
    "/dashboard/due-aging",
    {
      schema: {
        response: {
          200: z.object({
            asOf: z.string(),
            count: z.number(),
            amountInr: z.number(),
            buckets: z.object({
              d0: z.number(),
              d1to7: z.number(),
              d8to30: z.number(),
              d31plus: z.number(),
            }),
            items: z.array(
              z.object({
                id: z.string(),
                visitDate: z.string(),
                daysPastDue: z.number(),
                tokenNo: z.number(),
                patientName: z.string(),
                doctorName: z.string(),
                status: z.string(),
                dueInr: z.number(),
                reminderSent: z.boolean(),
                canRemind: z.boolean(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => controller.dueAgingList(request.headers.authorization),
  );

  app.get(
    "/dashboard/patient-dues",
    {
      schema: {
        response: {
          200: z.object({
            asOf: z.string(),
            count: z.number(),
            amountInr: z.number(),
            patients: z.array(
              z.object({
                patientId: z.string(),
                patientName: z.string(),
                dueInr: z.number(),
                openVisits: z.number(),
                oldestVisitDate: z.string(),
                newestVisitDate: z.string(),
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
              }),
            ),
          }),
        },
      },
    },
    async (request) => controller.patientDuesList(request.headers.authorization),
  );

  app.get(
    "/dashboard/settlement.pdf",
    { schema: { querystring: z.object({ date: dateField.optional() }) } },
    async (request, reply) => {
      const { pdf, fileName } = await controller.settlementPdf(
        request.headers.authorization,
        request.query.date,
      );
      reply.header("Content-Type", "application/pdf");
      reply.header("Content-Disposition", `inline; filename="${fileName.replace(/"/g, "")}"`);
      reply.header("Cache-Control", "private, no-store");
      return reply.send(pdf);
    },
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
