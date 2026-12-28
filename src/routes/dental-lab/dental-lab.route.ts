import {access,commandBody,roleOf} from "../../services/dental-lab/production.ts";
import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { clientIp } from "../../lib/client-ip.ts";
import { AppError } from "../../lib/errors.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import type { DentalLabService } from "../../services/dental-lab/dental-lab.service.ts";
import type { AppInstance } from "../types.ts";
import { caseBody, clientBody, fileBody, id, invoiceBody, isoDate, invoicePreviewBody, invoiceStyleBody, materialsBody, paymentBody, rateBody, sendFile, statusEnum } from "./dental-lab.schemas.ts";

/**
 * The dental lab's own desk (/dental-lab: its clinics, price list, materials, cases, invoices and
 * invoice style) and the public invoice link it sends by WhatsApp or email. Clinics have no side here.
 */
export function registerDentalLabRoutes(app: AppInstance, service: DentalLabService, actor: (header: string | undefined) => Promise<StaffRecord>) {
  const me = async (request: {headers:{authorization?:string};routeOptions:{url?:string};method:string}) =>
    access(await actor(request.headers.authorization),(request.routeOptions.url??"").split("/dental-lab").at(-1)!,request.method);
  app.get("/dental-lab/my-role", async request=>({role:await roleOf(await actor(request.headers.authorization))}));
  app.get("/dental-lab/work", async request=>service.workBoard(await actor(request.headers.authorization)));
  app.post("/dental-lab/work",{schema:{body:commandBody}},async request=>service.workCommand(await actor(request.headers.authorization),request.body));
  app.post("/dental-lab/handover",{bodyLimit:13*1024*1024,schema:{body:z.object({id,receivedBy:z.string().trim().min(1).max(60),proof:fileBody.optional()})}},async request=>service.handover(await actor(request.headers.authorization),request.body));

  // ——— Lab desk ———
  app.get("/dental-lab/overview", async (request) => service.labOverview(await me(request)));

  app.get("/dental-lab/revenue", { schema: { querystring: z.object({ months: z.coerce.number().int().min(3).max(24).optional() }) } }, async (request) =>
    service.revenue(await me(request), request.query.months ?? 12),
  );
  // Lists come a page at a time when `page` is given; without it, whole (for pickers).
  const paged = { page: z.coerce.number().int().min(1).max(100000).optional(), pageSize: z.coerce.number().int().min(5).max(50).optional(), q: z.string().max(80).optional() };
  const flag = z.literal("1").optional();
  app.get(
    "/dental-lab/clients",
    { schema: { querystring: z.object({ ...paged, view: z.enum(["active", "all", "inactive", "owing"]).optional(), special: flag, noContact: flag }) } },
    async (request) => service.clients(await me(request), { ...request.query, special: Boolean(request.query.special), noContact: Boolean(request.query.noContact) }),
  );
  app.get("/dental-lab/clients/:clientId", { schema: { params: z.object({ clientId: id }) } }, async (request) => service.client(await me(request), request.params.clientId));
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

  app.delete("/dental-lab/clients/:clientId", { schema: { params: z.object({ clientId: id }) } }, async (request) => service.removeClient(await me(request), request.params.clientId));

  app.get("/dental-lab/profile", async (request) => service.profile(await me(request)));
  app.put("/dental-lab/profile/materials", { schema: { body: materialsBody } }, async (request) => service.saveMaterials(await me(request), request.body.materials));
  app.put("/dental-lab/profile/orders", { schema: { body: z.object({ trackOrders: z.boolean() }) } }, async (request) => service.saveTrackOrders(await me(request), request.body.trackOrders));
  app.put("/dental-lab/profile/invoice", { schema: { body: invoiceStyleBody } }, async (request) => service.saveInvoiceStyle(await me(request), request.body));
  // A sample invoice: the saved style, or the one being tried out in Settings.
  app.post("/dental-lab/profile/invoice/preview", { schema: { body: invoicePreviewBody.optional() } }, async (request, reply) => {
    const { pdf, fileName } = await service.invoicePreview(await me(request), request.body ?? undefined);
    return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
  });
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
    "/dental-lab/clients/:clientId/account",
    { schema: { params: z.object({ clientId: id }), querystring: z.object({ from: isoDate.optional(), to: isoDate.optional() }) } },
    async (request) => service.clientAccount(await me(request), request.params.clientId, request.query),
  );
  app.get(
    "/dental-lab/clients/:clientId/statement",
    { schema: { params: z.object({ clientId: id }), querystring: z.object({ from: isoDate.optional(), to: isoDate.optional() }) } },
    async (request, reply) => {
      const { pdf, fileName } = await service.clientStatement(await me(request), request.params.clientId, request.query);
      return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
    },
  );
  app.get(
    "/dental-lab/rates",
    { schema: { querystring: z.object({ ...paged, view: z.enum(["active", "unpriced", "all", "hidden"]).optional(), ids: z.string().max(8000).optional() }) } },
    async (request) => service.rates(await me(request), { ...request.query, ids: request.query.ids?.split(",") }),
  );
  app.post("/dental-lab/rates", { schema: { body: rateBody } }, async (request) => service.saveRate(await me(request), null, request.body));
  app.delete("/dental-lab/rates/:rateId", { schema: { params: z.object({ rateId: id }) } }, async (request) => service.removeRate(await me(request), request.params.rateId));
  app.post("/dental-lab/rates/ready", async (request) => service.addReadyItems(await me(request)));
  app.put("/dental-lab/rates/:rateId", { schema: { params: z.object({ rateId: id }), body: rateBody } }, async (request) =>
    service.saveRate(await me(request), request.params.rateId, request.body),
  );

  app.get(
    "/dental-lab/cases",
    { schema: { querystring: z.object({ status: statusEnum.optional(), clientId: id.optional(), uninvoiced: z.enum(["1", "0"]).optional(), draftId: id.optional() }) } },
    async (request) => service.labCases(await me(request), { status: request.query.status, clientId: request.query.clientId, uninvoiced: request.query.uninvoiced === "1", draftId: request.query.draftId }),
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
          view: z.enum(["new", "open", "late", "delivered", "all"]).optional(),
          page: z.coerce.number().int().min(1).optional(),
          pageSize: z.coerce.number().int().min(10).max(50).optional(),
        }),
      },
    },
    async (request) =>
      service.searchCases(await me(request), {
        ...request.query,
        claims: request.query.claims === "1",
        page: request.query.page,
        pageSize: request.query.pageSize,
      }),
  );
  app.get("/dental-lab/cases/:caseId", { schema: { params: z.object({ caseId: id }) } }, async (request) => service.labCase(await me(request), request.params.caseId));
  app.put("/dental-lab/cases/:caseId", { schema: { params: z.object({ caseId: id }), body: caseBody } }, async (request) =>
    service.editCase(await me(request), request.params.caseId, request.body),
  );
  app.post(
    "/dental-lab/cases/:caseId/status",
    { schema: { params: z.object({ caseId: id }), body: z.object({ status: statusEnum.refine(v=>v!=="delivered"&&v!=="dispatched","Use the trip and handover actions."), note: z.string().max(300).nullable().optional() }) } },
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
  // ——— Delivery: trips (challans) to clinics ———
  app.get("/dental-lab/deliveries", { schema: { querystring: z.object({ ...paged, view: z.enum(["send", "way"]).optional() }) } }, async (request) => service.deliveries(await me(request), request.query));
  app.post(
    "/dental-lab/dispatches",
    {
      schema: {
        body: z.object({
          caseIds: z.array(id).min(1).max(100),
          mode: z.enum(["own", "courier", "pickup"]),
          qualityChecked:z.literal(true),
          carrier: z.string().max(60).nullable().optional(),
          trackingNo: z.string().max(60).nullable().optional(),
          handedTo: z.string().max(60).nullable().optional(),
          note: z.string().max(300).nullable().optional(),
        }),
      },
    },
    async (request) => service.dispatchItems(await me(request), request.body),
  );
  app.post(
    "/dental-lab/deliveries",
    { schema: { body: z.object({ caseIds: z.array(id).min(1).max(100), receivedBy: z.string().max(60).nullable().optional(), note: z.string().max(300).nullable().optional() }) } },
    async (request) => service.deliverItems(await me(request), request.body),
  );
  app.get("/dental-lab/dispatches/:dispatchId/challan", { schema: { params: z.object({ dispatchId: id }) } }, async (request, reply) => {
    const { pdf, fileName } = await service.dispatchChallan(await me(request), request.params.dispatchId);
    return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
  });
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

  app.get("/dental-lab/invoices", { schema: { querystring: z.object({ ...paged, clientId: id.optional(), view: z.enum(["all", "unpaid", "overdue", "draft", "paid", "cancelled"]).optional() }) } }, async (request) =>
    service.labInvoices(await me(request), request.query),
  );
  app.get("/dental-lab/invoices/summary", async (request) => service.invoiceSummary(await me(request)));
  app.post("/dental-lab/invoices", { schema: { body: invoiceBody } }, async (request) => service.createInvoice(await me(request), request.body));
  app.put("/dental-lab/invoices/:invoiceId", { schema: { params: z.object({ invoiceId: id }), body: invoiceBody } }, async (request) => service.createInvoice(await me(request), request.body, request.params.invoiceId));
  app.get("/dental-lab/invoices/:invoiceId", { schema: { params: z.object({ invoiceId: id }) } }, async (request) => service.labInvoice(await me(request), request.params.invoiceId));
  app.post("/dental-lab/invoices/:invoiceId/send", { schema: { params: z.object({ invoiceId: id }) } }, async (request) => service.sendInvoice(await me(request), request.params.invoiceId));
  app.post("/dental-lab/invoices/:invoiceId/remind", { schema: { params: z.object({ invoiceId: id }) } }, async (request) => service.remindInvoice(await me(request), request.params.invoiceId));
  app.post("/dental-lab/invoices/:invoiceId/payments", { schema: { params: z.object({ invoiceId: id }), body: paymentBody } }, async (request) =>
    service.labRecordPayment(await me(request), request.params.invoiceId, request.body),
  );
  app.delete("/dental-lab/invoices/:invoiceId", { schema: { params: z.object({ invoiceId: id }), querystring: z.object({ payments: z.literal("delete").optional() }) } }, async (request) =>
    service.removeInvoice(await me(request), request.params.invoiceId, request.query.payments === "delete"),
  );
  app.post("/dental-lab/invoices/:invoiceId/cancel", { schema: { params: z.object({ invoiceId: id }) } }, async (request) => service.cancelInvoice(await me(request), request.params.invoiceId));
  app.get("/dental-lab/invoices/:invoiceId/pdf", { schema: { params: z.object({ invoiceId: id }) } }, async (request, reply) => {
    const { pdf, fileName } = await service.labInvoicePdf(await me(request), request.params.invoiceId);
    return sendFile(reply as never, { contentType: "application/pdf", fileName, data: pdf });
  });

  app.get("/dental-lab/dashboard", async (request) => service.dashboard(await me(request)));

  // ——— Lab: a clinic's QR order link ———
  app.post("/dental-lab/clients/:clientId/order-link", { schema: { params: z.object({ clientId: id }), body: z.object({ renew: z.boolean().optional() }).optional() } }, async (request) =>
    service.orderLink(await me(request), request.params.clientId, request.body?.renew === true),
  );

  // ——— Public: a clinic orders from its QR code. No login, no payment; the lab accepts it. ———
  const orderKey = z.object({ key: z.string().min(16).max(64) });
  app.get("/public/dental-order/:key", { schema: { params: orderKey } }, async (request) => {
    await assertRateLimit(`dental-order-form:${clientIp(request)}`, 60, 60_000);
    const form = await service.publicOrderForm(request.params.key);
    if (!form) throw new AppError(404, "This order link is not valid any more. Ask the lab for a new QR code.");
    return form;
  });
  app.post(
    "/public/dental-order/:key",
    { schema: { params: orderKey, body: caseBody.extend({ phone: z.string().max(20).nullable().optional(), orderedBy: z.string().max(80).nullable().optional() }) } },
    async (request) => {
      // Wrong numbers are limited per link, so the clinic's mobile cannot be guessed.
      await assertRateLimit(`dental-order:${request.params.key}`, 20, 60 * 60_000);
      await assertRateLimit(`dental-order-ip:${clientIp(request)}`, 30, 60 * 60_000);
      return service.publicPlaceOrder(request.params.key, request.body);
    },
  );
  app.post(
    "/public/dental-order/:key/cases/:caseId/files",
    { bodyLimit: 13 * 1024 * 1024, schema: { params: orderKey.extend({ caseId: id }), body: fileBody } },
    async (request) => {
      await assertRateLimit(`dental-order-file:${clientIp(request)}`, 30, 60 * 60_000);
      return service.publicOrderFile(request.params.key, request.params.caseId, request.body);
    },
  );

  // ——— Public: the invoice link in the lab's WhatsApp or email ———
  app.get("/public/dental-invoice", { schema: { querystring: z.object({ t: z.string().min(20).max(400) }) } }, async (request, reply) => {
    await assertRateLimit(`dental-invoice:${clientIp(request)}`, 60, 60_000);
    const file = await service.publicInvoicePdf(request.query.t);
    if (!file) throw new AppError(404, "This invoice link is not valid or has expired.");
    return sendFile(reply as never, { contentType: "application/pdf", fileName: file.fileName, data: file.pdf });
  });
}
