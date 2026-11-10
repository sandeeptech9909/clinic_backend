import type { AppInstance } from "../types.ts";
import type { createPublicPricingController } from "../../controllers/public/pricing.controller.ts";
import { publicPricingSchema } from "../../schemas/pricing/pricing.schema.ts";

type PublicPricingController = ReturnType<typeof createPublicPricingController>;

/** The live price list for the landing page and the clinic app. No sign-in. */
export function registerPublicPricingRoutes(app: AppInstance, controller: PublicPricingController) {
  app.get("/public/pricing", { schema: { response: { 200: publicPricingSchema } } }, async (_request, reply) => {
    // Short browser/CDN cache so Admin → Pricing edits reach the landing page quickly.
    reply.header("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
    return controller.current();
  });
}
