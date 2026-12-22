import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import { planLimitsFor, type StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { getClinicToday, weekdayOf } from "../../lib/dates.ts";
import { maskPhone } from "../../lib/phone.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById, updateClinic } from "../../repositories/clinic.repository.ts";
import { findLeave, listDoctors, listSchedules } from "../../repositories/doctor.repository.ts";
import { listClinicAppointments } from "../../repositories/appointment.repository.ts";
import { listMessages, requeueFailedMessages } from "../../repositories/message.repository.ts";
import { visitHistoryQuerySchema } from "../../schemas/clinic/queue.schema.ts";
import { requireSuperadmin } from "../../services/admin/admin-clinic.service.ts";
import type { createQueueService } from "../../services/clinic/queue.service.ts";
import { clinicMaySend, type NotificationService } from "../../services/whatsapp/notification.service.ts";

const params = z.object({ clinicId: z.string().min(1).max(64) });
const retryBody = z.object({ messageId: z.string().min(1).max(64).optional() });

/** A failed message older than this is stale (the visit is over), so support cannot resend it. */
const RETRY_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Support acts with the owner's view of the clinic, so what it sees is what the owner would see. */
function asOwnerOf(staff: StaffRecord, clinicId: string): StaffRecord {
  return { ...staff, role: "owner", clinicId };
}

/**
 * What support needs to answer "it is not working" from a clinic: the day at a glance (who is on
 * duty, who is on leave, the line), every visit, and every WhatsApp message with its delivery state.
 */
export function registerAdminClinicSupportRoutes(
  app: AppInstance,
  deps: {
    queue: ReturnType<typeof createQueueService>;
    notifications: NotificationService;
    actor: (header: string | undefined) => Promise<StaffRecord>;
  },
) {
  async function clinicFor(header: string | undefined, clinicId: string) {
    const staff = await deps.actor(header);
    requireSuperadmin(staff);
    const clinic = await findClinicById(clinicId);
    if (!clinic) throw new AppError(404, "Clinic not found");
    return { staff, clinic };
  }

  app.get("/admin/clinics/:clinicId/today", { schema: { params } }, async (request) => {
    const { clinic } = await clinicFor(request.headers.authorization, request.params.clinicId);
    const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
    const weekday = weekdayOf(today);
    const [doctors, visits, messages] = await Promise.all([
      listDoctors(clinic.id),
      listClinicAppointments(clinic.id, { visitDate: today }),
      listMessages(clinic.id),
    ]);
    const rows = await Promise.all(
      doctors
        .filter((doctor) => doctor.isActive)
        .map(async (doctor) => {
          const [schedules, leave] = await Promise.all([listSchedules(doctor.id), findLeave(doctor.id, today)]);
          const mine = visits.filter((visit) => visit.doctorId === doctor.id);
          const count = (...statuses: string[]) => mine.filter((visit) => statuses.includes(visit.status)).length;
          return {
            id: doctor.id,
            name: doctor.name,
            onDuty: doctor.onDuty,
            onLeave: Boolean(leave),
            leaveReason: leave?.reason ?? null,
            shifts: schedules.filter((row) => row.weekday === weekday).map((row) => ({ start: row.startTime, end: row.endTime })),
            booked: count("booked"),
            waiting: count("arrived"),
            inRoom: count("in_consultation"),
            done: count("done"),
            missed: count("no_show"),
            cancelled: count("cancelled"),
          };
        }),
    );
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const recent = messages.filter((row) => row.direction === "outbound" && Date.parse(row.createdAt) >= since);
    const failed = recent.filter((row) => row.status === "failed");
    return {
      date: today,
      doctors: rows,
      visits: visits.length,
      messages24h: { sent: recent.length, failed: failed.length, queued: recent.filter((row) => row.status === "queued").length },
      lastFailure: failed[0] ? { template: failed[0].template ?? null, error: failed[0].error ?? null, at: failed[0].createdAt } : null,
    };
  });

  app.get("/admin/clinics/:clinicId/visits", { schema: { params, querystring: visitHistoryQuerySchema } }, async (request) => {
    const { staff, clinic } = await clinicFor(request.headers.authorization, request.params.clinicId);
    const { fromDate, toDate, doctorId, status, source, payment, q, page, pageSize } = request.query;
    return deps.queue.visitHistory(asOwnerOf(staff, clinic.id), { fromDate, toDate, doctorId, status, source, payment, q, page, pageSize });
  });

  app.get(
    "/admin/clinics/:clinicId/messages",
    { schema: { params, querystring: z.object({ status: z.enum(["all", "failed", "queued", "sent", "delivered", "read"]).optional() }) } },
    async (request) => {
      const { clinic } = await clinicFor(request.headers.authorization, request.params.clinicId);
      const status = request.query.status ?? "all";
      const rows = (await listMessages(clinic.id)).filter((row) => status === "all" || row.status === status);
      // Support sees the delivery state and the error, never a patient's full number.
      return { items: rows.map((row) => ({ ...row, to: row.to ? maskPhone(row.to) : null })) };
    },
  );

  // The desk may type its own WhatsApp messages only once ClinicTurn allows it. Until then the chat
  // shows the patient and the bot; every automatic message still goes.
  app.patch(
    "/admin/clinics/:clinicId/chat-replies",
    { schema: { params, body: z.object({ allowed: z.boolean() }), response: { 200: z.object({ ok: z.literal(true), allowed: z.boolean() }) } } },
    async (request) => {
      const { staff, clinic } = await clinicFor(request.headers.authorization, request.params.clinicId);
      const { allowed } = request.body;
      if (allowed && !planLimitsFor(clinic).allowDedicatedWhatsApp) throw new AppError(409, "WhatsApp chats are on Pro and Enterprise. Change the plan first.");
      await updateClinic(clinic.id, { chatRepliesAllowed: allowed });
      await writeAudit({ clinicId: clinic.id, actor: staff.id, action: allowed ? "chat_replies.allowed" : "chat_replies.stopped", entity: "clinic", entityId: clinic.id });
      return { ok: true as const, allowed };
    },
  );

  // Retry one failed message (messageId) or every failed one from the last 48 hours. The normal
  // sender then picks them up, so credits, templates and the 24-hour window rules all still apply.
  app.post("/admin/clinics/:clinicId/messages/retry", { schema: { params, body: retryBody } }, async (request) => {
    const { staff, clinic } = await clinicFor(request.headers.authorization, request.params.clinicId);
    if (!clinicMaySend(clinic)) {
      throw new AppError(409, "This clinic is suspended, archived or its plan has lapsed, so WhatsApp is off. Reactivate it first.");
    }
    const since = new Date(Date.now() - RETRY_WINDOW_MS).toISOString();
    const requeued = await requeueFailedMessages(clinic.id, since, request.body.messageId);
    if (request.body.messageId && requeued === 0) {
      throw new AppError(409, "This message is no longer failed, or is older than 48 hours");
    }
    if (requeued > 0) await deps.notifications.deliverQueued(clinic.id);
    request.log.info({ clinicId: clinic.id, by: staff.id, requeued }, "admin retried failed WhatsApp");
    return { requeued };
  });
}
