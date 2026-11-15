import { AppError } from "./errors.ts";

/** The platform's shared WhatsApp line routes every clinic's patients, so no clinic may claim it. */
export function isSharedWhatsAppPhone(phone: string) {
  const shared = (process.env.WHATSAPP_SHARED_PHONE || "").replace(/\D/g, "");
  return shared.length > 0 && phone.replace(/\D/g, "") === shared;
}

/**
 * A clinic's own WhatsApp line must really be its own: not the shared ClinicTurn number or its
 * Meta IDs, and a "dedicated" line needs the number's Phone number ID to send from.
 */
export function assertOwnWhatsAppLine(input: {
  channel?: "shared" | "dedicated";
  phoneNumberId?: string | null;
  businessAccountId?: string | null;
  displayPhone?: string | null;
}) {
  const phoneNumberId = input.phoneNumberId?.trim() || "";
  const businessAccountId = input.businessAccountId?.trim() || "";
  if (phoneNumberId && phoneNumberId === process.env.WHATSAPP_PHONE_NUMBER_ID?.trim()) {
    throw new AppError(409, "That is the shared ClinicTurn Phone number ID. Enter the clinic's own number from Meta.");
  }
  if (businessAccountId && businessAccountId === process.env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim()) {
    throw new AppError(409, "That is ClinicTurn's shared WhatsApp Business Account. Enter the clinic's own.");
  }
  if (input.displayPhone && isSharedWhatsAppPhone(input.displayPhone)) {
    throw new AppError(409, "This is the shared ClinicTurn WhatsApp number. Use the clinic's own number.");
  }
  if (input.channel === "dedicated" && !phoneNumberId) {
    throw new AppError(400, "A clinic's own number needs its Meta Phone number ID. Add it, or keep the shared ClinicTurn number.");
  }
}
