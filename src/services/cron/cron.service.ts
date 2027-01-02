import { clinicOpenWindowsForDate, slotStartMinutes } from "../clinic/booking.service.ts";
import { sendSetupReminders } from "./setup-reminders.ts";
import { sendMonthlyWhatsAppSetupGuide } from "./whatsapp-setup-guide.ts";
import { findLabVisit } from "../../repositories/lab.repository.ts";
import { preparationLine, testNames, timeLine, whenLine, whereLine } from "../lab/lab-messages.ts";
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
import { retryFailedEmails, sendDailySummaryEmail } from "../email/mail.service.ts";
import { checkSystemHealth, recordCronHeartbeat } from "./system-alerts.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { outreachFlagOn } from "../../whatsapp/template-catalog.ts";
import { sendPlanExpiryNotices } from "./plan-expiry.ts";
import { createDentalLabService } from "../dental-lab/dental-lab.service.ts";
import { purgeAbandonedUnverifiedSignups } from "./purge-unverified-signups.ts";
import { runEnterpriseAutomations } from "./enterprise-automations.ts";
import { sendCareReminders } from "./care-reminders.ts";
import { sendDoseReminders } from "./dose-reminders.ts";
import { sendTimePassed } from "./time-passed.ts";
import { sendFollowUpNudges } from "./follow-up-nudges.ts";
import { sendFeedbackRequests } from "./feedback-requests.ts";
import { releaseHeldAfterVisit } from "../clinic/after-visit.ts";
import { logRecall } from "../../repositories/recall.repository.ts";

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

/**
 * The one reminder on the day of the visit, this long before it: before the booked time, or before
 * the doctor's first shift for a visit in queue order. A patient who tapped "I will come" the
 * evening before gets it too, and nothing else until the queue moves.
 */
const REMINDER_BEFORE_SLOT_MIN = 120;
/** Booked closer to the time than this, the confirmation was the reminder. */
const SAME_DAY_MIN_LEAD_MIN = 90;

/**
 * Today's reminder follows the booked time: about two hours before it, never after it starts, and
 * not at all when the booking was made less than 90 minutes before. A visit in queue order gets
 * the reminder before opening, only when it was booked on an earlier day; a same-day queue
 * booking already has its confirmation and the turn alert.
 */
export function todayReminderDue(clinic: Pick<ClinicRecord, "timezone">, appointment: AppointmentRecord, local: { date: string; minutes: number }) {
  if (appointment.status !== "booked") return false;
  const created = getClinicTimeParts(clinic.timezone, new Date(appointment.createdAt));
  const bookedEarlier = created.date < appointment.visitDate;
  const start = slotStartMinutes(appointment.timeSlot);
  if (start === null) return bookedEarlier;
  if (local.minutes >= start || local.minutes < start - REMINDER_BEFORE_SLOT_MIN) return false;
  return bookedEarlier || start - created.minutes >= SAME_DAY_MIN_LEAD_MIN;
}

