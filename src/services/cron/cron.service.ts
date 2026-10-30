import { addDays, getClinicTimeParts, timeToMinutes, weekdayOf } from "../../lib/dates.ts";
import {
  findPendingFollowUpRecalls,
  listDayAppointments,
  listPatientIdsWithAppointments,
  markFollowUpRecalled,
  purgeExpiredAppointments,
} from "../../repositories/appointment.repository.ts";
import { findClinicById, listClinicIds } from "../../repositories/clinic.repository.ts";
import { listDoctors, listSchedules } from "../../repositories/doctor.repository.ts";
import { hasTemplate, purgeMessagesBefore } from "../../repositories/message.repository.ts";
import { purgeOrphanPatients } from "../../repositories/patient.repository.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { sendPlanExpiryNotices } from "./plan-expiry.ts";

export function createCronService(notifications: NotificationService) {
  return {
    async run(now = new Date()) {
      await sendPlanExpiryNotices(now);
      const clinics = await listClinicIds();
      for (const clinicId of clinics) {
        const clinic = await findClinicById(clinicId);
        // Suspended or deactivated clinics must not send anything.
        if (!clinic || clinic.status !== "active") continue;
        // Each clinic runs on its own clock (defaults to Asia/Kolkata).
        const local = getClinicTimeParts(clinic.timezone, now);
        const doctors = (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive);
        for (const doctor of doctors) {
          const schedules = await listSchedules(doctor.id);
          if (local.minutes >= 18 * 60) {
            const tomorrow = addDays(local.date, 1);
            for (const appointment of await listDayAppointments(doctor.id, tomorrow)) {
              if (!isActive(appointment.status)) continue;
              await notifications.queueTemplate({
                clinicId: clinic.id,
                appointmentId: appointment.id,
                template: "reminder_evening",
                to: appointment.patientPhone,
                params: [tomorrow, doctor.name, String(appointment.tokenNo)],
              });
            }
          }
          const todaySchedule = schedules.find((row) => row.weekday === weekdayOf(local.date));
          if (todaySchedule && local.minutes >= timeToMinutes(todaySchedule.startTime) - 60) {
            for (const appointment of await listDayAppointments(doctor.id, local.date)) {
              if (!isActive(appointment.status)) continue;
              await notifications.queueTemplate({
                clinicId: clinic.id,
                appointmentId: appointment.id,
                template: "reminder_morning",
                to: appointment.patientPhone,
                params: [
                  appointment.patientName,
                  doctor.name,
                  String(appointment.tokenNo),
                  notifications.queueLink(clinic.slug, doctor.id, appointment.tokenNo),
                ],
              });
            }
          }
        }

        // 3. Automated WhatsApp Follow-Up Recall (Due Today)
        const pendingRecalls = await findPendingFollowUpRecalls(clinic.id, local.date, addDays(local.date, -7));
        const recallIds: string[] = [];
        for (const appt of pendingRecalls) {
          if (!appt.patientPhone) continue;
          await notifications.queueTemplate({
            clinicId: clinic.id,
            appointmentId: appt.id,
            template: "follow_up_recall",
            to: appt.patientPhone,
            params: [
              appt.patientName,
              appt.doctorName,
              "Routine Health Review",
              notifications.queueLink(clinic.slug, appt.doctorId),
            ],
          });
          recallIds.push(appt.id);
        }

        await notifications.deliverQueued(clinic.id);
        // Only mark recalled when WhatsApp actually sent — failed rows stay pending for retry.
        for (const id of recallIds) {
          if (await hasTemplate(id, "follow_up_recall")) {
            await markFollowUpRecalled(id);
          }
        }
        await purgeClinicRetention(clinic.id, clinic.retentionDays, now);
      }
      return { ok: true as const };
    },
  };
}

async function purgeClinicRetention(clinicId: string, retentionDays: number, now: Date) {
  const days = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 365;
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  const cutoffIso = cutoff.toISOString();
  await purgeExpiredAppointments(clinicId, cutoffDate);
  await purgeMessagesBefore(clinicId, cutoffIso);
  const keepPatientIds = await listPatientIdsWithAppointments(clinicId);
  await purgeOrphanPatients(clinicId, keepPatientIds, cutoffIso);
}

function isActive(status: string) {
  return status === "booked" || status === "arrived" || status === "in_consultation";
}
