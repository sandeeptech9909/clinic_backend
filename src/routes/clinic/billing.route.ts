import { z } from "zod/v4";
import { clientIp } from "../../lib/client-ip.ts";
import type { AppInstance } from "../types.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { settingsResponseSchema } from "../../schemas/clinic/auth.schema.ts";
import { AppError } from "../../lib/errors.ts";
import { verifyHexSignature } from "../../lib/crypto.ts";
import type { createBillingController } from "../../controllers/clinic/billing.controller.ts";
import {
  confirmVisitPaymentFromCallback,
  handleClinicVisitWebhook,
} from "../../services/clinic/clinic-razorpay.service.ts";
import { signInvoiceToken } from "../../lib/invoice-link.ts";

type BillingController = ReturnType<typeof createBillingController>;

export function registerBillingRoutes(app: AppInstance, controller: BillingController) {
  app.post(
    "/billing/subscribe",
    {
      schema: {
        body: z.object({ plan: z.enum(["solo", "starter", "pro", "enterprise"]) }),
        response: { 200: settingsResponseSchema },
      },
    },
    async (request) => {
      await assertRateLimit(`billing:ip:${clientIp(request)}`, 12, 10 * 60_000);
      return controller.subscribe(request.headers.authorization, request.body.plan);
    },
  );

  app.post(
    "/billing/payment-link",
    {
      schema: {
        body: z.object({
          plan: z.enum(["solo", "starter", "pro", "enterprise"]),
          months: z.union([z.literal(1), z.literal(12)]),
          returnTo: z.enum(["onboarding", "login"]).optional(),
        }),
        response: { 200: z.object({ url: z.string() }) },
      },
    },
    async (request) => {
      await assertRateLimit(`billing:ip:${clientIp(request)}`, 12, 10 * 60_000);
      return controller.paymentLink(request.headers.authorization, request.body.plan, request.body.months, request.body.returnTo);
    },
  );

  const seatCounts = z.object({ doctors: z.number(), reception: z.number(), collectors: z.number(), branches: z.number() });
  const seatSummarySchema = z.object({
    kind: z.enum(["clinic", "lab", "dental_lab"]),
    plan: z.enum(["solo", "starter", "pro", "enterprise"]),
    months: z.union([z.literal(1), z.literal(12)]),
    kinds: z.array(z.enum(["doctors", "reception", "collectors", "branches"])),
    planSeats: seatCounts,
    extraSeats: seatCounts,
    bonusSeats: seatCounts,
    total: seatCounts,
    inUse: seatCounts,
    prices: z.object({ doctor: z.number(), reception: z.number(), collector: z.number(), branch: z.number() }),
    planMonthly: z.number(),
    extrasMonthly: z.number(),
    renewal: z.number(),
    canBuy: z.boolean(),
    whyNot: z.string().nullable(),
  });

  // Settings → Plan → Extra seats (owner only).
  app.get("/billing/seats", { schema: { response: { 200: seatSummarySchema } } }, async (request) =>
    controller.seats(request.headers.authorization),
  );

  app.put(
    "/billing/seats",
    {
      schema: {
        body: z.object({
          doctors: z.number().int().min(0).max(500).optional(),
          reception: z.number().int().min(0).max(500).optional(),
          collectors: z.number().int().min(0).max(500).optional(),
          branches: z.number().int().min(0).max(100).optional(),
        }),
        response: { 200: z.object({ applied: z.boolean(), url: z.string().nullable(), summary: seatSummarySchema }) },
      },
    },
    async (request) => {
      await assertRateLimit(`billing:ip:${clientIp(request)}`, 12, 10 * 60_000);
      return controller.changeSeats(request.headers.authorization, request.body);
    },
  );

  app.post(
    "/billing/razorpay/webhook",
    { schema: { body: z.unknown(), response: { 200: z.object({ ok: z.literal(true) }) } } },
    async (request) => {
      await assertRateLimit(`razorpay:ip:${clientIp(request)}`, 300, 60_000);
      const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
      if (!secret) throw new AppError(503, "Webhook is not configured");
      const signature = request.headers["x-razorpay-signature"];
      const header = Array.isArray(signature) ? signature[0] : signature;
      if (!request.rawBody || !verifyHexSignature(request.rawBody, header, secret)) {
        throw new AppError(401, "Invalid signature");
      }
      return controller.razorpayWebhook(request.body);
    },
  );

  /**
   * Clinic-owned Razorpay accounts: each clinic points their dashboard webhook here.
   * Signature is checked with that clinic's webhook secret after the payment link is looked up.
   */
  app.post(
    "/billing/clinic-razorpay/webhook",
    { schema: { body: z.unknown(), response: { 200: z.object({ ok: z.literal(true) }) } } },
    async (request) => {
      await assertRateLimit(`clinic-razorpay:ip:${clientIp(request)}`, 300, 60_000);
      const signature = request.headers["x-razorpay-signature"];
      const header = Array.isArray(signature) ? signature[0] : signature;
      if (!request.rawBody) throw new AppError(400, "Missing body");
      return handleClinicVisitWebhook(request.rawBody, header, request.body);
    },
  );

  /**
   * Razorpay payment-link callback (GET). Verifies signature, marks the visit Paid, redirects
   * the patient back to the booking page with ?advance=paid (or failed).
   */
  app.get(
    "/public/razorpay/visit-return",
    {
      schema: {
        querystring: z.object({
          slug: z.string().min(1).max(80),
          /** Optional same-API path after pay (e.g. /public/lab-report?t=…). */
          next: z.string().max(800).optional(),
          razorpay_payment_id: z.string().optional(),
          razorpay_payment_link_id: z.string().optional(),
          razorpay_payment_link_reference_id: z.string().optional(),
          razorpay_payment_link_status: z.string().optional(),
          razorpay_signature: z.string().optional(),
        }),
      },
    },
    async (request, reply) => {
      await assertRateLimit(`visit-return:ip:${clientIp(request)}`, 60, 60_000);
      const landing = (process.env.APP_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
      const apiBase = (process.env.API_PUBLIC_URL || "http://localhost:4000").replace(/\/$/, "");
      const bookUrl = `${landing}/book/${encodeURIComponent(request.query.slug)}`;
      const nextRaw = request.query.next?.trim() ?? "";
      const safeNext =
        nextRaw.startsWith("/public/") && !nextRaw.includes("://") && nextRaw.length < 800 ? nextRaw : null;
      try {
        const result = await confirmVisitPaymentFromCallback(request.query);
        if (safeNext) return reply.redirect(`${apiBase}${safeNext}`, 302);
        const params = new URLSearchParams({
          advance: "paid",
          full: result.fullPaid ? "1" : "0",
        });
        if (result.tokenNo > 0) params.set("token", String(result.tokenNo));
        if (result.doctorName) params.set("doctor", result.doctorName);
        if (result.queuePath) params.set("q", result.queuePath);
        // Patient can download receipt (full settlement or advance) without logging in.
        const sessionSecret = process.env.SESSION_SECRET?.trim();
        if (sessionSecret && result.appointmentId) {
          params.set("inv", signInvoiceToken(result.appointmentId, sessionSecret));
        }
        return reply.redirect(`${bookUrl}?${params.toString()}`, 302);
      } catch (error) {
        console.error(`Visit Razorpay return failed: ${error instanceof Error ? error.message : "unknown"}`);
        if (safeNext) return reply.redirect(`${apiBase}${safeNext}`, 302);
        return reply.redirect(`${bookUrl}?advance=failed`, 302);
      }
    },
  );
}
