import { doctorNameWithoutTitle } from "../../domain.ts";
import { clinicBookingLink } from "../../lib/booking-link.ts";
import { addDays } from "../../lib/dates.ts";
import { claimFollowUpNudge, findFollowUpNudges, hasVisitAfter, markFollowUpBooked } from "../../repositories/appointment.repository.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { hasMessagingOptOut } from "../../repositories/patient.repository.ts";
import { logRecall } from "../../repositories/recall.repository.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

/** In the day only, like the other reminders. */
const FROM_MINUTES = 10 * 60;
const UNTIL_MINUTES = 19 * 60;
/** The extra reminder goes this many days after the follow-up date, and not after 14 days. */
const NUDGE_AFTER_DAYS = 4;
const NUDGE_UNTIL_DAYS = 14;

/**
 * One more reminder for a follow-up the patient has not come for: a few days after the date, once
 * only (two reminders in all), never after they came back or said STOP. It uses the same approved
 * follow-up template and the clinic's follow-up switch.
 */
export async function sendFollowUpNudges(notifications: NotificationService, clinic: ClinicRecord, local: { date: string; minutes: number }) {
  if (local.minutes < FROM_MINUTES || local.minutes >= UNTIL_MINUTES) return 0;
  if (!clinic.automation.followUpRecall) return 0;
  let sent = 0;
  for (const visit of await findFollowUpNudges(clinic.id, addDays(local.date, -NUDGE_UNTIL_DAYS), addDays(local.date, -NUDGE_AFTER_DAYS))) {
    if (!visit.patientPhone) continue;
    if (await hasVisitAfter(visit.patientId, visit.visitDate)) {
      await markFollowUpBooked(visit.id);
      continue;
    }
    if (await hasMessagingOptOut(clinic.id, visit.patientPhone)) continue;
    if (!(await claimFollowUpNudge(visit.id))) continue;
    // No visit id: the first reminder is the visit's once-only message; this is the one extra.
    const result = await notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId: null,
      template: "follow_up_recall",
      to: visit.patientPhone,
      params: [visit.patientName, doctorNameWithoutTitle(visit.doctorName), "Your follow-up visit is still due", clinicBookingLink(clinic)],
    });
    if (result.created) {
      sent += 1;
      await logRecall({ clinicId: clinic.id, patientId: visit.patientId, phone: visit.patientPhone, kind: "followup2", visitId: visit.id });
    }
  }
  return sent;
}
