import { clinicOpenWindowsForDate } from "../clinic/booking.service.ts";
import { doctorNameWithoutTitle, type ClinicAutomation } from "../../domain.ts";
import { clinicBookingLink } from "../../lib/booking-link.ts";
import { addDays, addMonths, formatClinicDate, getClinicTimeParts, timeToMinutes, weekdayOf } from "../../lib/dates.ts";
import { isTrialExpired } from "../../lib/subscription.ts";
import {
  autoClosePastAppointments,
  clinicDayTotals,
  findDueRefills,
  findPendingFollowUpRecalls,
  findRecentNoShows,
  hasAnyUpcomingVisit,
  hasUpcomingVisit,
  listDayAppointments,
  listPatientIdsWithAppointments,
  markFollowUpBooked,
  markFollowUpRecalled,
  markRefillSent,
  purgeExpiredAppointments,
  type AppointmentRecord,
} from "../../repositories/appointment.repository.ts";
import { claimDailySummary, findClinicById, listClinicIds, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { findLeave, listDoctors, listSchedules } from "../../repositories/doctor.repository.ts";
import { hasTemplate, purgeMessagesBefore } from "../../repositories/message.repository.ts";
import {
  advancePatientRecall,
  hasMessagingOptOut,
  listDueRecalls,
  purgeOrphanPatients,
} from "../../repositories/patient.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import { sendDailySummaryEmail } from "../email/mail.service.ts";
import { checkSystemHealth, recordCronHeartbeat } from "./system-alerts.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { outreachFlagOn } from "../../whatsapp/template-catalog.ts";
import { sendPlanExpiryNotices } from "./plan-expiry.ts";
import { purgeAbandonedUnverifiedSignups } from "./purge-unverified-signups.ts";
import { runEnterpriseAutomations } from "./enterprise-automations.ts";

/** Someone who booked a moment ago just got a confirmation. A reminder on top of it is noise. */
const REMINDER_MIN_LEAD_MS = 2 * 60 * 60 * 1000;
/** Tomorrow's reminder goes out between 6 pm and 9 pm, clinic time. */
const TOMORROW_REMINDER_FROM = 18 * 60;
const TOMORROW_REMINDER_UNTIL = 21 * 60;

function dueForReminder(appointment: AppointmentRecord, now: Date) {
  // Arrived or in-consultation patients are already at the clinic.
  if (appointment.status !== "booked") return false;
  return now.getTime() - new Date(appointment.createdAt).getTime() >= REMINDER_MIN_LEAD_MS;
}

async function runClinic(notifications: NotificationService, clinicId: string, now: Date) {
  const clinic = await findClinicById(clinicId);
  // Suspended or deactivated clinics must not send anything.
  if (!clinic || clinic.status !== "active") return;
  // Each clinic runs on its own clock (defaults to Asia/Kolkata).
  const local = getClinicTimeParts(clinic.timezone, now);
  // Open visits from past days would otherwise answer the patient's next STATUS or CANCEL.
  await autoClosePastAppointments(clinic.id, local.date);

  // A lapsed plan keeps its data, but platform WhatsApp messages stop until it is renewed.
  if (!isTrialExpired(clinic, now)) {
    await sendClinicMessages(notifications, clinic, local, now);
    await sendDailySummary(clinic, local);
    await runEnterpriseAutomations(notifications, clinic, local, now);
  }
  await purgeClinicRetention(clinic.id, clinic.retentionDays, now);
}

async function sendClinicMessages(
  notifications: NotificationService,
  clinic: ClinicRecord,
  local: { date: string; minutes: number },
  now: Date,
) {
  const doctors = (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive);
  for (const doctor of doctors) {
    // The evening before, while people still read messages: not late at night.
    if (local.minutes >= TOMORROW_REMINDER_FROM && local.minutes < TOMORROW_REMINDER_UNTIL) {
      const tomorrow = addDays(local.date, 1);
      // Patients on a leave day, or a day the clinic closed, already got a notice to pick another day.
      if (clinicOpenWindowsForDate(clinic, tomorrow) !== "closed" && !(await findLeave(doctor.id, tomorrow))) {
        for (const appointment of await listDayAppointments(doctor.id, tomorrow)) {
          if (!dueForReminder(appointment, now)) continue;
          await notifications.queueTemplate({
            clinicId: clinic.id,
            appointmentId: appointment.id,
            template: "visit_reminder_tomorrow",
            to: appointment.patientPhone,
            params: [
              formatClinicDate(tomorrow, clinic.dateFormat, { monthStyle: "short" }),
              doctor.name,
              String(appointment.tokenNo),
            ],
          });
        }
      }
    }
    // A doctor can have several shifts a day: remind from before the first until the last ends.
    const todayShifts = (await listSchedules(doctor.id)).filter((row) => row.weekday === weekdayOf(local.date));
    if (todayShifts.length === 0) continue;
    const firstStart = Math.min(...todayShifts.map((row) => timeToMinutes(row.startTime)));
    const lastEnd = Math.max(...todayShifts.map((row) => timeToMinutes(row.endTime)));
    if (local.minutes < firstStart - 60 || local.minutes >= lastEnd) continue;
    if (clinicOpenWindowsForDate(clinic, local.date) === "closed") continue;
    if (await findLeave(doctor.id, local.date)) continue;
    for (const appointment of await listDayAppointments(doctor.id, local.date)) {
      // Walk-ins are standing at the desk.
      if (appointment.source === "walkin" || !dueForReminder(appointment, now)) continue;
      await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId: appointment.id,
        template: "visit_reminder_today",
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

  // 3. Automated WhatsApp Follow-Up Recall (Due Today)
  const pendingRecalls = await findPendingFollowUpRecalls(clinic.id, local.date, addDays(local.date, -7));
  const recallIds: string[] = [];
  for (const appt of pendingRecalls) {
    if (!appt.patientPhone) continue;
    // Already rebooked at the desk or on WhatsApp: there is nothing to recall them for.
    if (await hasUpcomingVisit(appt.patientId, appt.doctorId, local.date)) {
      await markFollowUpBooked(appt.id);
      continue;
    }
    await notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId: appt.id,
      template: "follow_up_recall",
      to: appt.patientPhone,
      params: [
        appt.patientName,
        doctorNameWithoutTitle(appt.doctorName),
        // Follow-up notes are written for staff, so they stay out of the patient's message.
        "Routine Health Review",
        clinicBookingLink(clinic),
      ],
    });
    recallIds.push(appt.id);
  }

  await sendOutreach(notifications, clinic, local);

  await notifications.deliverQueued(clinic.id);
  // Only mark recalled when WhatsApp actually sent — failed rows stay pending for retry.
  for (const id of recallIds) {
    if (await hasTemplate(id, "follow_up_recall")) {
      await markFollowUpRecalled(id);
    }
  }
}

/** These go to Meta as new templates, and fail until Meta has approved them. See SPEC.md. */
function outreachTemplatesReady() {
  return outreachFlagOn() || !process.env.WHATSAPP_TOKEN;
}

const OUTREACH_FROM_MINUTES = 9 * 60;
const OUTREACH_UNTIL_MINUTES = 20 * 60;

/** Messages the patient did not directly ask for: daytime only, and STOP ends them. */
async function sendOutreach(
  notifications: NotificationService,
  clinic: ClinicRecord,
  local: { date: string; minutes: number },
) {
  if (!outreachTemplatesReady()) return;
  if (local.minutes < OUTREACH_FROM_MINUTES || local.minutes >= OUTREACH_UNTIL_MINUTES) return;
  const on = (name: keyof ClinicAutomation) => clinic.automation[name];
  const link = clinicBookingLink(clinic);

  if (on("noShowRebook")) {
    for (const visit of await findRecentNoShows(clinic.id, addDays(local.date, -1), local.date)) {
      if (!visit.patientPhone || (await hasMessagingOptOut(clinic.id, visit.patientPhone))) continue;
      if (await hasUpcomingVisit(visit.patientId, visit.doctorId, local.date)) continue;
      await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId: visit.id,
        template: "no_show_rebook",
        to: visit.patientPhone,
        params: [
          visit.patientName,
          doctorNameWithoutTitle(visit.doctorName),
          formatClinicDate(visit.visitDate, clinic.dateFormat, { monthStyle: "short" }),
        ],
      });
    }
  }

  if (on("refillReminders")) {
    for (const visit of await findDueRefills(clinic.id, local.date, addDays(local.date, -7))) {
      // Already coming back, opted out, or removed: nothing more will be sent for this course.
      const skip =
        !visit.patientPhone ||
        (await hasMessagingOptOut(clinic.id, visit.patientPhone)) ||
        (await hasUpcomingVisit(visit.patientId, visit.doctorId, local.date));
      if (!skip) {
        await notifications.queueTemplate({
          clinicId: clinic.id,
          appointmentId: visit.id,
          template: "refill_reminder",
          to: visit.patientPhone,
          params: [visit.patientName, doctorNameWithoutTitle(visit.doctorName), link],
        });
      }
      await markRefillSent(visit.id);
    }
  }

  if (on("chronicRecalls")) {
    for (const patient of await listDueRecalls(clinic.id, local.date)) {
      const from = patient.nextRecallDate;
      if (!from || !patient.recallEveryMonths) continue;
      const moved = await advancePatientRecall(patient.id, from, addMonths(local.date, patient.recallEveryMonths));
      if (!moved) continue;
      if (await hasMessagingOptOut(clinic.id, patient.phoneE164)) continue;
      if (await hasAnyUpcomingVisit(patient.id, local.date)) continue;
      await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId: null,
        template: "chronic_recall",
        to: patient.phoneE164,
        // The message never names the condition, since phones get seen by other people.
        params: [patient.name, clinic.name, link],
      });
    }
  }
}