/** The day-before or same-day reminder, in a lab's own words for a lab's patient. */
async function sendReminder(
  notifications: NotificationService,
  clinic: ClinicRecord,
  doctorName: string,
  appointment: AppointmentRecord,
  when: "today" | "tomorrow",
) {
  const base = { clinicId: clinic.id, appointmentId: appointment.id, to: appointment.patientPhone };
  const queue = String(appointment.tokenNo);
  if (clinic.kind === "lab") {
    const lab = await findLabVisit(clinic.id, appointment.id);
    const tests = lab ? testNames(lab) : "Your booked tests";
    const where = lab ? whereLine(clinic, lab) : `At the lab · ${clinic.address ?? clinic.name}`;
    const prep = lab ? preparationLine(lab.fastingHours) : "As the lab advised when you booked.";
    if (when === "tomorrow") {
      await notifications.queueTemplate({
        ...base,
        template: "lab_reminder_tomorrow",
        params: [appointment.patientName, clinic.name, tests, whenLine(clinic, appointment.visitDate, appointment.timeSlot), where, queue, prep],
      });
      return;
    }
    const time = lab ? timeLine(lab, appointment.timeSlot) : appointment.timeSlot?.split(" - ")[0] || "Any time, in queue order";
    const link = notifications.queueLink(clinic.slug, appointment.doctorId, appointment.tokenNo);
    await notifications.queueTemplate({
      ...base,
      template: "lab_reminder_today",
      params: [appointment.patientName, clinic.name, tests, time, where, queue, prep, link],
    });
    return;
  }
  if (when === "tomorrow") {
    await notifications.queueTemplate({
      ...base,
      template: "visit_reminder_tomorrow",
      params: [formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" }), doctorName, queue],
    });
    return;
  }
  await notifications.queueTemplate({
    ...base,
    template: "visit_reminder_today",
    params: [appointment.patientName, doctorName, queue, notifications.queueLink(clinic.slug, appointment.doctorId, appointment.tokenNo)],
  });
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
          await sendReminder(notifications, clinic, doctor.name, appointment, "tomorrow");
        }
      }
    }
    // A doctor can have several shifts a day: remind from before the first until the last ends.
    const todayShifts = (await listSchedules(doctor.id)).filter((row) => row.weekday === weekdayOf(local.date));
    if (todayShifts.length === 0) continue;
    const firstStart = Math.min(...todayShifts.map((row) => timeToMinutes(row.startTime)));
    const lastEnd = Math.max(...todayShifts.map((row) => timeToMinutes(row.endTime)));
    if (local.minutes < firstStart - REMINDER_BEFORE_SLOT_MIN || local.minutes >= lastEnd) continue;
    if (clinicOpenWindowsForDate(clinic, local.date) === "closed") continue;
    if (await findLeave(doctor.id, local.date)) continue;
    for (const appointment of await listDayAppointments(doctor.id, local.date)) {
      // Walk-ins are standing at the desk.
      if (appointment.source === "walkin" || !todayReminderDue(clinic, appointment, local)) continue;
      await sendReminder(notifications, clinic, doctor.name, appointment, "today");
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
    const sentRecall = await notifications.queueTemplate({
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
    if (sentRecall.created) await logRecall({ clinicId: clinic.id, patientId: appt.patientId, phone: appt.patientPhone, kind: "followup", visitId: appt.id });
    recallIds.push(appt.id);
  }

  await sendTimePassed(notifications, clinic, local, now);
  await sendOutreach(notifications, clinic, local);
  await sendCareReminders(notifications, clinic, local);
  await sendDoseReminders(notifications, clinic, local);
  await sendFollowUpNudges(notifications, clinic, local);
  await sendFeedbackRequests(notifications, clinic, local, now);
  await releaseHeldAfterVisit(notifications, clinic, now);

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
      const day = formatClinicDate(visit.visitDate, clinic.dateFormat, { monthStyle: "short" });
      if (clinic.kind === "lab") {
        const lab = await findLabVisit(clinic.id, visit.id);
        await notifications.queueTemplate({
          clinicId: clinic.id,
          appointmentId: visit.id,
          template: "lab_missed",
          to: visit.patientPhone,
          params: [visit.patientName.split(" ")[0] ?? visit.patientName, clinic.name, day, lab ? testNames(lab) : "your tests"],
        });
        continue;
      }
      const sentNoShow = await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId: visit.id,
        template: "no_show_rebook",
        to: visit.patientPhone,
        params: [visit.patientName, doctorNameWithoutTitle(visit.doctorName), day],
      });
      if (sentNoShow.created) await logRecall({ clinicId: clinic.id, patientId: visit.patientId, phone: visit.patientPhone, kind: "noshow", visitId: visit.id });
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
        const sentRefill = await notifications.queueTemplate({
          clinicId: clinic.id,
          appointmentId: visit.id,
          template: "refill_reminder",
          to: visit.patientPhone,
          params: [visit.patientName, doctorNameWithoutTitle(visit.doctorName), link],
        });
        if (sentRefill.created) await logRecall({ clinicId: clinic.id, patientId: visit.patientId, phone: visit.patientPhone, kind: "refill", visitId: visit.id });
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
      const sentChronic = await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId: null,
        template: "chronic_recall",
        to: patient.phoneE164,
        // The message never names the condition, since phones get seen by other people.
        params: [patient.name, clinic.name, link],
      });
      if (sentChronic.created) await logRecall({ clinicId: clinic.id, patientId: patient.id, phone: patient.phoneE164, kind: "chronic" });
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
  // Richer one-day slice: avg wait, busiest arrival hour, doctor load (same engine as Pro reports).
  const { periodTotals } = await import("../../repositories/report.repository.ts");
  const day = await periodTotals(clinic.id, local.date, local.date);
  const peak = [...day.peakHours].sort((a, b) => b.arrivals - a.arrivals)[0] ?? null;
  await sendDailySummaryEmail({
    to: owner.email,
    name: owner.name,
    clinicName: clinic.name,
    dateLabel: formatClinicDate(local.date, clinic.dateFormat, { monthStyle: "short" }),
    currencySymbol: clinic.currencySymbol,
    totals: {
      ...totals,
      avgWaitMinutes: day.avgWaitMinutes,
      peakHour: peak ? peak.hour : null,
      peakArrivals: peak ? peak.arrivals : null,
      doctors: day.doctors.slice(0, 5).map((row) => ({
        name: row.name,
        seen: row.seen,
        collected: row.collected,
      })),
    },
  });
}

