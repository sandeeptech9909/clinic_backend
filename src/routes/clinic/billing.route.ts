import { z } from "zod/v4";
import { clientIp } from "../../lib/client-ip.ts";
import type { AppInstance } from "../types.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { settingsResponseSchema } from "../../schemas/clinic/auth.schema.ts";
import { AppError } from "../../lib/errors.ts";
import { verifyHexSignature } from "../../lib/crypto.ts";
import type { createBillingController } from "../../controllers/clinic/billing.controller.ts";

type BillingController = ReturnType<typeof createBillingController>;

export function registerBillingRoutes(app: AppInstance, controller: BillingController) {
  app.post(
    "/billing/subscribe",
    {
      schema: {
        body: z.object({ plan: z.enum(["starter", "pro", "enterprise"]) }),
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
          plan: z.enum(["starter", "pro", "enterprise"]),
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
}
