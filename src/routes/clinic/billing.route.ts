import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { settingsResponseSchema } from "../../schemas/clinic/auth.schema.ts";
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
      assertRateLimit(`billing:ip:${request.ip}`, 12, 10 * 60_000);
      return controller.subscribe(request.headers.authorization, request.body.plan);
    },
  );
}
