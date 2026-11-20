import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import type { createReportService } from "../../services/clinic/report.service.ts";
import type { AppInstance } from "../types.ts";

const range = z.object({ from: z.string().max(10), to: z.string().max(10) });

/** Enterprise reports: a summary for any range, and every visit as CSV. */
export function registerReportRoutes(
  app: AppInstance,
  reports: ReturnType<typeof createReportService>,
  actor: (header: string | undefined) => Promise<StaffRecord>,
) {
  app.get(
    "/reports/summary",
    {
      schema: {
        querystring: range,
        response: {
          200: z.object({
            total: z.number(),
            done: z.number(),
            noShow: z.number(),
            cancelled: z.number(),
            whatsapp: z.number(),
            walkIns: z.number(),
            collected: z.number(),
            newPatients: z.number(),
            web: z.number(),
            returningPatients: z.number(),
            busiestDay: z.object({ date: z.string(), visits: z.number() }).nullable(),
            doctors: z.array(z.object({ name: z.string(), seen: z.number(), collected: z.number(), visits: z.number() })),
            days: z.array(z.object({ date: z.string(), visits: z.number(), done: z.number(), collected: z.number() })),
            paymentModes: z.object({ cash: z.number(), upi: z.number(), card: z.number(), other: z.number() }),
            pending: z.object({ count: z.number(), amount: z.number() }),
            peakHours: z.array(z.object({ hour: z.number(), arrivals: z.number() })),
            avgWaitMinutes: z.number().nullable(),
            avgConsultMinutes: z.number().nullable(),
          }),
        },
      },
    },
    async (request) => reports.summary(await actor(request.headers.authorization), request.query.from, request.query.to),
  );

  app.get("/reports/visits.csv", { schema: { querystring: range } }, async (request, reply) => {
    const result = await reports.visitsCsv(await actor(request.headers.authorization), request.query.from, request.query.to);
    reply.header("Content-Type", "text/csv; charset=utf-8");
    reply.header("Content-Disposition", `attachment; filename="${result.filename}"`);
    return reply.send(result.csv);
  });

  app.get("/reports/invoices.csv", { schema: { querystring: range } }, async (request, reply) => {
    const result = await reports.invoicesCsv(
      await actor(request.headers.authorization),
      request.query.from,
      request.query.to,
    );
    reply.header("Content-Type", "text/csv; charset=utf-8");
    reply.header("Content-Disposition", `attachment; filename="${result.filename}"`);
    return reply.send(result.csv);
  });

  app.get(
    "/reports/doctor-payouts",
    {
      schema: {
        querystring: range,
        response: {
          200: z.object({
            from: z.string(),
            to: z.string(),
            doctors: z.array(
              z.object({
                doctorId: z.string(),
                doctorName: z.string(),
                sharePercent: z.number().nullable(),
                grossInr: z.number(),
                doctorShareInr: z.number(),
                alreadyPaidInr: z.number(),
                balanceInr: z.number(),
              }),
            ),
            history: z.array(
              z.object({
                id: z.string(),
                doctorId: z.string(),
                doctorName: z.string(),
                fromDate: z.string(),
                toDate: z.string(),
                grossInr: z.number(),
                sharePercent: z.number(),
                doctorShareInr: z.number(),
                amountPaidInr: z.number(),
                note: z.string().nullable(),
                paidAt: z.string(),
              }),
            ),
            totals: z.object({
              grossInr: z.number(),
              doctorShareInr: z.number(),
              alreadyPaidInr: z.number(),
              balanceInr: z.number(),
            }),
          }),
        },
      },
    },
    async (request) =>
      reports.doctorPayouts(await actor(request.headers.authorization), request.query.from, request.query.to),
  );

  app.post(
    "/reports/doctor-payouts/mark-paid",
    {
      schema: {
        body: z.object({
          doctorId: z.string().min(1).max(64),
          from: z.string().max(10),
          to: z.string().max(10),
          amountInr: z.number().positive().max(10_000_000).nullable().optional(),
          note: z.string().max(200).nullable().optional(),
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            payout: z
              .object({
                id: z.string(),
                doctorId: z.string(),
                fromDate: z.string(),
                toDate: z.string(),
                amountPaidInr: z.number(),
                paidAt: z.string(),
              })
              .nullable(),
          }),
        },
      },
    },
    async (request) => {
      const result = await reports.markDoctorPayoutPaid(await actor(request.headers.authorization), request.body);
      return {
        ok: true as const,
        payout: result.payout
          ? {
              id: result.payout.id,
              doctorId: result.payout.doctorId,
              fromDate: result.payout.fromDate,
              toDate: result.payout.toDate,
              amountPaidInr: result.payout.amountPaidInr,
              paidAt: result.payout.paidAt,
            }
          : null,
      };
    },
  );
}
