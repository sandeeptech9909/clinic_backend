import { PLAN_LIMITS } from "../../domain.ts";
import { addDays, formatClinicDate, timeToMinutes, weekdayOf } from "../../lib/dates.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { findLeave, listDoctors, listSchedules } from "../../repositories/doctor.repository.ts";
import { listDayAppointments } from "../../repositories/appointment.repository.ts";
import { claimAutomation, periodTotals, waitingNow } from "../../repositories/report.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import { sendWeeklyReportEmail } from "../email/mail.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

/**
 * Enterprise automations, run by the scheduler for each clinic on its own clock. Each one sends at
 * most once per period (`claimAutomation`), so overlapping runs and API instances are safe.
 */

type Local = { date: string; minutes: number };

/** Monday, from 8 am: last Monday–Sunday for the owner. */
const WEEKLY_REPORT_FROM_MINUTES = 8 * 60;
/** The brief goes out in the hour before the doctor's first shift. */
const BRIEF_LEAD_MINUTES = 60;
/** Alert the desk when this many patients are waiting for one doctor… */
export const LONG_WAIT_PATIENTS = 15;
/** …or when the first one in line has waited this long. */
export const LONG_WAIT_MINUTES = 60;

const minutesLabel = (minutes: number) => {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const suffix = hour >= 12 ? "PM" : "AM";
  return `${((hour + 11) % 12) + 1}:${String(minute).padStart(2, "0")} ${suffix}`;
};

export async function runEnterpriseAutomations(notifications: NotificationService, clinic: ClinicRecord, local: Local, now: Date) {
  if (!PLAN_LIMITS[clinic.plan || "starter"].allowAdvancedAutomation) return;
  await sendWeeklyReport(clinic, local);
  await sendDoctorBriefs(notifications, clinic, local);
  await alertLongWaits(clinic, local, now);
}

export async function sendWeeklyReport(clinic: ClinicRecord, local: Local) {
  if (!clinic.automation.weeklyReport || weekdayOf(local.date) !== 1 || local.minutes < WEEKLY_REPORT_FROM_MINUTES) return;
  const from = addDays(local.date, -7);
  const to = addDays(local.date, -1);
  const totals = await periodTotals(clinic.id, from, to);
  if (totals.total === 0) return;
  const owner = (await listClinicStaff(clinic.id)).find((person) => person.role === "owner");
  if (!owner?.email) return;
  if (!(await claimAutomation(`weekly-report:${clinic.id}:${from}`))) return;
  const label = (date: string) => formatClinicDate(date, clinic.dateFormat, { monthStyle: "short" });
  await sendWeeklyReportEmail({
    to: owner.email,
    name: owner.name,
    clinicName: clinic.name,
    rangeLabel: `${label(from)} – ${label(to)}`,
    currencySymbol: clinic.currencySymbol,
    totals: {
      ...totals,
      busiestDay: totals.busiestDay ? { label: label(totals.busiestDay.date), visits: totals.busiestDay.visits } : null,
    },
  });
}

export async function sendDoctorBriefs(notifications: NotificationService, clinic: ClinicRecord, local: Local) {
  if (!clinic.automation.doctorBrief) return;
  for (const doctor of (await listDoctors(clinic.id)).filter((row) => row.isActive && row.whatsappPhone)) {
    const shifts = (await listSchedules(doctor.id)).filter((row) => row.weekday === weekdayOf(local.date));
    if (shifts.length === 0 || (await findLeave(doctor.id, local.date))) continue;
    const firstStart = Math.min(...shifts.map((row) => timeToMinutes(row.startTime)));
    if (local.minutes < firstStart - BRIEF_LEAD_MINUTES || local.minutes >= firstStart) continue;
    const booked = (await listDayAppointments(doctor.id, local.date)).filter((row) => row.status === "booked" || row.status === "arrived");
    if (booked.length === 0) continue;
    if (!(await claimAutomation(`doctor-brief:${doctor.id}:${local.date}`))) continue;
    await notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId: null,
      template: "doctor_brief",
      to: doctor.whatsappPhone as string,
      params: [doctor.name, clinic.name, String(booked.length), minutesLabel(firstStart), notifications.queueLink(clinic.slug, doctor.id)],
    });
  }
}

export async function alertLongWaits(clinic: ClinicRecord, local: Local, now: Date) {
  if (!clinic.automation.longWaitAlert) return;
  const waiting = await waitingNow(clinic.id, local.date);
  if (waiting.size === 0) return;
  const doctors = new Map((await listDoctors(clinic.id)).map((row) => [row.id, row.name]));
  for (const [doctorId, entry] of waiting) {
    const oldestMinutes = entry.oldestArrivedAt ? Math.floor((now.getTime() - new Date(entry.oldestArrivedAt).getTime()) / 60_000) : 0;
    if (entry.waiting < LONG_WAIT_PATIENTS && oldestMinutes < LONG_WAIT_MINUTES) continue;
    if (!(await claimAutomation(`long-wait:${doctorId}:${local.date}`))) continue;
    const { pushClinicInbox } = await import("../inbox.notify.ts");
    await pushClinicInbox({
      clinicId: clinic.id,
      type: "system",
      title: `Long wait for ${doctors.get(doctorId) ?? "a doctor"}`,
      body:
        oldestMinutes >= LONG_WAIT_MINUTES
          ? `${entry.waiting} waiting; the first in line arrived ${oldestMinutes} minutes ago. Consider a delay notice or moving patients.`
          : `${entry.waiting} patients are waiting. Consider a delay notice or moving patients to another doctor.`,
      href: "/app/queue",
    });
  }
}