export function createCronService(
  notifications: NotificationService,
  options: { redisUrl?: string; sessionSecret?: string; apiPublicUrl?: string } = {},
) {
  // Dental labs' overdue invoice reminders need the signed invoice link, so only with the secret.
  const dentalLab = options.sessionSecret && options.apiPublicUrl ? createDentalLabService(notifications, options.sessionSecret, options.apiPublicUrl) : null;
  return {
    async run(now = new Date()) {
      let failures = 0;
      // One failure (mail provider down, one clinic's bad data) must not stop every clinic's reminders.
      try {
        await sendPlanExpiryNotices(now);
      } catch {
        failures++;
        console.error("cron plan expiry notices failed");
      }
      for (const clinicId of await listClinicIds()) {
        try {
          await runClinic(notifications, clinicId, now);
        } catch {
          failures++;
          console.error(`cron failed for clinic ${clinicId}`);
        }
      }
      try {
        // New owners who verified but stopped: what is left, 1 hour and 24 hours after signup.
        await sendSetupReminders(now);
      } catch {
        failures++;
        console.error("cron setup reminders failed");
      }
      try {
        // Monthly, from 11 am India time: own-WhatsApp setup guide to owners not live on their number.
        await sendMonthlyWhatsAppSetupGuide(now);
      } catch {
        failures++;
        console.error("cron whatsapp setup guide failed");
      }
      if (dentalLab) {
        try {
          await dentalLab.sendOverdueReminders(now);
          await dentalLab.runLabAutomations(now);
        } catch {
          failures++;
          console.error("cron dental lab reminders failed");
        }
      }
      try {
        await purgeAbandonedUnverifiedSignups(now);
      } catch {
        failures++;
        console.error("cron purge unverified signups failed");
      }
      try {
        // A mail server hiccup must not lose a signup alert or a reminder: try failed mails again.
        await retryFailedEmails(now);
      } catch {
        failures++;
        console.error("cron retry failed emails failed");
      }
      try {
        await checkSystemHealth({ redisUrl: options.redisUrl }, now);
      } catch {
        failures++;
        console.error("cron system health check failed");
      }
      if (failures) throw new Error(`Cron completed with ${failures} failed stages`);
      await recordCronHeartbeat(now);
      return { ok: true as const };
    },
  };
}

/**
 * Doctors must keep patient records for 3 years (Indian Medical Council Regulations 2002, 1.3.1), so
 * no clinic's setting may delete a visit, its prescription or its messages sooner. 3 years with a leap day.
 */
export const MIN_RECORD_DAYS = 3 * 365 + 1;

export async function purgeClinicRetention(clinicId: string, retentionDays: number, now: Date) {
  const days = Math.max(Number.isFinite(retentionDays) ? retentionDays : 0, MIN_RECORD_DAYS);
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  const cutoffIso = cutoff.toISOString();
  await purgeExpiredAppointments(clinicId, cutoffDate);
  await purgeMessagesBefore(clinicId, cutoffIso);
  const keepPatientIds = await listPatientIdsWithAppointments(clinicId);
  await purgeOrphanPatients(clinicId, keepPatientIds, cutoffIso);
}
