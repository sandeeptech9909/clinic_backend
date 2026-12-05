import { collection, mongoOptions } from "../../db/database.ts";
import { effectiveAutomation, type DigitalRx } from "../../domain.ts";
import { findAppointment, type AppointmentRecord } from "../../repositories/appointment.repository.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { templateNameFamily } from "../../whatsapp/template-catalog.ts";
import { templateLiveOnMeta } from "../../whatsapp/template-live.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

/**
 * After the visit the patient gets one message, not two a minute apart: the prescription and the
 * bill together ("Your visit summary"). Whichever is ready first waits for the other; if the other
 * does not come within AFTER_VISIT_HOLD_MS (no bill, or no digital prescription), the cron sends the
 * one that is ready on its own. Until Meta approves visit_summary, each goes alone as before.
 */
export const AFTER_VISIT_HOLD_MS = 30 * 60_000;

type Links = { rxLink?: (appointmentId: string) => string; invoiceLink?: (appointmentId: string) => string };
let links: Links = {};
/** The signed PDF and receipt links, set once at start-up (the same ones the queue service uses). */
export function configureAfterVisitLinks(next: Links) {
  links = { ...links, ...next };
}

type AppointmentDoc = { _id: string; afterVisitHoldAt?: string | null };

/**
 * Whether this message is already on its way for the visit: queued counts too, since the worker
 * delivers a moment later and the second event (paid, or the prescription) often comes before that.
 */
async function hasTemplate(appointmentId: string, template: string) {
  const row = await collection("messages").findOne(
    { appointmentId, direction: "out", template: { $in: templateNameFamily(template) }, status: { $ne: "failed" } } as never,
    mongoOptions(),
  );
  return Boolean(row);
}
const appointments = () => collection<AppointmentDoc>("appointments");

