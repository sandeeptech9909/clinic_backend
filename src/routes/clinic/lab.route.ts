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
  includes: z.array(z.string().max(64)).max(40).optional(),
});

const visitParams = z.object({ appointmentId: z.string().max(64) });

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

  app.get("/lab/my-visits", { schema: { querystring: z.object({ date: z.string().max(10) }) } }, async (request) => ({
    visits: await lab.myVisits(await actor(request.headers.authorization), request.query.date),
  }));

  app.post(
    "/lab/visits/:appointmentId/paid",
    { schema: { params: visitParams, body: z.object({ mode: z.enum(["cash", "upi", "card"]) }) } },
    async (request) => lab.markPaid(await actor(request.headers.authorization), request.params.appointmentId, request.body.mode),
  );

  app.post(
    "/lab/visits/:appointmentId/discount",
    { schema: { params: visitParams, body: z.object({ amount: z.number().min(0).max(1000000), reason: z.string().max(120) }) } },
    async (request) => lab.discount(await actor(request.headers.authorization), request.params.appointmentId, request.body),
  );

  app.post(
    "/lab/visits/:appointmentId/referral",
    { schema: { params: visitParams, body: z.object({ name: z.string().max(120), phone: z.string().max(20).nullable().optional() }) } },
    async (request) => lab.setReferral(await actor(request.headers.authorization), request.params.appointmentId, request.body),
  );

  app.get("/lab/referrals", { schema: { querystring: z.object({ month: z.string().max(7) }) } }, async (request) =>
    lab.referrals(await actor(request.headers.authorization), request.query.month),
  );

  app.get("/lab/settings", async (request) => lab.settings(await actor(request.headers.authorization)));

  app.put(
    "/lab/settings",
    { schema: { body: z.object({ homeCharge: z.number().min(0).max(2000), freeAbove: z.number().min(0).max(100000).nullable() }) } },
    async (request) => lab.saveSettings(await actor(request.headers.authorization), request.body),
  );

  app.post("/lab/visits/:appointmentId/reached", { schema: { params: visitParams } }, async (request) =>
    lab.reached(await actor(request.headers.authorization), request.params.appointmentId),
  );

  app.get("/lab/field", { schema: { querystring: z.object({ date: z.string().max(10) }) } }, async (request) =>
    lab.field(await actor(request.headers.authorization), request.query.date),
  );

  app.post(
    "/lab/handover",
    { schema: { body: z.object({ date: z.string().max(10), staffId: z.string().max(64).nullable().optional() }) } },
    async (request) => lab.handover(await actor(request.headers.authorization), request.body.date, request.body.staffId ?? null),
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
