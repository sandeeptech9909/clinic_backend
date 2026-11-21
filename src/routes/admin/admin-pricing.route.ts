import type { AppInstance } from "../types.ts";
import type { createAdminPricingController } from "../../controllers/admin/admin-pricing.controller.ts";
import { adminPricingSchema, pricingUpdateSchema } from "../../schemas/pricing/pricing.schema.ts";

type AdminPricingController = ReturnType<typeof createAdminPricingController>;

export function registerAdminPricingRoutes(app: AppInstance, controller: AdminPricingController) {
  app.get("/admin/pricing", { schema: { response: { 200: adminPricingSchema } } }, async (request) =>
    controller.get(request.headers.authorization),
  );

  app.put(
    "/admin/pricing",
    { schema: { body: pricingUpdateSchema, response: { 200: adminPricingSchema } } },
    async (request) => controller.update(request.headers.authorization, request.body),
  );

  // Saves the code's default prices and seats over the stored list, after new prices ship.
  app.post("/admin/pricing/reset", { schema: { response: { 200: adminPricingSchema } } }, async (request) =>
    controller.reset(request.headers.authorization),
  );
}