/** The prescription's lines: medicines, then diagnosis, advice, follow-up and the PDF link. */
export function rxLines(rx: DigitalRx, appointmentId: string) {
  const medicines = rx.medicines
    .map((med) => [med.medicineName, med.dosage, med.duration, med.instruction].map((part) => (part ?? "").trim()).filter(Boolean).join(" "))
    .filter(Boolean)
    .join("; ");
  const detail = [
    rx.diagnosis?.trim() ? `Diagnosis: ${rx.diagnosis.trim()}` : "",
    rx.advice?.trim() ? `Advice: ${rx.advice.trim()}` : "",
    rx.followUpDays && rx.followUpDays > 0 ? `Follow-up in ${rx.followUpDays} days.` : "",
    links.rxLink ? `PDF: ${links.rxLink(appointmentId)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return { medicines: medicines || "As advised at the clinic", detail: detail || "Please follow the clinic advice." };
}

function feeLabel(visit: AppointmentRecord) {
  const fee = visit.consultationFee ?? 0;
  return fee > 0 ? `₹${Math.round(fee).toLocaleString("en-IN")}` : "Free";
}

function rxReady(visit: AppointmentRecord, clinic: ClinicRecord) {
  return Boolean(visit.digitalRx) && effectiveAutomation(clinic.plan, clinic.automation).prescriptionSummary !== false;
}

function billReady(visit: AppointmentRecord, clinic: ClinicRecord) {
  return (
    (visit.paymentStatus === "paid" || visit.paymentStatus === "free") &&
    effectiveAutomation(clinic.plan, clinic.automation).paymentReceipt !== false &&
    !visit.noWhatsApp &&
    Boolean(links.invoiceLink)
  );
}

async function sendRx(notifications: NotificationService, clinic: ClinicRecord, visit: AppointmentRecord) {
  const { medicines, detail } = rxLines(visit.digitalRx!, visit.id);
  await notifications.queueTemplate({
    clinicId: clinic.id,
    appointmentId: visit.id,
    template: "prescription_summary",
    to: visit.patientPhone,
    params: [clinic.name || "Your clinic", visit.patientName, visit.digitalRx?.doctorName || visit.doctorName, medicines, detail],
  });
}

async function sendBill(notifications: NotificationService, clinic: ClinicRecord, visit: AppointmentRecord) {
  await notifications.queueTemplate({
    clinicId: clinic.id,
    appointmentId: visit.id,
    template: "payment_receipt",
    to: visit.patientPhone,
    params: [visit.patientName.split(" ")[0] ?? visit.patientName, feeLabel(visit), clinic.name, String(visit.tokenNo), links.invoiceLink!(visit.id)],
  });
}

async function sendSummary(notifications: NotificationService, clinic: ClinicRecord, visit: AppointmentRecord) {
  const { medicines, detail } = rxLines(visit.digitalRx!, visit.id);
  await notifications.queueTemplate({
    clinicId: clinic.id,
    appointmentId: visit.id,
    template: "visit_summary",
    to: visit.patientPhone,
    params: [
      clinic.name || "Your clinic",
      visit.patientName,
      visit.digitalRx?.doctorName || visit.doctorName,
      medicines,
      detail,
      feeLabel(visit),
      links.invoiceLink!(visit.id),
    ],
  });
}

/**
 * A prescription was saved, or the visit was marked paid. Sends the combined message when both are
 * ready, holds the first one for a while, and never sends anything twice.
 */
export async function afterVisitChanged(notifications: NotificationService, clinicId: string, appointmentId: string, now = new Date()) {
  const [visit, clinic] = await Promise.all([findAppointment(clinicId, appointmentId), findClinicById(clinicId)]);
  if (!visit?.patientPhone || !clinic) return;
  if (await hasTemplate(visit.id, "visit_summary")) return;
  const rx = rxReady(visit, clinic) && !(await hasTemplate(visit.id, "prescription_summary"));
  const bill = billReady(visit, clinic) && !(await hasTemplate(visit.id, "payment_receipt"));
  if (!rx && !bill) return;
  const combined = await templateLiveOnMeta("visit_summary");
  if (combined && rx && bill) {
    await sendSummary(notifications, clinic, visit);
  } else if (!combined) {
    // Not approved yet: each message goes as soon as it is ready, as before.
    if (rx) await sendRx(notifications, clinic, visit);
    if (bill) await sendBill(notifications, clinic, visit);
  } else {
    // Only one is ready. If the other already went on its own, there is nothing to wait for.
    const otherSent = rx ? await hasTemplate(visit.id, "payment_receipt") : await hasTemplate(visit.id, "prescription_summary");
    if (otherSent) {
      if (rx) await sendRx(notifications, clinic, visit);
      else await sendBill(notifications, clinic, visit);
    } else {
      // `null` also matches a visit that never had the field: the first hold time is kept.
      await appointments().updateOne({ _id: visit.id, afterVisitHoldAt: null } as never, { $set: { afterVisitHoldAt: now.toISOString() } } as never, mongoOptions());
      return;
    }
  }
  await appointments().updateOne({ _id: visit.id } as never, { $set: { afterVisitHoldAt: null } } as never, mongoOptions());
  await notifications.deliverQueued(clinic.id);
}

/** Cron: a message held for its partner too long goes on its own. */
export async function releaseHeldAfterVisit(notifications: NotificationService, clinic: ClinicRecord, now = new Date()) {
  const due = await appointments()
    .find({ clinicId: clinic.id, afterVisitHoldAt: { $ne: null, $lte: new Date(now.getTime() - AFTER_VISIT_HOLD_MS).toISOString() } } as never, mongoOptions())
    .project<{ _id: string }>({ _id: 1 })
    .limit(200)
    .toArray();
  for (const row of due) {
    await appointments().updateOne({ _id: row._id } as never, { $set: { afterVisitHoldAt: null } } as never, mongoOptions());
    const visit = await findAppointment(clinic.id, row._id);
    if (!visit?.patientPhone || (await hasTemplate(visit.id, "visit_summary"))) continue;
    if (rxReady(visit, clinic) && !(await hasTemplate(visit.id, "prescription_summary"))) await sendRx(notifications, clinic, visit);
    if (billReady(visit, clinic) && !(await hasTemplate(visit.id, "payment_receipt"))) await sendBill(notifications, clinic, visit);
  }
  if (due.length) await notifications.deliverQueued(clinic.id);
  return due.length;
}

/**
 * The doctor saved the prescription again. Before anything went to the patient, the next message
 * simply carries the new version. If the prescription (alone or in the visit summary) already went,
 * the patient gets "Prescription updated" with the new medicines; a second edit while that is still
 * waiting to go replaces it, so they get one update, not one per edit. The PDF link always shows the
 * latest version either way.
 */
export async function prescriptionChanged(notifications: NotificationService, clinicId: string, appointmentId: string, now = new Date()) {
  const [visit, clinic] = await Promise.all([findAppointment(clinicId, appointmentId), findClinicById(clinicId)]);
  if (!visit?.patientPhone || !clinic || !visit.digitalRx) return;
  const alreadyWent = (await hasTemplate(visit.id, "prescription_summary")) || (await hasTemplate(visit.id, "visit_summary"));
  if (!alreadyWent) return afterVisitChanged(notifications, clinicId, appointmentId, now);
  if (!rxReady(visit, clinic) || !(await templateLiveOnMeta("prescription_update"))) return;
  const { medicines, detail } = rxLines(visit.digitalRx, visit.id);
  await notifications.queueTemplate({
    clinicId: clinic.id,
    appointmentId: visit.id,
    template: "prescription_update",
    to: visit.patientPhone,
    params: [clinic.name || "Your clinic", visit.patientName, visit.digitalRx.doctorName || visit.doctorName, medicines, detail],
  });
  await notifications.deliverQueued(clinic.id);
}
