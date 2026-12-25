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

const limit = z.number().min(-1_000_000_000).max(1_000_000_000).nullable();
const formatBody = z.object({
  lines: z
    .array(z.object({ name: z.string().max(80), unit: z.string().max(20), low: limit, high: limit, femaleLow: limit, femaleHigh: limit, normal: z.string().max(60).nullable(), method: z.string().max(60).nullable() }))
    .max(60),
});
const resultsBody = z.object({
  sections: z
    .array(
      z.object({
        testId: z.string().max(64).nullable(),
        title: z.string().max(80),
        sample: z.string().max(40).nullable(),
        note: z.string().max(500).nullable(),
        lines: z.array(z.object({ name: z.string().max(80), value: z.string().max(120), unit: z.string().max(20), low: limit, high: limit, normal: z.string().max(60).nullable(), method: z.string().max(60).nullable() })).max(60),
      }),
    )
    .max(80),
});
const designBody = z.object({
  accent: z.string().max(7).nullable(),
  tagline: z.string().max(80).nullable(),
  rangeBar: z.boolean(),
  showMethod: z.boolean(),
  headerLines: z.array(z.string().max(80)).max(2),
  footerNote: z.string().max(120).nullable(),
  signatories: z.array(z.object({ name: z.string().max(60), role: z.string().max(80) })).max(3),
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

  app.post("/lab/desk-link", async (request) => lab.deskBookingLink(await actor(request.headers.authorization)));

  app.get("/lab/referrals", { schema: { querystring: z.object({ month: z.string().max(7) }) } }, async (request) =>
    lab.referrals(await actor(request.headers.authorization), request.query.month),
  );

  app.get("/lab/settings", async (request) => lab.settings(await actor(request.headers.authorization)));

  app.put(
    "/lab/settings",
    {
      schema: {
        body: z.object({
          homeCharge: z.number().min(0).max(2000),
          freeAbove: z.number().min(0).max(100000).nullable(),
          blockReportUntilPaid: z.boolean().optional().default(false),
        }),
      },
    },
    async (request) => lab.saveSettings(await actor(request.headers.authorization), request.body),
  );

  app.get("/lab/visits/:appointmentId/slip", { schema: { params: visitParams } }, async (request, reply) => {
    const { pdf, fileName } = await lab.orderSlip(await actor(request.headers.authorization), request.params.appointmentId);
    return reply.header("content-type", "application/pdf").header("content-disposition", `inline; filename="${fileName}"`).header("cache-control", "private, no-store").send(pdf);
  });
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

  // Results typed at the desk: the sheet, its draft, a look at the PDF, and sending it.
  app.get("/lab/visits/:appointmentId/results", { schema: { params: visitParams } }, async (request) =>
    lab.results(await actor(request.headers.authorization), request.params.appointmentId),
  );
  app.put("/lab/visits/:appointmentId/results", { schema: { params: visitParams, body: resultsBody } }, async (request) =>
    lab.saveResults(await actor(request.headers.authorization), request.params.appointmentId, request.body),
  );
  app.get("/lab/visits/:appointmentId/results/pdf", { schema: { params: visitParams } }, async (request, reply) => {
    const { pdf, fileName } = await lab.previewResults(await actor(request.headers.authorization), request.params.appointmentId);
    return reply.header("content-type", "application/pdf").header("content-disposition", `inline; filename="${fileName}"`).header("cache-control", "private, no-store").send(pdf);
  });
  app.post("/lab/visits/:appointmentId/results/send", { schema: { params: visitParams, body: z.object({ rangesChecked: z.boolean() }) } }, async (request) =>
    lab.sendResults(await actor(request.headers.authorization), request.params.appointmentId, request.body),
  );

  app.get("/lab/tests/:testId/format", { schema: { params: z.object({ testId: z.string().max(64) }) } }, async (request) =>
    lab.reportFormat(await actor(request.headers.authorization), request.params.testId),
  );
  app.put("/lab/tests/:testId/format", { schema: { params: z.object({ testId: z.string().max(64) }), body: formatBody } }, async (request) =>
    lab.saveReportFormat(await actor(request.headers.authorization), request.params.testId, request.body.lines),
  );

  app.get("/lab/report-design", async (request) => lab.reportDesign(await actor(request.headers.authorization)));
  app.put("/lab/report-design", { schema: { body: designBody } }, async (request) => lab.saveReportDesign(await actor(request.headers.authorization), request.body));
  app.post("/lab/report-design/preview", { schema: { body: designBody } }, async (request, reply) => {
    const pdf = await lab.previewDesign(await actor(request.headers.authorization), request.body);
    return reply.header("content-type", "application/pdf").header("cache-control", "private, no-store").send(pdf);
  });

  // No login: the signed, expiring link in the patient's WhatsApp is the key.
  app.get("/public/lab-report", { schema: { querystring: z.object({ t: z.string().min(10).max(600) }) } }, async (request, reply) => {
    await assertRateLimit(`lab-report:${clientIp(request)}`, 60, 60_000);
    const result = await lab.reportByToken(request.query.t);
    if (!result) {
      return reply.status(404).send({ error: "This report link has expired or is not valid. Please ask the lab to send it again." });
    }
    if (result.status === "unpaid") {
      const esc = (value: string) =>
        value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      const amount = result.amountDue.toLocaleString("en-IN");
      const payBtn = result.payUrl
        ? `<p style="margin:24px 0 8px"><a href="${esc(result.payUrl)}" style="display:inline-block;background:#0f766e;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:600">Pay ₹${amount} online</a></p>
           <p style="color:#5b6f6a;font-size:14px">After payment you return here and the report opens.</p>`
        : `<p style="margin-top:20px;color:#5b6f6a;font-size:14px">Please pay at the lab desk, then open this link again.</p>`;
      reply.header("Content-Type", "text/html; charset=utf-8");
      reply.header("Cache-Control", "private, no-store");
      reply.header("X-Robots-Tag", "noindex");
      return reply.status(402).send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Pay to download report</title></head>
<body style="margin:0;font-family:system-ui,sans-serif;background:#f4f7f6;color:#102f2b">
<main style="max-width:420px;margin:48px auto;padding:28px;background:#fff;border-radius:16px;box-shadow:0 8px 30px rgba(16,47,43,.08)">
<h1 style="margin:0 0 8px;font-size:22px">Report ready — payment due</h1>
<p style="margin:0;color:#5b6f6a;font-size:15px">${esc(result.clinicName)} has your report for ${esc(result.patientName)}.</p>
<p style="margin:16px 0 0;font-size:28px;font-weight:700">₹${amount}</p>
${payBtn}
</main></body></html>`);
    }
    const report = result.report;
    reply.header("Content-Type", "application/pdf");
    reply.header("Content-Disposition", `inline; filename="${report.fileName.replace(/"/g, "")}"`);
    reply.header("Cache-Control", "private, no-store");
    reply.header("X-Robots-Tag", "noindex");
    return reply.send(report.data);
  });
}
