import { recordedWrite } from "../lib/activity.ts";
import { writeAudit } from "../repositories/audit.repository.ts";
import { dentalLabMayOpen, hasPermission, permissionsForRoute } from "../lib/permissions.ts";
import { AppError } from "../lib/errors.ts";
import { registerFeedbackRoutes } from "./clinic/feedback.route.ts";
import { createFeedbackService } from "../services/clinic/feedback.service.ts";
import { registerRxTemplateRoutes } from "./clinic/rx-template.route.ts";
import { registerRxLibraryRoutes } from "./clinic/rx-library.route.ts";
import { registerAiRoutes, registerImportRoutes } from "./clinic/ai.route.ts";
import { registerPatientDataRoutes } from "./clinic/patient-data.route.ts";
import { createPatientDataService } from "../services/clinic/patient-data.service.ts";
import { registerCareRoutes, registerClinicOpsRoutes, registerInsightRoutes, registerSignupPhoneRoutes } from "./clinic/care.route.ts";
import { createSignupPhoneService } from "../services/clinic/signup-phone.service.ts";
import { createCareService } from "../services/clinic/care.service.ts";
import { createClinicOpsService } from "../services/clinic/clinic-ops.service.ts";
import { createRxTemplateService } from "../services/clinic/rx-template.service.ts";
import { createRxLibraryService } from "../services/clinic/rx-library.service.ts";
import { registerClientErrorRoutes } from "./clinic/client-error.route.ts";
import { registerSyncRoutes } from "./clinic/sync.route.ts";
import { registerAdminClinicCareRoutes } from "./admin/admin-clinic-care.route.ts";
import { noticeNewlyClosedDays } from "../services/clinic/closure-notice.service.ts";
import type { Env } from "../config/env.ts";
import type { AppInstance } from "./types.ts";
import { createAdminClinicService } from "../services/admin/admin-clinic.service.ts";
import { createAdminAccountService } from "../services/admin/admin-account.service.ts";
import type { createAuthService } from "../services/clinic/auth.service.ts";
import type { createDoctorService } from "../services/clinic/doctor.service.ts";
import type { createBookingService } from "../services/clinic/booking.service.ts";
import type { createQueueService } from "../services/clinic/queue.service.ts";
import type { createBotService } from "../services/whatsapp/bot.service.ts";
import type { createCronService } from "../services/cron/cron.service.ts";
import type { createHealthService } from "../services/health/health.service.ts";
import type { NotificationService } from "../services/whatsapp/notification.service.ts";

import { createAdminClinicController } from "../controllers/admin/admin-clinic.controller.ts";
import { createAdminAccountController } from "../controllers/admin/admin-account.controller.ts";
import { createAuthController } from "../controllers/clinic/auth.controller.ts";
import { createSettingsController } from "../controllers/clinic/settings.controller.ts";
import { createDoctorController } from "../controllers/clinic/doctor.controller.ts";
import { createQueueController } from "../controllers/clinic/queue.controller.ts";
import { createPatientController } from "../controllers/clinic/patient.controller.ts";
import { createPatientHistoryService } from "../services/clinic/patient-history.service.ts";
import { registerReportRoutes } from "./clinic/reports.route.ts";
import { createReportService } from "../services/clinic/report.service.ts";
import { createPatientPrivacyService } from "../services/clinic/patient-privacy.service.ts";
import { createMessageController } from "../controllers/clinic/message.controller.ts";
import { createPublicQueueController } from "../controllers/public/public-queue.controller.ts";
import { createWhatsAppController } from "../controllers/whatsapp/whatsapp.controller.ts";
import { createCronController } from "../controllers/cron/cron.controller.ts";
import { createHealthController } from "../controllers/health/health.controller.ts";
import { createUploadController } from "../controllers/clinic/upload.controller.ts";
import { createUploadService } from "../services/clinic/upload.service.ts";
import { createBillingController } from "../controllers/clinic/billing.controller.ts";
import { createBillingService } from "../services/clinic/billing.service.ts";
import {
  createCreditPaymentLink,
  createManualCreditPaymentLink,
  createPaymentService,
  onlinePaymentAvailable,
} from "../services/clinic/payment.service.ts";
import { createCreditService } from "../services/clinic/credit.service.ts";
import { createCreditsController } from "../controllers/clinic/credits.controller.ts";
import { createOrgController } from "../controllers/clinic/org.controller.ts";
import { createOrgService } from "../services/clinic/org.service.ts";
import { createAdminCreditsController } from "../controllers/admin/admin-credits.controller.ts";
import { createAdminPricingController } from "../controllers/admin/admin-pricing.controller.ts";
import { createPublicPricingController } from "../controllers/public/pricing.controller.ts";
import { createPricingService } from "../services/pricing/pricing.service.ts";
import { registerPublicPricingRoutes } from "./public/pricing.route.ts";
import { registerDemoRoutes } from "./public/demo.route.ts";
import { createDemoService } from "../services/demo/demo.service.ts";
import { createSupportController } from "../controllers/clinic/support.controller.ts";
import { createSupportService } from "../services/clinic/support.service.ts";
import { createAdminSupportController } from "../controllers/admin/admin-support.controller.ts";
import { createAdminSupportService } from "../services/admin/admin-support.service.ts";
import { createInboxController } from "../controllers/clinic/inbox.controller.ts";
import { createStaffController } from "../controllers/clinic/staff.controller.ts";
import { createStaffService } from "../services/clinic/staff.service.ts";
import { createInboxService } from "../services/clinic/inbox.service.ts";
import { createAdminInboxController } from "../controllers/admin/admin-inbox.controller.ts";
import { createAdminInboxService } from "../services/admin/admin-inbox.service.ts";
import { createAdminTemplatesController } from "../controllers/admin/admin-templates.controller.ts";
import { createClinicTemplatesController } from "../controllers/clinic/templates.controller.ts";
import { createTemplateAdminService } from "../services/whatsapp/template-admin.service.ts";
import type { StorageService } from "../services/storage/r2-storage.service.ts";

