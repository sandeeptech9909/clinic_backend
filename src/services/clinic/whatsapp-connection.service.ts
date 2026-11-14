import { PLAN_LIMITS, type StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";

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
 * Asks Meta about the clinic's own WhatsApp number, with the platform's system-user token, so the
 * owner learns before going live whether ClinicTurn can actually send from it.
 */
export function createWhatsAppConnectionService(fetcher: typeof fetch = fetch) {
  return {
    async check(staff: StaffRecord, phoneNumberIdInput?: string): Promise<WhatsAppConnectionCheck> {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can connect WhatsApp");
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const phoneNumberId = (phoneNumberIdInput ?? clinic.whatsappPhoneNumberId ?? "").trim();
      const limits = PLAN_LIMITS[clinic.plan || "starter"];
      if (!limits.allowOwnWhatsAppNumber && phoneNumberId !== (clinic.whatsappPhoneNumberId ?? "")) {
        throw new AppError(403, "Connecting the clinic's own WhatsApp number is part of the Enterprise plan.");
      }
      const empty = { displayPhone: null, verifiedName: null, nameStatus: null, qualityRating: null };
      if (!/^\d{6,30}$/.test(phoneNumberId)) {
        return { ok: false, message: "Enter the Phone Number ID from Meta (digits only, from WhatsApp Manager → API setup).", ...empty };
      }
      const token = process.env.WHATSAPP_TOKEN?.trim();
      if (!token) {
        return { ok: false, message: "WhatsApp is not configured on this server yet. ClinicTurn support will finish the connection.", ...empty };
      }
      let response: Response;
      try {
        response = await fetcher(
          `${GRAPH}/${phoneNumberId}?fields=display_phone_number,verified_name,name_status,quality_rating,code_verification_status`,
          { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) },
        );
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
      const nameStatus = body.name_status ?? null;
      const approved = !nameStatus || nameStatus === "APPROVED" || nameStatus === "AVAILABLE_WITHOUT_REVIEW";
      return {
        ok: approved,
        message: approved
          ? "Connected. Save to start sending from this number."
          : `Meta is still reviewing the display name (${nameStatus}). You can save now; messages start once it is approved.`,
        displayPhone: body.display_phone_number ?? null,
        verifiedName: body.verified_name ?? null,
        nameStatus,
        qualityRating: body.quality_rating ?? null,
      };
    },
  };
}
