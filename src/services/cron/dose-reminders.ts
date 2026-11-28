import { doctorNameWithoutTitle } from "../../domain.ts";
import { addDays } from "../../lib/dates.ts";
import { MAX_DOSE_REMINDER_DAYS, dosesDue, slotAt, slotLabel } from "../../lib/dose-schedule.ts";
import { claimDoseSlot, listDoseReminderVisits } from "../../repositories/appointment.repository.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { hasMessagingOptOut } from "../../repositories/patient.repository.ts";
import { templateLiveOnMeta } from "../../whatsapp/template-live.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

const TEMPLATE = "medicine_dose_reminder";

/**
 * WhatsApp at each dose time, for prescriptions the doctor ticked: one message per slot listing
 * what is due then. It needs the clinic's add-on switch and Meta's approval of the template; each
 * slot is claimed before sending, so two cron runs never send it twice. STOP ends them.
 */
export async function sendDoseReminders(notifications: NotificationService, clinic: ClinicRecord, local: { date: string; minutes: number }) {
  if (!clinic.automation.doseReminders) return 0;
  const slot = slotAt(local.minutes);
  if (!slot) return 0;
  if (!(await templateLiveOnMeta(TEMPLATE))) return 0;
  let sent = 0;
  for (const visit of await listDoseReminderVisits(clinic.id, addDays(local.date, -(MAX_DOSE_REMINDER_DAYS - 1)))) {
    const rx = visit.digitalRx;
    if (!rx || !visit.patientPhone || visit.noWhatsApp) continue;
    const key = `${local.date}:${slot}`;
    if (visit.doseSent.includes(key)) continue;
    const due = dosesDue(rx, visit.visitDate, local.date, slot);
    if (!due) continue;
    if (await hasMessagingOptOut(clinic.id, visit.patientPhone)) continue;
    if (!(await claimDoseSlot(visit.id, key))) continue;
    const result = await notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId: visit.id,
      template: TEMPLATE,
      to: visit.patientPhone,
      params: [
        visit.patientName.split(" ")[0] || visit.patientName,
        slotLabel(slot),
        doctorNameWithoutTitle(rx.doctorName || visit.doctorName),
        due.slice(0, 500),
      ],
    });
    if (result.created) sent += 1;
  }
  return sent;
}
