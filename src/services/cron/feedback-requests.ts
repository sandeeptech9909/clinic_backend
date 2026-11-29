import { mongoOptions, collection } from "../../db/database.ts";
import { doctorNameWithoutTitle, planLimitsFor } from "../../domain.ts";
import { findAppointment } from "../../repositories/appointment.repository.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { hasTemplate } from "../../repositories/message.repository.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

/** How long after the visit the "How was your visit?" message goes. */
export const FEEDBACK_AFTER_MS = 2 * 60 * 60_000;
/** Older than this, the visit is too far back to ask about. */
const FEEDBACK_WINDOW_MS = 26 * 60 * 60_000;
/** Local hours it may go out: never at night. */
const FEEDBACK_FROM_MIN = 9 * 60;
const FEEDBACK_UNTIL_MIN = 21 * 60;

/**
 * "How was your visit?" about 2 hours after the visit, not in the same minute as the prescription
 * and the bill. A visit finished in the evening is asked about the next morning. Once per visit.
 */
export async function sendFeedbackRequests(notifications: NotificationService, clinic: ClinicRecord, local: { minutes: number }, now = new Date()) {
  if (!planLimitsFor(clinic).allowGoogleReview || !clinic.googleReviewUrl) return 0;
  if (local.minutes < FEEDBACK_FROM_MIN || local.minutes >= FEEDBACK_UNTIL_MIN) return 0;
  const rows = await collection<{ _id: string }>("appointments")
    .find(
      {
        clinicId: clinic.id,
        status: "done",
        deletedAt: null,
        completedAt: { $gte: new Date(now.getTime() - FEEDBACK_WINDOW_MS).toISOString(), $lte: new Date(now.getTime() - FEEDBACK_AFTER_MS).toISOString() },
      } as never,
      mongoOptions(),
    )
    .project<{ _id: string }>({ _id: 1 })
    .limit(500)
    .toArray();
  let sent = 0;
  for (const row of rows) {
    if (await hasTemplate(row._id, "nps_feedback")) continue;
    const visit = await findAppointment(clinic.id, row._id);
    if (!visit?.patientPhone || visit.noWhatsApp) continue;
    const queued = await notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId: visit.id,
      template: "nps_feedback",
      to: visit.patientPhone,
      params: [visit.patientName, doctorNameWithoutTitle(visit.doctorName), clinic.googleReviewUrl],
    });
    if (queued.created) sent += 1;
  }
  return sent;
}
