import type { ClinicRecord } from "../repositories/clinic.repository.ts";

/** WhatsApp link that starts a booking with this clinic's bot. */
export function clinicBookingLink(clinic: ClinicRecord): string {
  if (clinic.whatsappChannelType === "dedicated" && clinic.whatsappDisplayPhone) {
    return `https://wa.me/${clinic.whatsappDisplayPhone.replace(/\D/g, "")}?text=${encodeURIComponent("Hi")}`;
  }
  const shared = (process.env.WHATSAPP_SHARED_PHONE || clinic.phone || "").replace(/\D/g, "");
  return `https://wa.me/${shared}?text=${encodeURIComponent(`BOOK ${clinic.slug}`)}`;
}
