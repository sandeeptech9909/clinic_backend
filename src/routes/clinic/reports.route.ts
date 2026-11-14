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
            busiestDay: z.object({ date: z.string(), visits: z.number() }).nullable(),
            doctors: z.array(z.object({ name: z.string(), seen: z.number() })),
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
