import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { clientIp } from "../../lib/client-ip.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import type { LabService } from "../../services/lab/lab.service.ts";
import type { AppInstance } from "../types.ts";

const testBody = z.object({
  name: z.string().max(80),
  price: z.number().min(0).max(200000),
  sampleType: z.enum(["blood", "urine", "stool", "swab", "other"]),
  fastingHours: z.number().int().min(0).max(16),
  reportTime: z.string().max(40),
  homeCollection: z.boolean(),
  active: z.boolean().optional(),
});

/** The lab desk (tests, the day's samples, reports) and the patient's private report link. */
export function registerLabRoutes(app: AppInstance, lab: LabService, actor: (header: string | undefined) => Promise<StaffRecord>) {
  app.get("/lab/tests", async (request) => ({ tests: await lab.tests(await actor(request.headers.authorization)) }));

  app.post("/lab/tests", { schema: { body: testBody } }, async (request) =>
    lab.addTest(await actor(request.headers.authorization), request.body),
  );

  app.put("/lab/tests/:testId", { schema: { params: z.object({ testId: z.string().max(64) }), body: testBody } }, async (request) =>
    lab.updateTest(await actor(request.headers.authorization), request.params.testId, request.body),
  );

  app.get("/lab/visits", { schema: { querystring: z.object({ date: z.string().max(10) }) } }, async (request) => ({
    visits: await lab.visits(await actor(request.headers.authorization), request.query.date),
  }));

  app.post(
    "/lab/visits/:appointmentId/status",
    { schema: { params: z.object({ appointmentId: z.string().max(64) }), body: z.object({ sampleStatus: z.enum(["collected", "processing"]) }) } },
    async (request) => lab.setSampleStatus(await actor(request.headers.authorization), request.params.appointmentId, request.body.sampleStatus),
  );

  app.get("/lab/team", async (request) => ({ team: await lab.team(await actor(request.headers.authorization)) }));

  app.post(
    "/lab/visits/:appointmentId/assign",
    { schema: { params: z.object({ appointmentId: z.string().max(64) }), body: z.object({ staffId: z.string().max(64).nullable() }) } },
    async (request) => lab.assign(await actor(request.headers.authorization), request.params.appointmentId, request.body.staffId),
  );

  app.post(
    "/lab/visits/:appointmentId/on-the-way",
    { schema: { params: z.object({ appointmentId: z.string().max(64) }) } },
    async (request) => lab.onTheWay(await actor(request.headers.authorization), request.params.appointmentId),
  );

  app.post(
    "/lab/visits/:appointmentId/report",
    {
      // A report PDF of up to 8 MB arrives as base64, about a third larger.
      bodyLimit: 12 * 1024 * 1024,
      schema: { params: z.object({ appointmentId: z.string().max(64) }), body: z.object({ fileName: z.string().max(120), data: z.string().min(10) }) },
    },
    async (request) => lab.uploadReport(await actor(request.headers.authorization), request.params.appointmentId, request.body),
  );

  // No login: the signed, expiring link in the patient's WhatsApp is the key.
  app.get("/public/lab-report", { schema: { querystring: z.object({ t: z.string().min(10).max(600) }) } }, async (request, reply) => {
    await assertRateLimit(`lab-report:${clientIp(request)}`, 60, 60_000);
    const report = await lab.reportByToken(request.query.t);
    if (!report) return reply.status(404).send({ error: "This report link has expired or is not valid. Please ask the lab to send it again." });
    reply.header("Content-Type", "application/pdf");
    reply.header("Content-Disposition", `inline; filename="${report.fileName.replace(/"/g, "")}"`);
    reply.header("Cache-Control", "private, no-store");
    reply.header("X-Robots-Tag", "noindex");
    return reply.send(report.data);
  });
}
