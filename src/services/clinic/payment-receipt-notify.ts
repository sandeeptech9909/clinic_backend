import { effectiveAutomation } from "../../domain.ts";
import { findAppointmentById } from "../../repositories/appointment.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { clearAdvancePaymentReceipt } from "../../repositories/message.repository.ts";
import { signInvoiceToken } from "../../lib/invoice-link.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

type Deps = {
  notifications: NotificationService;
  sessionSecret: string;
  apiPublicUrl: string;
};

let deps: Deps | null = null;

/** Wired once from app boot so Razorpay callback/webhook can send the same receipt WhatsApp. */
export function configurePaymentReceiptNotify(next: Deps) {
  deps = next;
}

function amountLabel(amountInr: number, kind: "full" | "advance") {
  if (amountInr <= 0) return "Free";
  const base = `₹${Math.round(amountInr).toLocaleString("en-IN")}`;
  return kind === "advance" ? `${base} advance` : base;
}

/**
 * Queues payment_receipt after online pay (full or advance). Idempotent via messages unique index.
 * Full pay clears a prior advance-only receipt so the patient gets the final amount.
 * Never throws to the payment path.
 */
export async function maybeNotifyOnlinePaymentReceipt(input: {
  appointmentId: string;
  amountInr: number;
  kind: "full" | "advance";
}) {
  if (!deps) return;
  try {
    const appointment = await findAppointmentById(input.appointmentId);
    if (!appointment?.patientPhone || appointment.noWhatsApp) return;
    const clinic = await findClinicById(appointment.clinicId);
    if (!clinic || clinic.deletedAt) return;
    if (!effectiveAutomation(clinic.plan, clinic.automation).paymentReceipt) return;
    if (input.kind === "full") await clearAdvancePaymentReceipt(appointment.id);
    const invoiceUrl = `${deps.apiPublicUrl.replace(/\/$/, "")}/public/invoice?t=${signInvoiceToken(appointment.id, deps.sessionSecret)}`;
    await deps.notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId: appointment.id,
      template: "payment_receipt",
      to: appointment.patientPhone,
      params: [
        appointment.patientName.split(" ")[0] ?? appointment.patientName,
        amountLabel(input.amountInr, input.kind),
        clinic.name,
        String(appointment.tokenNo),
        invoiceUrl,
      ],
    });
    await deps.notifications.deliverQueued(clinic.id);
  } catch (error) {
    console.error(
      `Online payment receipt WhatsApp failed: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
}