const SUMMARY_FROM_MINUTES = 20 * 60;

async function sendDailySummary(clinic: ClinicRecord, local: { date: string; minutes: number }) {
  if (!clinic.automation.dailySummary || local.minutes < SUMMARY_FROM_MINUTES) return;
  const totals = await clinicDayTotals(clinic.id, local.date, addDays(local.date, 1));
  if (totals.total === 0 && totals.bookedNextDay === 0) return;
  if (!(await claimDailySummary(clinic.id, local.date))) return;
  const owner = (await listClinicStaff(clinic.id)).find((person) => person.role === "owner");
  if (!owner?.email) return;
  await sendDailySummaryEmail({
    to: owner.email,
    name: owner.name,
    clinicName: clinic.name,
    dateLabel: formatClinicDate(local.date, clinic.dateFormat, { monthStyle: "short" }),
    currencySymbol: clinic.currencySymbol,
    totals,
  });
}

export function createCronService(
  notifications: NotificationService,
  options: { redisUrl?: string } = {},
) {
  return {
    async run(now = new Date()) {
      // One failure (mail provider down, one clinic's bad data) must not stop every clinic's reminders.
      try {
        await sendPlanExpiryNotices(now);
      } catch {
        console.error("cron plan expiry notices failed");
      }
      for (const clinicId of await listClinicIds()) {
        try {
          await runClinic(notifications, clinicId, now);
        } catch {
          console.error(`cron failed for clinic ${clinicId}`);
        }
      }
      try {
        await purgeAbandonedUnverifiedSignups(now);
      } catch {
        console.error("cron purge unverified signups failed");
      }
      try {
        await checkSystemHealth({ redisUrl: options.redisUrl }, now);
        await recordCronHeartbeat(now);
      } catch {
        console.error("cron system health check failed");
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