import { registerAdminClinicSupportRoutes } from "./admin/admin-clinic-support.route.ts";
import { registerAdminRoutes } from "./admin/index.ts";
import { registerClinicRoutes } from "./clinic/index.ts";
import { registerPublicQueueRoutes } from "./public/public-queue.route.ts";
import { registerBookingOtpRoutes, registerPublicBookingRoutes, registerVisitChangeRoutes } from "./public/public-booking.route.ts";
import { createBookingOtpService } from "../services/public/booking-otp.service.ts";
import { createVisitChangeService } from "../services/public/visit-change.service.ts";
import { createPublicBookingService } from "../services/public/public-booking.service.ts";
import { createLabService } from "../services/lab/lab.service.ts";
import { registerLabRoutes } from "./clinic/lab.route.ts";
import { registerDentalLabRoutes } from "./dental-lab/dental-lab.route.ts";
import { registerAdminDentalLabRoutes } from "./admin/admin-dental-lab.route.ts";
import { registerAdminLabRoutes } from "./admin/admin-lab.route.ts";
import { createAdminLabService } from "../services/admin/admin-lab.service.ts";
import { createAdminDentalLabService } from "../services/admin/admin-dental-lab.service.ts";
import { createDentalLabService } from "../services/dental-lab/dental-lab.service.ts";
import { registerReferralRoutes } from "./clinic/referral.route.ts";
import { createReferralService } from "../services/clinic/referral.service.ts";
import { registerWhatsAppRoutes } from "./whatsapp/whatsapp.route.ts";
import { registerCronRoutes } from "./cron/cron.route.ts";
import { registerHealthRoutes } from "./health/health.route.ts";

export type { AppInstance } from "./types.ts";

type Services = {
  env: Env;
  health: ReturnType<typeof createHealthService>;
  auth: ReturnType<typeof createAuthService>;
  doctors: ReturnType<typeof createDoctorService>;
  booking: ReturnType<typeof createBookingService>;
  queue: ReturnType<typeof createQueueService>;
  bot: ReturnType<typeof createBotService>;
  cron: ReturnType<typeof createCronService>;
  notifications: NotificationService;
  storage: StorageService;
};

