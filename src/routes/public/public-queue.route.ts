import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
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
      assertRateLimit(`public:${request.ip}`, 240, 60_000);
      return controller.publicQueue(request.params.clinicSlug, request.params.doctorId, request.query.token);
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
      assertRateLimit(`public:${request.ip}`, 240, 60_000);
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
      assertRateLimit(`public:${request.ip}`, 240, 60_000);
      return controller.publicQueue(request.params.clinicSlug, undefined, request.query.token);
    },
  );
}
