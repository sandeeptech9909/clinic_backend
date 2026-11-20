import type { AppInstance } from "../types.ts";
import type { createAuthController } from "../../controllers/clinic/auth.controller.ts";
import type { createSettingsController } from "../../controllers/clinic/settings.controller.ts";
import type { createDoctorController } from "../../controllers/clinic/doctor.controller.ts";
import type { createQueueController } from "../../controllers/clinic/queue.controller.ts";
import type { createPatientController } from "../../controllers/clinic/patient.controller.ts";
import type { createMessageController } from "../../controllers/clinic/message.controller.ts";
import type { createUploadController } from "../../controllers/clinic/upload.controller.ts";
import type { createBillingController } from "../../controllers/clinic/billing.controller.ts";
import type { createSupportController } from "../../controllers/clinic/support.controller.ts";
import type { createInboxController } from "../../controllers/clinic/inbox.controller.ts";
import type { createStaffController } from "../../controllers/clinic/staff.controller.ts";
import type { createClinicTemplatesController } from "../../controllers/clinic/templates.controller.ts";
import type { createCreditsController } from "../../controllers/clinic/credits.controller.ts";
import type { createOrgController } from "../../controllers/clinic/org.controller.ts";

import { registerAuthRoutes } from "./auth.route.ts";
import { registerSettingsRoutes } from "./settings.route.ts";
import { registerDoctorRoutes } from "./doctor.route.ts";
import { registerQueueRoutes } from "./queue.route.ts";
import { registerPatientRoutes } from "./patient.route.ts";
import { registerMessageRoutes } from "./message.route.ts";
import { registerUploadRoutes } from "./upload.route.ts";
import { registerBillingRoutes } from "./billing.route.ts";
import { registerCreditsRoutes } from "./credits.route.ts";
import { registerSupportRoutes } from "./support.route.ts";
import { registerInboxRoutes } from "./inbox.route.ts";
import { registerStaffRoutes } from "./staff.route.ts";
import { registerClinicTemplatesRoutes } from "./templates.route.ts";
import { registerOrgRoutes } from "./org.route.ts";

export * from "./auth.route.ts";
export * from "./settings.route.ts";
export * from "./doctor.route.ts";
export * from "./queue.route.ts";
export * from "./patient.route.ts";
export * from "./message.route.ts";
export * from "./upload.route.ts";
export * from "./billing.route.ts";
export * from "./support.route.ts";
export * from "./inbox.route.ts";
export * from "./staff.route.ts";
export * from "./templates.route.ts";
export * from "./credits.route.ts";

export function registerClinicRoutes(
  app: AppInstance,
  controllers: {
    auth: ReturnType<typeof createAuthController>;
    settings: ReturnType<typeof createSettingsController>;
    doctor: ReturnType<typeof createDoctorController>;
    queue: ReturnType<typeof createQueueController>;
    patient: ReturnType<typeof createPatientController>;
    message: ReturnType<typeof createMessageController>;
    upload: ReturnType<typeof createUploadController>;
    billing: ReturnType<typeof createBillingController>;
    support: ReturnType<typeof createSupportController>;
    inbox: ReturnType<typeof createInboxController>;
    staff: ReturnType<typeof createStaffController>;
    templates: ReturnType<typeof createClinicTemplatesController>;
    credits: ReturnType<typeof createCreditsController>;
    org: ReturnType<typeof createOrgController>;
  },
) {
  registerAuthRoutes(app, controllers.auth);
  registerSettingsRoutes(app, controllers.settings);
  registerDoctorRoutes(app, controllers.doctor);
  registerQueueRoutes(app, controllers.queue);
  registerPatientRoutes(app, controllers.patient);
  registerMessageRoutes(app, controllers.message);
  registerUploadRoutes(app, controllers.upload);
  registerBillingRoutes(app, controllers.billing);
  registerSupportRoutes(app, controllers.support);
  registerInboxRoutes(app, controllers.inbox);
  registerStaffRoutes(app, controllers.staff);
  registerClinicTemplatesRoutes(app, controllers.templates);
  registerCreditsRoutes(app, controllers.credits);
  registerOrgRoutes(app, controllers.org);
}