export function registerApiRoutes(app: AppInstance, services: Services) {
  // Every login except a lab's collector. A collector reaches only /auth/me, its password and the
  // lab routes, where the service lets it see and update just the visits it is sent on.
  const anyActor = (header: string | undefined) => services.auth.requireStaff(header);
  const actor = async (header: string | undefined) => {
    const staff = await anyActor(header);
    if (staff.role === "collector") throw new AppError(403, "Collector logins open only the collections screen.");
    return staff;
  };
  // Every desk change goes into the owner's activity log once it succeeds: who, what, and on which
  // visit or patient. Recorded here, so no service has to remember it. A failed log never fails the request.
  app.addHook("onResponse", async (request, reply) => {
    if (request.method === "GET" || reply.statusCode >= 400) return;
    const write = recordedWrite(request.method, request.routeOptions.url);
    if (!write || !request.headers.authorization) return;
    try {
      const staff = await services.auth.requireStaff(request.headers.authorization);
      if (!staff.clinicId || staff.role === "superadmin") return;
      const params = (request.params ?? {}) as Record<string, string>;
      const body = (request.body && typeof request.body === "object" ? request.body : null) as Record<string, unknown> | null;
      await writeAudit({
        clinicId: staff.clinicId,
        actor: staff.id,
        action: write.action,
        entity: write.entity,
        entityId: write.idParam ? (params[write.idParam] ?? null) : write.entity === "clinic" ? staff.clinicId : null,
        detail: write.detail ? write.detail(body) : null,
      });
    } catch (error) {
      request.log.warn({ err: error }, "activity log write failed");
    }
  });

  // Pages the owner switched off for a reception or doctor login are closed here, before any route
  // runs, not only hidden in the menu. The login check is cached, so this costs no extra lookups.
  app.addHook("preHandler", async (request) => {
    const url = request.routeOptions.url;
    const needed = permissionsForRoute(url);
    const header = request.headers.authorization ?? (typeof request.headers.cookie === "string" ? request.headers.cookie : undefined);
    if (!header) return; // The route's own sign-in check answers 401.
    // Only routes that may be closed to someone need the login read here.
    if (!needed && dentalLabMayOpen(url) && !url?.startsWith("/dental-lab")) return;
    let staff;
    try {
      staff = await services.auth.requireStaff(header);
    } catch {
      return; // Same: let the route answer for a bad or expired login.
    }
    // A dental lab's logins open only the lab desk and their account pages, never a clinic's desk.
    if (staff.accountKind === "dental_lab" && !dentalLabMayOpen(url)) {
      throw new AppError(403, "This page is for clinics. A dental lab works from its lab desk.");
    }
    if (!needed) return;
    if (staff.role !== "receptionist" && staff.role !== "doctor") return;
    if (!needed.some((permission) => hasPermission(staff, permission))) {
      throw new AppError(403, "The clinic owner has not given you access to this.");
    }
  });

  const adminClinicService = createAdminClinicService(services.doctors);
  const adminAccountService = createAdminAccountService();

  const adminClinicCtrl = createAdminClinicController(adminClinicService, actor);
  const adminAccountCtrl = createAdminAccountController(adminAccountService, actor);
  const authCtrl = createAuthController(services.auth, anyActor);
  const orgService = createOrgService({
    sessionFor: (staff) => services.auth.settings(staff),
  });
  const orgCtrl = createOrgController(orgService, actor);
  const labService = createLabService(services.notifications, services.env.SESSION_SECRET, services.env.API_PUBLIC_URL);
  const settingsCtrl = createSettingsController(services.auth, actor, async (before, after) => {
    await noticeNewlyClosedDays(services.notifications, before, after);
    // A lab's collection counters are made from its hours the first time they are saved.
    await labService.ensureCounters(after.id);
  });
  const doctorCtrl = createDoctorController(services.doctors, actor);
  const queueCtrl = createQueueController(services.queue, services.booking, actor);
  const patientCtrl = createPatientController(services.queue, actor, createPatientPrivacyService(), createPatientHistoryService());
  const messageCtrl = createMessageController(services.queue, actor);
  const publicQueueCtrl = createPublicQueueController(services.queue, services.env.SESSION_SECRET);
  const uploadCtrl = createUploadController(createUploadService(services.storage), actor);
  const billingCtrl = createBillingController(createBillingService(), createPaymentService(), services.auth, actor);
  const supportCtrl = createSupportController(createSupportService(), actor);
  const adminSupportCtrl = createAdminSupportController(createAdminSupportService(), actor);
  const inboxCtrl = createInboxController(createInboxService(), actor);
  const staffCtrl = createStaffController(createStaffService(), actor);
  const adminInboxCtrl = createAdminInboxController(createAdminInboxService(), actor);
  const creditService = createCreditService({
    creditPaymentLink: createCreditPaymentLink,
    manualCreditPaymentLink: createManualCreditPaymentLink,
    onlinePaymentAvailable,
  });
  const creditsCtrl = createCreditsController(creditService, actor);
  const adminCreditsCtrl = createAdminCreditsController(creditService, actor);
  const pricingService = createPricingService();
  const adminPricingCtrl = createAdminPricingController(pricingService, actor);
  const publicPricingCtrl = createPublicPricingController(pricingService);
  const templateAdmin = createTemplateAdminService(services.env);
  const adminTemplatesCtrl = createAdminTemplatesController(templateAdmin, actor);
  const clinicTemplatesCtrl = createClinicTemplatesController(templateAdmin, actor);
  const whatsappCtrl = createWhatsAppController(services.bot, services.notifications, actor);
  const cronCtrl = createCronController(services.cron, services.env.CRON_SECRET);
  const healthCtrl = createHealthController(services.health);

  // Health
  registerHealthRoutes(app, healthCtrl);

  // Admin
  registerAdminRoutes(app, {
    clinic: adminClinicCtrl,
    account: adminAccountCtrl,
    support: adminSupportCtrl,
    inbox: adminInboxCtrl,
    templates: adminTemplatesCtrl,
    credits: adminCreditsCtrl,
    pricing: adminPricingCtrl,
  });
  registerAdminClinicSupportRoutes(app, { queue: services.queue, notifications: services.notifications, actor });
  registerAdminClinicCareRoutes(app, {
    auth: services.auth,
    doctors: services.doctors,
    notifications: services.notifications,
    actor,
  });

  // Clinic Desk
  registerClinicRoutes(app, {
    auth: authCtrl,
    settings: settingsCtrl,
    doctor: doctorCtrl,
    queue: queueCtrl,
    patient: patientCtrl,
    message: messageCtrl,
    upload: uploadCtrl,
    billing: billingCtrl,
    support: supportCtrl,
    inbox: inboxCtrl,
    staff: staffCtrl,
    templates: clinicTemplatesCtrl,
    credits: creditsCtrl,
    org: orgCtrl,
  });

  registerReportRoutes(app, createReportService(), actor);
  registerReferralRoutes(app, createReferralService(), actor);
  registerRxTemplateRoutes(app, createRxTemplateService(), actor);
  registerRxLibraryRoutes(app, createRxLibraryService(), actor);
  registerCareRoutes(app, createCareService(), actor);
  registerClinicOpsRoutes(app, createClinicOpsService(), actor);
  registerInsightRoutes(app, services.notifications, actor);
  registerAiRoutes(app, actor);
  registerImportRoutes(app, actor, (staff, input) => services.queue.createPatient(staff, input));
  registerPatientDataRoutes(app, createPatientDataService(), actor);
  registerFeedbackRoutes(app, createFeedbackService(), actor);
  registerSyncRoutes(app, anyActor);
  registerClientErrorRoutes(app, actor);

  // Public Queue
  registerPublicQueueRoutes(app, publicQueueCtrl);
  const bookingOtp = createBookingOtpService(services.notifications, { production: services.env.NODE_ENV === "production" });
  registerPublicBookingRoutes(
    app,
    createPublicBookingService(services.booking, services.notifications, labService, { requirePhoneCheck: true, codeChannel: bookingOtp.channel }),
  );
  registerBookingOtpRoutes(app, bookingOtp);
  registerSignupPhoneRoutes(
    app,
    createSignupPhoneService(services.notifications, { secret: services.env.SESSION_SECRET, production: services.env.NODE_ENV === "production" }),
  );

  registerVisitChangeRoutes(app, createVisitChangeService(services.booking, services.notifications));
  registerLabRoutes(app, labService, anyActor);
  registerAdminDentalLabRoutes(app, createAdminDentalLabService(), actor);
  registerAdminLabRoutes(app, createAdminLabService(), actor);
  const dentalLab = createDentalLabService(services.notifications, services.env.SESSION_SECRET, services.env.API_PUBLIC_URL);
  // The dental lab's own desk: a product of its own, nothing shared with a clinic.
  registerDentalLabRoutes(app, dentalLab, actor);
  registerPublicPricingRoutes(app, publicPricingCtrl);
  registerDemoRoutes(app, { demo: createDemoService({ production: services.env.NODE_ENV === "production" }), actor });

  // WhatsApp
  registerWhatsAppRoutes(app, whatsappCtrl, {
    verifyToken: services.env.WHATSAPP_VERIFY_TOKEN,
    appSecret: services.env.WHATSAPP_APP_SECRET,
    production: services.env.NODE_ENV === "production",
  });

  // Cron
  registerCronRoutes(app, cronCtrl);
}
