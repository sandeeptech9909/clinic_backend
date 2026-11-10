import type { AppInstance } from "../types.ts";
import type { createAdminClinicController } from "../../controllers/admin/admin-clinic.controller.ts";
import type { createAdminAccountController } from "../../controllers/admin/admin-account.controller.ts";
import type { createAdminSupportController } from "../../controllers/admin/admin-support.controller.ts";
import type { createAdminInboxController } from "../../controllers/admin/admin-inbox.controller.ts";
import type { createAdminTemplatesController } from "../../controllers/admin/admin-templates.controller.ts";
import type { createAdminCreditsController } from "../../controllers/admin/admin-credits.controller.ts";
import type { createAdminPricingController } from "../../controllers/admin/admin-pricing.controller.ts";
import { registerAdminClinicRoutes } from "./admin-clinic.route.ts";
import { registerAdminAccountRoutes } from "./admin-account.route.ts";
import { registerAdminSupportRoutes } from "./admin-support.route.ts";
import { registerAdminInboxRoutes } from "./admin-inbox.route.ts";
import { registerAdminTemplatesRoutes } from "./admin-templates.route.ts";
import { registerAdminCreditsRoutes } from "./admin-credits.route.ts";
import { registerAdminPricingRoutes } from "./admin-pricing.route.ts";

export * from "./admin-clinic.route.ts";
export * from "./admin-account.route.ts";
export * from "./admin-support.route.ts";
export * from "./admin-inbox.route.ts";
export * from "./admin-templates.route.ts";
export * from "./admin-credits.route.ts";
export * from "./admin-pricing.route.ts";

export function registerAdminRoutes(
  app: AppInstance,
  controllers: {
    clinic: ReturnType<typeof createAdminClinicController>;
    account: ReturnType<typeof createAdminAccountController>;
    support: ReturnType<typeof createAdminSupportController>;
    inbox: ReturnType<typeof createAdminInboxController>;
    templates: ReturnType<typeof createAdminTemplatesController>;
    credits: ReturnType<typeof createAdminCreditsController>;
    pricing: ReturnType<typeof createAdminPricingController>;
  },
) {
  registerAdminClinicRoutes(app, controllers.clinic);
  registerAdminAccountRoutes(app, controllers.account);
  registerAdminSupportRoutes(app, controllers.support);
  registerAdminInboxRoutes(app, controllers.inbox);
  registerAdminTemplatesRoutes(app, controllers.templates);
  registerAdminCreditsRoutes(app, controllers.credits);
  registerAdminPricingRoutes(app, controllers.pricing);
}
