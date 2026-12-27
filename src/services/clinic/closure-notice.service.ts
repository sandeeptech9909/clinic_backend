import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { addDays, formatClinicDate, getClinicToday } from "../../lib/dates.ts";
import { listClinicBookedOnDates } from "../../repositories/appointment.repository.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { clinicOpenWindowsForDate, parseSlotRange } from "./booking.service.ts";
import { pushClinicInbox } from "./inbox-notify.service.ts";

/** How far ahead a newly closed day is looked for. Bookings further out are rare. */
const LOOK_AHEAD_DAYS = 90;

/** Days that are closed now but were open before the clinic changed its hours or holidays. */
export function newlyClosedDates(before: ClinicRecord, after: ClinicRecord, today: string) {
  const dates: string[] = [];
  for (let offset = 0; offset <= LOOK_AHEAD_DAYS; offset += 1) {
    const date = addDays(today, offset);
    if (clinicOpenWindowsForDate(after, date) === "closed" && clinicOpenWindowsForDate(before, date) !== "closed") {
      dates.push(date);
    }
  }
  return dates;
}

/** Whether a booked time fits the clinic's open windows on its day. A visit without a time always fits an open day. */
function fitsHours(clinic: ClinicRecord, visitDate: string, timeSlot: string | null | undefined) {
  const windows = clinicOpenWindowsForDate(clinic, visitDate);
  if (windows === "closed") return false;
  const range = timeSlot ? parseSlotRange(timeSlot) : null;
  if (windows === "open24" || windows.length === 0 || !range) return true;
  return windows.some((window) => range[0] >= window.open && range[1] <= window.close);
}

/**
 * What new hours or holidays would do to visits already booked, asked before the owner saves.
 * On a closed day the patients get a WhatsApp notice; a time outside shorter hours is the desk's to move.
 */
export async function previewHoursChange(before: ClinicRecord, after: ClinicRecord) {
  const today = getClinicToday(after.timezone || "Asia/Kolkata");
  const dates = Array.from({ length: LOOK_AHEAD_DAYS + 1 }, (_, offset) => addDays(today, offset));
  const closed = new Set(newlyClosedDates(before, after, today));
  const visits = (await listClinicBookedOnDates(after.id, dates)).filter(
    (visit) => fitsHours(before, visit.visitDate, visit.timeSlot) && !fitsHours(after, visit.visitDate, visit.timeSlot),
  );
  return visits.map((visit) => ({
    id: visit.id,
    patientName: visit.patientName,
    doctorName: visit.doctorName,
    visitDate: visit.visitDate,
    timeSlot: visit.timeSlot ?? null,
    dayClosed: closed.has(visit.visitDate),
  }));
}

/**
 * The clinic closed a day that already has bookings (a holiday, or a weekly day turned off). Each
 * booked patient gets the same notice as a doctor's leave, which asks them to pick another day,
 * and the desk sees how many were told. Walk-ins are not booked ahead, so they are never affected.
 */
export async function noticeNewlyClosedDays(notifications: NotificationService, before: ClinicRecord, after: ClinicRecord) {
  const today = getClinicToday(after.timezone || "Asia/Kolkata");
  const dates = newlyClosedDates(before, after, today);
  const booked = await listClinicBookedOnDates(after.id, dates);
  for (const visit of booked) {
    if (!visit.patientPhone) continue;
    await notifications.queueTemplate({
      clinicId: after.id,
      appointmentId: visit.id,
      template: "leave_notice",
      to: visit.patientPhone,
      params: [visit.doctorName, formatClinicDate(visit.visitDate, after.dateFormat, { monthStyle: "short" })],
    });
  }
  if (booked.length > 0) {
    await notifications.deliverQueued(after.id);
    const days = [...new Set(booked.map((visit) => visit.visitDate))];
    await pushClinicInbox({
      clinicId: after.id,
      type: "leave",
      title: "Clinic closed on a booked day",
      body: `${booked.length} booked patient${booked.length === 1 ? "" : "s"} on ${days.map((day) => formatClinicDate(day, after.dateFormat, { monthStyle: "short" })).join(", ")} were asked on WhatsApp to pick another day.`,
      href: "/app/appointments",
    });
  }
  return { dates, told: booked.length };
}
