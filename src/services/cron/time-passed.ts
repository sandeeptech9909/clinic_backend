import { listDayAppointments } from "../../repositories/appointment.repository.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { findLeave, listDoctors, listSchedules } from "../../repositories/doctor.repository.ts";
import { timeToMinutes, weekdayOf } from "../../lib/dates.ts";
import { templateLiveOnMeta } from "../../whatsapp/template-live.ts";
import { clinicOpenWindowsForDate, readDoctorClock, slotLostAfter, slotState } from "../clinic/booking.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

const TEMPLATE = "time_passed";
/** Cron down or the switch just turned on: a time lost longer ago than this gets no message. */
const LATEST_AFTER_MINUTES = 60;

/**
 * "Your booked time has passed" goes once, as soon as a booked patient who has not checked in loses
 * their time (15 minutes after it starts, longer while the doctor runs late or is paused). Not to a
 * patient who already replied they are on the way or late, not once the doctor's day is over, and
 * not before Meta approves the template. The desk marking them missed later sends the rebook offer.
 */
export async function sendTimePassed(notifications: NotificationService, clinic: ClinicRecord, local: { date: string; minutes: number }, now: Date) {
  if (clinic.kind === "lab" || !clinic.automation.timePassed) return 0;
  if (clinicOpenWindowsForDate(clinic, local.date) === "closed") return 0;
  let sent = 0;
  let approved: boolean | null = null;
  for (const doctor of await listDoctors(clinic.id)) {
    if (!doctor.isActive) continue;
    const shifts = (await listSchedules(doctor.id)).filter((row) => row.weekday === weekdayOf(local.date));
    if (shifts.length === 0 || local.minutes >= Math.max(...shifts.map((row) => timeToMinutes(row.endTime)))) continue;
    const waiting = (await listDayAppointments(doctor.id, local.date)).filter(
      (row) => row.status === "booked" && row.source !== "walkin" && row.timeSlot && row.patientPhone && row.patientReply !== "on_way" && row.patientReply !== "late",
    );
    if (waiting.length === 0 || (await findLeave(doctor.id, local.date))) continue;
    // Asked of Meta only when someone is due a message.
    approved ??= await templateLiveOnMeta(TEMPLATE);
    if (!approved) return sent;
    const clock = await readDoctorClock(clinic.timezone, doctor.id, local.date, now);
    for (const row of waiting) {
      const lost = slotLostAfter(row, clock);
      if (lost === null || slotState(row, clock) !== "late" || clock.minutes > lost + LATEST_AFTER_MINUTES) continue;
      const result = await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId: row.id,
        template: TEMPLATE,
        to: row.patientPhone!,
        params: [row.patientName, row.timeSlot!.split(" - ")[0]!.trim(), doctor.name, notifications.queueLink(clinic.slug, doctor.id, row.tokenNo)],
      });
      if (result.created) sent += 1;
    }
  }
  return sent;
}
