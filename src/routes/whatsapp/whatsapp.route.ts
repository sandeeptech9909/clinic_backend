import { z } from "zod/v4";
import { clientIp } from "../../lib/client-ip.ts";
import type { AppInstance } from "../types.ts";
import { AppError } from "../../lib/errors.ts";
import { safeEqual, verifyMetaSignature } from "../../lib/crypto.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { readWhatsAppEvents } from "../../whatsapp/events.ts";
import { alertWebhookSignatureMismatch } from "../../services/cron/system-alerts.ts";
import {
  simulateResponseSchema,
  webhookResponseSchema,
} from "../../schemas/whatsapp/whatsapp.schema.ts";
import type { createWhatsAppController } from "../../controllers/whatsapp/whatsapp.controller.ts";

type WhatsAppController = ReturnType<typeof createWhatsAppController>;

export type WhatsAppRouteOptions = {
  verifyToken: string | undefined;
  /** Meta app secret used to verify `X-Hub-Signature-256`. */
  appSecret: string | undefined;
  production: boolean;
};

export function registerWhatsAppRoutes(
  app: AppInstance,
  controller: WhatsAppController,
  options: WhatsAppRouteOptions,
) {
  app.get("/whatsapp/webhook", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const mode = query["hub.mode"];
    const token = query["hub.verify_token"];
    const challenge = query["hub.challenge"];
    if (
      mode === "subscribe" &&
      options.verifyToken &&
      typeof token === "string" &&
      safeEqual(token, options.verifyToken) &&
      typeof challenge === "string"
    ) {
      return reply.type("text/plain").send(challenge);
    }
    return reply.status(403).send({ error: "Forbidden" });
  });

  app.post(
    "/whatsapp/webhook",
    {
      schema: {
        body: z.unknown(),
        response: { 200: webhookResponseSchema },
      },
    },
    async (request) => {
      await assertRateLimit(`webhook:${clientIp(request)}`, 600, 60_000);
      if (options.appSecret) {
        const signature = request.headers["x-hub-signature-256"];
        const header = Array.isArray(signature) ? signature[0] : signature;
        if (!request.rawBody || !verifyMetaSignature(request.rawBody, header, options.appSecret)) {
          // A signed request that does not verify is Meta with a different secret, not noise: the bot is silent.
          if (header?.startsWith("sha256=")) void alertWebhookSignatureMismatch();
          throw new AppError(401, "Invalid signature");
        }
      } else if (options.production) {
        // Never accept unsigned inbound messages in production.
        throw new AppError(503, "Webhook is not configured");
      }
      return controller.webhook(readWhatsAppEvents(request.body));
    },
  );

  app.post(
    "/whatsapp/simulate",
    {
      schema: {
        body: z.object({ phone: z.string().min(1).max(32), text: z.string().min(1).max(1000) }),
        response: { 200: simulateResponseSchema },
      },
    },
    async (request) => {
      // The simulator can act as any phone number, so it only exists outside production.
      if (options.production) throw new AppError(404, "Not found");
      return controller.simulate(request.headers.authorization, request.body.phone, request.body.text);
    },
  );
}
