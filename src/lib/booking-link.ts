import type { ClinicRecord } from "../repositories/clinic.repository.ts";
import { ownLineLive } from "./whatsapp-line.ts";

/** Digits for the WhatsApp line patients actually message: the clinic's own once live, else the shared one. */
export function clinicBookingWhatsAppDigits(clinic: ClinicRecord): string {
  if (ownLineLive(clinic) && clinic.whatsappDisplayPhone) {
    return clinic.whatsappDisplayPhone.replace(/\D/g, "");
  }
  return (process.env.WHATSAPP_SHARED_PHONE || clinic.phone || "").replace(/\D/g, "");
}

/** WhatsApp link that starts a booking with this clinic's bot. */
export function clinicBookingLink(clinic: ClinicRecord): string {
  const digits = clinicBookingWhatsAppDigits(clinic);
  if (ownLineLive(clinic) && clinic.whatsappDisplayPhone) {
    return `https://wa.me/${digits}?text=${encodeURIComponent("Hi")}`;
  }
  return `https://wa.me/${digits}?text=${encodeURIComponent(`BOOK ${clinic.slug}`)}`;
}

/**
 * WhatsApp link for the waiting-room QR: "HERE clinic-code" marks today's visit as arrived, or
 * books one for someone who walked in. On the clinic's own line the code is not needed, but it
 * still routes there, so the same text works on both.
 */
export function clinicCheckInLink(clinic: ClinicRecord): string {
  return `https://wa.me/${clinicBookingWhatsAppDigits(clinic)}?text=${encodeURIComponent(`HERE ${clinic.slug}`)}`;
}

/** True when Meta's display number is the platform shared line (not a clinic's own number). */
export function isSharedWhatsAppDisplay(displayPhoneNumber: string | undefined): boolean {
  const shared = (process.env.WHATSAPP_SHARED_PHONE || "").replace(/\D/g, "");
  if (!shared || !displayPhoneNumber) return false;
  return displayPhoneNumber.replace(/\D/g, "") === shared;
}

/** A patient's live place in the queue, the same link the WhatsApp templates carry. */
export function queuePageUrl(slug: string, doctorId: string, tokenNo: number): string {
  const base = (process.env.APP_BASE_URL || "https://clinicturn.com").replace(/\/$/, "");
  return `${base}/q/${slug}/${doctorId}?token=${tokenNo}`;
}

/** The booking page the QR stand opens: book in the browser, confirmation on WhatsApp. */
export function clinicBookingPageUrl(clinic: Pick<ClinicRecord, "slug">): string {
  const base = (process.env.APP_BASE_URL || "https://clinicturn.com").replace(/\/$/, "");
  return `${base}/book/${clinic.slug}`;
}
