import { PLAN_LIMITS, type StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById, findClinicByWhatsappPhoneNumberId } from "../../repositories/clinic.repository.ts";

const GRAPH = "https://graph.facebook.com/v22.0";

export type WhatsAppConnectionCheck = {
  ok: boolean;
  /** What the owner should do next, in plain words. */
  message: string;
  displayPhone: string | null;
  verifiedName: string | null;
  nameStatus: string | null;
  qualityRating: string | null;
};

/**
 * Asks Meta about a clinic's own WhatsApp number, with the platform's system-user token, so the
 * owner (or ClinicTurn support) learns before going live whether ClinicTurn can actually send from
 * it, and that the number sits in the WhatsApp Business Account its templates will be made in.
 */
export async function checkWhatsAppNumber(
  phoneNumberIdInput: string,
  businessAccountIdInput: string | null | undefined,
  fetcher: typeof fetch = fetch,
): Promise<WhatsAppConnectionCheck> {
  const phoneNumberId = phoneNumberIdInput.trim();
  const businessAccountId = (businessAccountIdInput ?? "").trim();
  const empty = { displayPhone: null, verifiedName: null, nameStatus: null, qualityRating: null };
  if (!/^\d{6,30}$/.test(phoneNumberId)) {
    return { ok: false, message: "Enter the Phone Number ID from Meta (digits only, from WhatsApp Manager → API setup).", ...empty };
  }
  if (businessAccountId && !/^\d{6,30}$/.test(businessAccountId)) {
    return { ok: false, message: "The WhatsApp Business Account ID is digits only (WhatsApp Manager → API setup).", ...empty };
  }
  if (phoneNumberId === process.env.WHATSAPP_PHONE_NUMBER_ID?.trim()) {
    return { ok: false, message: "This is the shared ClinicTurn number. Enter the clinic's own number from Meta.", ...empty };
  }
  const token = process.env.WHATSAPP_TOKEN?.trim();
  if (!token) {
    return { ok: false, message: "WhatsApp is not configured on this server yet. ClinicTurn support will finish the connection.", ...empty };
  }
  const get = async (path: string) =>
    fetcher(`${GRAPH}/${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  let response: Response;
  try {
    response = await get(`${phoneNumberId}?fields=display_phone_number,verified_name,name_status,quality_rating,code_verification_status`);
  } catch {
    return { ok: false, message: "Meta did not answer. Try again in a minute.", ...empty };
  }
  if (!response.ok) {
    return {
      ok: false,
      message:
        "ClinicTurn cannot reach this number yet. Check the Phone Number ID, and that the number's WhatsApp Business Account is shared with ClinicTurn (Business Settings → Partners).",
      ...empty,
    };
  }
  const body = (await response.json()) as {
    display_phone_number?: string;
    verified_name?: string;
    name_status?: string;
    quality_rating?: string;
  };
  const found = {
    displayPhone: body.display_phone_number ?? null,
    verifiedName: body.verified_name ?? null,
    nameStatus: body.name_status ?? null,
    qualityRating: body.quality_rating ?? null,
  };
  if (businessAccountId) {
    // Templates are made in this account; a number from another account would never find them.
    let numbers: Array<{ id?: string }> = [];
    try {
      const listed = await get(`${businessAccountId}/phone_numbers?fields=id&limit=100`);
      if (!listed.ok) {
        return { ok: false, message: "ClinicTurn cannot open this WhatsApp Business Account. Check the ID, and that it is shared with ClinicTurn (Business Settings → Partners).", ...found };
      }
      numbers = ((await listed.json()) as { data?: Array<{ id?: string }> }).data ?? [];
    } catch {
      return { ok: false, message: "Meta did not answer. Try again in a minute.", ...found };
    }
    if (!numbers.some((row) => row.id === phoneNumberId)) {
      return { ok: false, message: "This number is not in that WhatsApp Business Account. Copy both IDs from the same API setup page.", ...found };
    }
    // Patients' replies reach ClinicTurn only once the account is subscribed to our app (safe to repeat).
    try {
      const subscribed = await fetcher(`${GRAPH}/${businessAccountId}/subscribed_apps`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!subscribed.ok) {
        return { ok: false, message: "The number is found, but Meta did not let ClinicTurn receive patients' replies. Give ClinicTurn full control as a partner, then check again.", ...found };
      }
    } catch {
      return { ok: false, message: "Meta did not answer. Try again in a minute.", ...found };
    }
  }
  const approved = !found.nameStatus || found.nameStatus === "APPROVED" || found.nameStatus === "AVAILABLE_WITHOUT_REVIEW";
  return {
    ok: approved,
    message: approved
      ? businessAccountId
        ? "Connected. Save, then send the message templates to Meta."
        : "Number found. Add the WhatsApp Business Account ID too, so your message templates can be made."
      : `Meta is still reviewing the display name (${found.nameStatus}). You can save now; messages start once it is approved.`,
    ...found,
  };
}

export function createWhatsAppConnectionService(fetcher: typeof fetch = fetch) {
  return {
    async check(staff: StaffRecord, phoneNumberIdInput?: string, businessAccountIdInput?: string): Promise<WhatsAppConnectionCheck> {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can connect WhatsApp");
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const phoneNumberId = (phoneNumberIdInput ?? clinic.whatsappPhoneNumberId ?? "").trim();
      const limits = PLAN_LIMITS[clinic.plan || "starter"];
      if (!limits.allowOwnWhatsAppNumber && phoneNumberId !== (clinic.whatsappPhoneNumberId ?? "")) {
        throw new AppError(403, "Connecting the clinic's own WhatsApp number is part of the Pro and Enterprise plans.");
      }
      const result = await checkWhatsAppNumber(phoneNumberId, businessAccountIdInput ?? clinic.whatsappBusinessAccountId, fetcher);
      const holder = result.ok || result.displayPhone ? await findClinicByWhatsappPhoneNumberId(phoneNumberId) : undefined;
      if (holder && holder.id !== clinic.id) {
        return { ...result, ok: false, message: "This number is already connected to another ClinicTurn clinic." };
      }
      return result;
    },
  };
}
