import { z } from "zod/v4";
import { clientIp } from "../../lib/client-ip.ts";
import type { AppInstance } from "../types.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import type { createCreditsController } from "../../controllers/clinic/credits.controller.ts";
import { creditPackIdSchema, creditSummarySchema } from "../../schemas/credits/credits.schema.ts";

type CreditsController = ReturnType<typeof createCreditsController>;

export function registerCreditsRoutes(app: AppInstance, controller: CreditsController) {
  app.get("/clinic/credits", { schema: { response: { 200: creditSummarySchema } } }, async (request) =>
    controller.summary(request.headers.authorization),
  );

  // Own WhatsApp number: the owner notes what they added in Meta, so we can warn before it runs out.
  app.put(
    "/clinic/credits/meta-funds",
    {
      schema: {
        body: z.object({ addedInr: z.number().int().min(1).max(10_00_000) }),
        response: { 200: creditSummarySchema },
      },
    },
    async (request) => controller.metaFunds(request.headers.authorization, request.body.addedInr),
  );

  app.post(
    "/clinic/credits/payment-link",
    {
      schema: {
        body: z
          .object({
            packId: creditPackIdSchema.optional(),
            credits: z.number().int().min(500).max(100_000).optional(),
          })
          .refine((body) => Boolean(body.packId) !== Boolean(body.credits), {
            message: "Choose a pack or a custom credit amount",
          }),
        response: { 200: z.object({ url: z.string() }) },
      },
    },
    async (request) => {
      await assertRateLimit(`billing:ip:${clientIp(request)}`, 12, 10 * 60_000);
      return controller.buy(request.headers.authorization, request.body);
    },
  );
}
