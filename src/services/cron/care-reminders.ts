import { doctorNameWithoutTitle } from "../../domain.ts";
import { clinicBookingLink } from "../../lib/booking-link.ts";
import { pregnancyFrom, vaccinePlan } from "../../lib/care-schedules.ts";
import { effectiveCareTools } from "../../lib/care-tools.ts";
import { addDays, formatClinicDate } from "../../lib/dates.ts";
import { listActivePlans, listCareForReminders, markCareReminded, markPlanReminded } from "../../repositories/care.repository.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { findDoctor, listDoctors } from "../../repositories/doctor.repository.ts";
import { findPatient, hasMessagingOptOut } from "../../repositories/patient.repository.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { logRecall } from "../../repositories/recall.repository.ts";

/** Reminders go out in the day, not at night. */
const FROM_MINUTES = 10 * 60;
const UNTIL_MINUTES = 19 * 60;
/** A vaccine is announced this many days before it is due. */
const VACCINE_LEAD_DAYS = 3;

type Local = { date: string; minutes: number };

/**
 * Specialty reminders on WhatsApp: a child's vaccines a few days ahead, a pregnancy scan when its
 * window opens, and a treatment sitting the day before. They use the approved follow-up template
 * (the doctor asked the patient to come back, with the reason), so no new Meta approval is needed,
 * and they follow the clinic's follow-up switch. Each one goes once (`reminded` keys).
 */
export async function sendCareReminders(notifications: NotificationService, clinic: ClinicRecord, local: Local) {
  if (local.minutes < FROM_MINUTES || local.minutes >= UNTIL_MINUTES) return 0;
  const tools = effectiveCareTools(clinic);
  const doctors = (await listDoctors(clinic.id)).filter((row) => row.isActive);
  const fallbackDoctor = doctors[0]?.name ?? clinic.name;
  const doctorName = async (doctorId: string | null) => (doctorId ? ((await findDoctor(clinic.id, doctorId))?.name ?? fallbackDoctor) : fallbackDoctor);
  const label = (date: string) => formatClinicDate(date, clinic.dateFormat, { monthStyle: "short" });
  let sent = 0;

  async function send(patientId: string, doctorId: string | null, note: string) {
    const patient = await findPatient(clinic.id, patientId);
    if (!patient?.phoneE164 || (await hasMessagingOptOut(clinic.id, patient.phoneE164))) return false;
    const result = await notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId: null,
      template: "follow_up_recall",
      to: patient.phoneE164,
      params: [patient.name, doctorNameWithoutTitle(await doctorName(doctorId)), note.slice(0, 200), clinicBookingLink(clinic)],
    });
    if (result.created) {
      sent += 1;
      await logRecall({ clinicId: clinic.id, patientId: patient.id, phone: patient.phoneE164, kind: "care" });
    }
    return Boolean(result.id);
  }

  for (const care of await listCareForReminders(clinic.id)) {
    if (care.child && tools.includes("child")) {
      const due = vaccinePlan(care.child.dob, care.child.given, local.date).filter(
        (row) => row.status !== "given" && row.dueOn >= addDays(local.date, -7) && row.dueOn <= addDays(local.date, VACCINE_LEAD_DAYS),
      );
      const byDate = new Map<string, string[]>();
      for (const row of due) byDate.set(row.dueOn, [...(byDate.get(row.dueOn) ?? []), row.name]);
      for (const [dueOn, names] of byDate) {
        const key = `vaccine:${dueOn}`;
        if (care.reminded.includes(key)) continue;
        const note = `Vaccination due on ${label(dueOn)}: ${names.join(", ")}`;
        if ((await send(care.patientId, care.doctorId, note)) && (await markCareReminded(clinic.id, care.patientId, key))) care.reminded.push(key);
      }
    }
    if (care.pregnancy && !care.pregnancy.closedOn && tools.includes("pregnancy")) {
      const plan = pregnancyFrom(care.pregnancy.lmp, local.date, care.pregnancy.scansDone);
      for (const scan of plan.scans.filter((row) => row.status === "now")) {
        const key = `scan:${care.pregnancy.lmp}:${scan.code}`;
        if (care.reminded.includes(key)) continue;
        const note = `Pregnancy check: ${scan.name}, best done by ${label(scan.to)} (week ${plan.weeks} now)`;
        if (await send(care.patientId, care.doctorId, note)) await markCareReminded(clinic.id, care.patientId, key);
      }
    }
  }

  const tomorrow = addDays(local.date, 1);
  for (const plan of tools.includes("plans") ? await listActivePlans(clinic.id) : []) {
    if (plan.nextDate !== tomorrow) continue;
    const key = `sitting:${plan.nextDate}`;
    if (plan.reminded.includes(key)) continue;
    const note = `${plan.title}: sitting ${plan.sittings.length + 1} of ${plan.totalSittings} is tomorrow, ${label(plan.nextDate)}`;
    if (await send(plan.patientId, plan.doctorId, note)) await markPlanReminded(clinic.id, plan.id, key);
  }
  return sent;
}
