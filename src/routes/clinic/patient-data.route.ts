import { Readable } from "node:stream";
import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { MAX_FILE_IMPORT_ROWS, type createPatientDataService } from "../../services/clinic/patient-data.service.ts";
import type { AppInstance } from "../types.ts";

type ActorFn = (header: string | undefined) => Promise<StaffRecord>;
type DataService = ReturnType<typeof createPatientDataService>;

const text = (max: number) => z.string().max(max).optional();
const rowSchema = z.object({
  name: text(300),
  lastName: text(200),
  phone: text(200),
  gender: text(60),
  age: text(60),
  birthDate: text(60),
  guardianName: text(300),
  address: text(1000),
  bloodGroup: text(60),
  allergies: text(1000),
  conditions: text(1000),
  lastVisit: text(60),
  note: text(2000),
});

/** Patients out (one history as PDF, everyone as CSV) and in (the clinic's own Excel or CSV list). */
export function registerPatientDataRoutes(app: AppInstance, service: DataService, actor: ActorFn) {
  const exporting = async (header: string | undefined) => {
    const staff = await actor(header);
    await assertRateLimit(`patient-export:${staff.id}`, 60, 60 * 60_000);
    return staff;
  };

  app.get("/patients/:patientId/history.pdf", { schema: { params: z.object({ patientId: z.string().max(64) }) } }, async (request, reply) => {
    const { pdf, filename } = await service.historyPdf(await exporting(request.headers.authorization), request.params.patientId);
    reply.header("Content-Type", "application/pdf");
    reply.header("Content-Disposition", `inline; filename="${filename}"`);
    reply.header("Cache-Control", "private, no-store");
    return reply.send(pdf);
  });

  for (const [path, kind] of [["/patients/export/list.csv", "patientsCsv"], ["/patients/export/history.csv", "historyCsv"]] as const) {
    app.get(path, async (request, reply) => {
      const { lines, filename } = await service[kind](await exporting(request.headers.authorization));
      reply.header("Content-Type", "text/csv; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      reply.header("Cache-Control", "private, no-store");
      return reply.send(Readable.from(lines));
    });
  }

  app.post(
    "/patients/import/file",
    {
      bodyLimit: 2 * 1024 * 1024,
      schema: {
        body: z.object({
          rows: z.array(rowSchema).min(1).max(MAX_FILE_IMPORT_ROWS),
          dryRun: z.boolean(),
          consent: z.boolean().default(false),
          includeSimilar: z.boolean().default(false),
        }),
        response: {
          200: z.object({
            results: z.array(
              z.object({
                index: z.number(),
                status: z.enum(["new", "added", "existing", "similar", "problem"]),
                name: z.string(),
                match: z.string().nullable(),
                reason: z.string().nullable(),
                guardianMissing: z.boolean(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const staff = await actor(request.headers.authorization);
      // 10,000 patients are 50 calls to check and 50 to save.
      await assertRateLimit(`patient-import:${staff.clinicId}`, 400, 60 * 60_000);
      return service.importRows(staff, request.body);
    },
  );
}
