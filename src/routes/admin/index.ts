import type { AppInstance } from "../types.ts";
import type { createAdminClinicController } from "../../controllers/admin/admin-clinic.controller.ts";
import type { createAdminAccountController } from "../../controllers/admin/admin-account.controller.ts";
import type { createAdminSupportController } from "../../controllers/admin/admin-support.controller.ts";
import type { createAdminInboxController } from "../../controllers/admin/admin-inbox.controller.ts";
import { registerAdminClinicRoutes } from "./admin-clinic.route.ts";
import { registerAdminAccountRoutes } from "./admin-account.route.ts";
import { registerAdminSupportRoutes } from "./admin-support.route.ts";
import { registerAdminInboxRoutes } from "./admin-inbox.route.ts";

export * from "./admin-clinic.route.ts";
export * from "./admin-account.route.ts";
export * from "./admin-support.route.ts";
export * from "./admin-inbox.route.ts";

export function registerAdminRoutes(
  app: AppInstance,
  controllers: {
    clinic: ReturnType<typeof createAdminClinicController>;
    account: ReturnType<typeof createAdminAccountController>;
    support: ReturnType<typeof createAdminSupportController>;
    inbox: ReturnType<typeof createAdminInboxController>;
  },
) {
  registerAdminClinicRoutes(app, controllers.clinic);
  registerAdminAccountRoutes(app, controllers.account);
  registerAdminSupportRoutes(app, controllers.support);
  registerAdminInboxRoutes(app, controllers.inbox);
}
