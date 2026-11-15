import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { clinicHolidaysSchema, clinicWeeklyHoursSchema } from "../../schemas/clinic/hours.schema.ts";
import { okResponseSchema } from "../../schemas/common.schema.ts";
import { requireSuperadmin } from "../../services/admin/admin-clinic.service.ts";
import type { createAuthService } from "../../services/clinic/auth.service.ts";
import { noticeNewlyClosedDays } from "../../services/clinic/closure-notice.service.ts";
import type { createDoctorService } from "../../services/clinic/doctor.service.ts";
import type { NotificationService } from "../../services/whatsapp/notification.service.ts";
import type { AppInstance } from "../types.ts";

type Deps = {
  auth: ReturnType<typeof createAuthService>;
  doctors: ReturnType<typeof createDoctorService>;
  notifications: NotificationService;
  actor: (header: string | undefined) => Promise<StaffRecord>;
};

/**
 * ClinicTurn support runs a clinic's day-to-day setup for it: clinic hours, holidays, and each
 * doctor's duty. Every change goes through the clinic's own rules, so patients are told the same
 * way they would be if the owner made it.
 */
export function registerAdminClinicCareRoutes(app: AppInstance, deps: Deps) {
  async function ownerOf(header: string | undefined, clinicId: string) {
    const staff = await deps.actor(header);
    requireSuperadmin(staff);
    const clinic = await findClinicById(clinicId);
    if (!clinic || clinic.deletedAt) throw new AppError(404, "Clinic not found");
    return { staff: { ...staff, role: "owner" as const, clinicId }, clinic };
  }

  app.put(
    "/admin/clinics/:clinicId/hours",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({ clinicWeeklyHours: clinicWeeklyHoursSchema, clinicHolidays: clinicHolidaysSchema.optional() }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => {
      const { staff, clinic } = await ownerOf(request.headers.authorization, request.params.clinicId);
      await deps.auth.updateSettings(staff, {
        name: clinic.name,
        address: clinic.address,
        phone: clinic.phone,
        turnAlertAhead: clinic.turnAlertAhead,
        clinicWeeklyHours: request.body.clinicWeeklyHours,
        ...(request.body.clinicHolidays ? { clinicHolidays: request.body.clinicHolidays } : {}),
      });
      const after = await findClinicById(clinic.id);
      if (after) await noticeNewlyClosedDays(deps.notifications, clinic, after);
      return { ok: true as const };
    },
  );

  app.patch(
    "/admin/clinics/:clinicId/doctors/:doctorId/duty",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid(), doctorId: z.string().uuid() }),
        body: z.object({ onDuty: z.boolean() }),
        response: { 200: z.object({ ok: z.literal(true), onDuty: z.boolean() }) },
      },
    },
    async (request) => {
      const { staff } = await ownerOf(request.headers.authorization, request.params.clinicId);
      return deps.doctors.setDuty(staff, request.params.doctorId, request.body.onDuty);
    },
  );
}
