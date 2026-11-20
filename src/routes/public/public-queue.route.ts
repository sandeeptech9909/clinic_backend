import { z } from "zod/v4";
import { clientIp } from "../../lib/client-ip.ts";
import type { AppInstance } from "../types.ts";
import { AppError } from "../../lib/errors.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { publicQueueResponseSchema } from "../../schemas/public/public-queue.schema.ts";
import type { createPublicQueueController } from "../../controllers/public/public-queue.controller.ts";

type PublicQueueController = ReturnType<typeof createPublicQueueController>;

export function registerPublicQueueRoutes(app: AppInstance, controller: PublicQueueController) {
  app.get(
    "/public/queue/:clinicSlug/:doctorId",
    {
      schema: {
        params: z.object({ clinicSlug: z.string().max(60), doctorId: z.string().max(64) }),
        querystring: z.object({ token: z.coerce.number().int().min(1).max(100000).optional() }),
        response: { 200: publicQueueResponseSchema },
      },
    },
    async (request) => {
      // Many patients share one clinic Wi-Fi address, so this is per address and generous.
      await assertRateLimit(`public:${clientIp(request)}`, 240, 60_000);
      return controller.publicQueue(request.params.clinicSlug, request.params.doctorId, request.query.token);
    },
  );

  app.get(
    "/public/rx",
    // In the query string: the router caps path parameters at 100 characters, and request logs drop the query.
    { schema: { querystring: z.object({ token: z.string().min(20).max(400) }) } },
    async (request, reply) => {
      await assertRateLimit(`rx:${clientIp(request)}`, 60, 60_000);
      const pdf = await controller.prescriptionPdf(request.query.token);
      if (!pdf) throw new AppError(404, "This prescription link is not valid");
      return reply
        .type("application/pdf")
        .header("Content-Disposition", 'inline; filename="prescription.pdf"')
        .send(pdf);
    },
  );

  app.get(
    "/public/invoice",
    { schema: { querystring: z.object({ t: z.string().min(20).max(400) }) } },
    async (request, reply) => {
      await assertRateLimit(`invoice:${clientIp(request)}`, 60, 60_000);
      const pdf = await controller.invoicePdf(request.query.t);
      if (!pdf) throw new AppError(404, "This receipt link is not valid or has expired.");
      return reply
        .type("application/pdf")
        .header("Content-Disposition", 'inline; filename="receipt.pdf"')
        .header("Cache-Control", "private, no-store")
        .send(pdf);
    },
  );

  app.get(
    "/public/tv/:clinicSlug/:doctorId",
    {
      schema: {
        params: z.object({ clinicSlug: z.string().max(60), doctorId: z.string().max(64) }),
        response: { 200: publicQueueResponseSchema },
      },
    },
    async (request) => {
      await assertRateLimit(`public:${clientIp(request)}`, 240, 60_000);
      return controller.publicTv(request.params.clinicSlug, request.params.doctorId);
    },
  );

  app.get(
    "/public/queue/:clinicSlug",
    {
      schema: {
        params: z.object({ clinicSlug: z.string().max(60) }),
        querystring: z.object({ token: z.coerce.number().int().min(1).max(100000).optional() }),
        response: { 200: publicQueueResponseSchema },
      },
    },
    async (request) => {
      // Many patients share one clinic Wi-Fi address, so this is per address and generous.
      await assertRateLimit(`public:${clientIp(request)}`, 240, 60_000);
      return controller.publicQueue(request.params.clinicSlug, undefined, request.query.token);
    },
  );
}
