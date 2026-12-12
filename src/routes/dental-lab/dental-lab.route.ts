import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { clientIp } from "../../lib/client-ip.ts";
import { AppError } from "../../lib/errors.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import type { DentalLabService } from "../../services/dental-lab/dental-lab.service.ts";
import type { AppInstance } from "../types.ts";
import { caseBody, clientBody, fileBody, id, invoiceBody, isoDate, invoiceStyleBody, materialsBody, paymentBody, rateBody, sendFile, statusEnum } from "./dental-lab.schemas.ts";

/**
 * The dental lab's own desk (/dental-lab: its clinics, price list, materials, cases, invoices and
 * invoice style) and the public invoice link it sends by WhatsApp or email. Clinics have no side here.
 */
export function registerDentalLabRoutes(app: AppInstance, service: DentalLabService, actor: (header: string | undefined) => Promise<StaffRecord>) {
  const me = (request: { headers: { authorization?: string } }) => actor(request.headers.authorization);

  // ——— Lab desk ———
  app.get("/dental-lab/overview", async (request) => service.labOverview(await me(request)));

  app.get("/dental-lab/revenue", { schema: { querystring: z.object({ months: z.coerce.number().int().min(3).max(24).optional() }) } }, async (request) =>
    service.revenue(await me(request), request.query.months ?? 12),
  );
  app.get("/dental-lab/clients", async (request) => service.clients(await me(request)));
  app.post("/dental-lab/clients", { schema: { body: clientBody } }, async (request) => service.addClient(await me(request), request.body));
  app.put(
    "/dental-lab/clients/:clientId",
    {
      schema: {
        params: z.object({ clientId: id }),
        body: clientBody.partial().extend({ active: z.boolean().optional(), rateOverrides: z.record(z.string().max(64), z.number()).optional() }),
      },
    },
    async (request) => service.updateClient(await me(request), request.params.clientId, request.body),
  );

  app.get("/dental-lab/profile", async (request) => service.profile(await me(request)));
  app.put("/dental-lab/profile/materials", { schema: { body: materialsBody } }, async (request) => service.saveMaterials(await me(request), request.body.materials));
  app.put("/dental-lab/profile/invoice", { schema: { body: invoiceStyleBody } }, async (request) => service.saveInvoiceStyle(await me(request), request.body));
  // A sample invoice: the saved style, or the one being tried out in Settings.
  app.post("/dental-lab/profile/invoice/preview", { schema: { body: invoiceStyleBody.optional() } }, async (request, reply) => {
    const { pdf, fileName } = await service.invoicePreview(await me(request), request.body ?? undefined);
    return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
  });
  app.get(
    "/dental-lab/clients/:clientId/report",
    { schema: { params: z.object({ clientId: id }), querystring: z.object({ from: isoDate.optional(), to: isoDate.optional() }) } },
    async (request, reply) => {
      const { pdf, fileName } = await service.clientReport(await me(request), request.params.clientId, request.query);
      return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
    },
  );
  app.put(
    "/dental-lab/profile/automation",
    { schema: { body: z.object({ dailyDigest: z.boolean().optional(), weeklyDues: z.boolean().optional(), monthlyDrafts: z.boolean().optional() }) } },
    async (request) => service.saveAutomation(await me(request), request.body),
  );
  app.get("/dental-lab/reports/dues", async (request, reply) => {
    const { pdf, fileName } = await service.duesReport(await me(request));
    return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
  });
  app.get("/dental-lab/reports/revenue", { schema: { querystring: z.object({ months: z.coerce.number().int().min(3).max(24).optional() }) } }, async (request, reply) => {
    const { pdf, fileName } = await service.revenueReport(await me(request), request.query.months ?? 12);
    return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
  });
  app.get(
    "/dental-lab/clients/:clientId/statement",
    { schema: { params: z.object({ clientId: id }), querystring: z.object({ from: isoDate.optional(), to: isoDate.optional() }) } },
    async (request, reply) => {
      const { pdf, fileName } = await service.clientStatement(await me(request), request.params.clientId, request.query);
      return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
    },
  );
  app.get("/dental-lab/rates", async (request) => service.rates(await me(request)));
  app.post("/dental-lab/rates", { schema: { body: rateBody } }, async (request) => service.saveRate(await me(request), null, request.body));
  app.put("/dental-lab/rates/:rateId", { schema: { params: z.object({ rateId: id }), body: rateBody } }, async (request) =>
    service.saveRate(await me(request), request.params.rateId, request.body),
  );

  app.get(
    "/dental-lab/cases",
    { schema: { querystring: z.object({ status: statusEnum.optional(), clientId: id.optional(), uninvoiced: z.enum(["1", "0"]).optional() }) } },
    async (request) => service.labCases(await me(request), { status: request.query.status, clientId: request.query.clientId, uninvoiced: request.query.uninvoiced === "1" }),
  );
  app.post("/dental-lab/cases", { schema: { body: caseBody.extend({ clientId: id }) } }, async (request) => service.labAddCase(await me(request), request.body));
  app.get(
    "/dental-lab/cases/search",
    {
      schema: {
        querystring: z.object({
          q: z.string().max(80).optional(),
          clientId: id.optional(),
          tooth: z.coerce.number().int().min(11).max(85).optional(),
          material: z.string().max(60).optional(),
          from: isoDate.optional(),
          to: isoDate.optional(),
          on: z.enum(["entered", "delivered"]).optional(),
          warranty: z.enum(["active", "ended"]).optional(),
          claims: z.enum(["1", "0"]).optional(),
        }),
      },
    },
    async (request) => service.searchCases(await me(request), { ...request.query, claims: request.query.claims === "1" }),
  );
  app.get("/dental-lab/cases/:caseId", { schema: { params: z.object({ caseId: id }) } }, async (request) => service.labCase(await me(request), request.params.caseId));
  app.post(
    "/dental-lab/cases/:caseId/status",
    { schema: { params: z.object({ caseId: id }), body: z.object({ status: statusEnum, note: z.string().max(300).nullable().optional() }) } },
    async (request) => service.setCaseStatus(await me(request), request.params.caseId, request.body),
  );
  app.post(
    "/dental-lab/cases/:caseId/remake",
    {
      schema: {
        params: z.object({ caseId: id }),
        body: z.object({
          type: z.enum(["remake", "warranty", "exchange"]).optional(),
          reason: z.string().min(2).max(120),
          fault: z.enum(["lab", "clinic", "other"]).optional(),
          rateId: id.nullable().optional(),
          chargeable: z.boolean().optional(),
          dueDate: isoDate.nullable().optional(),
          urgent: z.boolean().optional(),
          notes: z.string().max(600).nullable().optional(),
        }),
      },
    },
    async (request) => service.remakeCase(await me(request), request.params.caseId, request.body),
  );
  app.get("/dental-lab/cases/:caseId/slip", { schema: { params: z.object({ caseId: id }) } }, async (request, reply) => {
    const { pdf, fileName } = await service.caseSlip(await me(request), request.params.caseId);
    return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
  });
  app.post("/dental-lab/cases/:caseId/files", { bodyLimit: 13 * 1024 * 1024, schema: { params: z.object({ caseId: id }), body: fileBody } }, async (request) =>
    service.labAddFile(await me(request), request.params.caseId, request.body),
  );
  app.get("/dental-lab/cases/:caseId/files/:fileId", { schema: { params: z.object({ caseId: id, fileId: id }) } }, async (request, reply) =>
    sendFile(reply as never, await service.labFile(await me(request), request.params.caseId, request.params.fileId)),
  );

  app.get("/dental-lab/invoices", { schema: { querystring: z.object({ clientId: id.optional() }) } }, async (request) =>
    service.labInvoices(await me(request), { clientId: request.query.clientId }),
  );
  app.post("/dental-lab/invoices", { schema: { body: invoiceBody } }, async (request) => service.createInvoice(await me(request), request.body));
  app.get("/dental-lab/invoices/:invoiceId", { schema: { params: z.object({ invoiceId: id }) } }, async (request) => service.labInvoice(await me(request), request.params.invoiceId));
  app.post("/dental-lab/invoices/:invoiceId/send", { schema: { params: z.object({ invoiceId: id }) } }, async (request) => service.sendInvoice(await me(request), request.params.invoiceId));
  app.post("/dental-lab/invoices/:invoiceId/remind", { schema: { params: z.object({ invoiceId: id }) } }, async (request) => service.remindInvoice(await me(request), request.params.invoiceId));
  app.post("/dental-lab/invoices/:invoiceId/payments", { schema: { params: z.object({ invoiceId: id }), body: paymentBody } }, async (request) =>
    service.labRecordPayment(await me(request), request.params.invoiceId, request.body),
  );
  app.post("/dental-lab/invoices/:invoiceId/cancel", { schema: { params: z.object({ invoiceId: id }) } }, async (request) => service.cancelInvoice(await me(request), request.params.invoiceId));
  app.get("/dental-lab/invoices/:invoiceId/pdf", { schema: { params: z.object({ invoiceId: id }) } }, async (request, reply) => {
    const { pdf, fileName } = await service.labInvoicePdf(await me(request), request.params.invoiceId);
    return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
  });

  // ——— Public: the invoice link in the lab's WhatsApp or email ———
  app.get("/public/dental-invoice", { schema: { querystring: z.object({ t: z.string().min(20).max(400) }) } }, async (request, reply) => {
    await assertRateLimit(`dental-invoice:${clientIp(request)}`, 60, 60_000);
    const file = await service.publicInvoicePdf(request.query.t);
    if (!file) throw new AppError(404, "This invoice link is not valid or has expired.");
    return sendFile(reply as never, { contentType: "application/pdf", fileName: file.fileName, data: file.pdf });
  });
}
