import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { addDays, formatClinicDate, getClinicToday } from "../../lib/dates.ts";
import { listClinicBookedOnDates } from "../../repositories/appointment.repository.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { clinicOpenWindowsForDate } from "./booking.service.ts";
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
      body: `${booked.length} booked patient${booked.length === 1 ? "" : "s"} on ${days.join(", ")} were asked on WhatsApp to pick another day.`,
      href: "/app/appointments",
    });
  }
  return { dates, told: booked.length };
}
