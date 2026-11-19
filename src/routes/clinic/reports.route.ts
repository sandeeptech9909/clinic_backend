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
}
