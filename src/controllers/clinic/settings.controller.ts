import type { StaffRecord } from "../../domain.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { previewHoursChange } from "../../services/clinic/closure-notice.service.ts";
import type { createAuthService } from "../../services/clinic/auth.service.ts";
import {
  connectClinicRazorpay,
  disconnectClinicRazorpay,
} from "../../services/clinic/clinic-razorpay.service.ts";

type AuthService = ReturnType<typeof createAuthService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

/** Runs after a save that may have closed days the clinic was open on (holidays, weekly hours). */
type HoursChanged = (before: ClinicRecord, after: ClinicRecord) => Promise<unknown>;

export function createSettingsController(auth: AuthService, actor: ActorFn, onHoursChanged?: HoursChanged) {
  return {
    /** The signed-in staff member, for routes that call a service directly. */
    actor,
    updateSettings: async (
      header: string | undefined,
      body: {
        name?: string;
        address?: string | null;
        location?: { addressLine: string; city: string; state: string; pincode: string };
        phone?: string | null;
        specialty?: string | null;
        turnAlertAhead?: number;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        deskUpiVpa?: string | null;
        webBookingHoldEnabled?: boolean;
        webBookingHoldAmountInr?: number | null;
        defaultWalkInPaymentStatus?: "free" | "pending" | "paid";
        gstin?: string | null;
        legalName?: string | null;
        invoicePrefix?: string | null;
        gstRatePercent?: number | null;
        operatingHours?: string | null;
        clinicOpenTime?: string;
        clinicCloseTime?: string;
        clinicWeeklyHours?: Array<{
          weekday: number;
          closed: boolean;
          open24Hours?: boolean;
          openTime?: string;
          closeTime?: string;
          shifts?: Array<{ openTime: string; closeTime: string }>;
        }>;
        clinicHolidays?: Array<{
          date: string;
          closed: boolean;
          open24Hours?: boolean;
          openTime?: string;
          closeTime?: string;
          label?: string;
          shifts?: Array<{ openTime: string; closeTime: string }>;
        }>;
        facilities?: string | null;
        emergencyPhone?: string | null;
        whatsappDisplayPhone?: string | null;
        whatsappPhoneNumberId?: string | null;
        whatsappBusinessAccountId?: string | null;
        logoUrl?: string | null;
        bannerUrl?: string | null;
        country?: "IN";
        currency?: "INR";
        currencySymbol?: string;
        dateFormat?: "DD/MM/YYYY";
        timezone?: string;
        phoneCountryCode?: string;
        automation?: {
          noShowRebook?: boolean;
          refillReminders?: boolean;
          chronicRecalls?: boolean;
          dailySummary?: boolean;
        };
      },
    ) => {
      const staff = await actor(header);
      const before = staff.clinicId ? await findClinicById(staff.clinicId) : undefined;
      const saved = await auth.updateSettings(staff, body);
      if (onHoursChanged && before && (body.clinicHolidays !== undefined || body.clinicWeeklyHours !== undefined)) {
        const after = await findClinicById(before.id);
        if (after) {
          try {
            await onHoursChanged(before, after);
          } catch (error) {
            // The hours are saved; a failed notice must not turn the save into an error.
            console.error(`closure notice failed: ${error instanceof Error ? error.message : "unknown"}`);
          }
        }
      }
      return saved;
    },
    /** Booked visits the new hours or holidays would leave without an open clinic. Changes nothing. */
    previewHours: async (
      header: string | undefined,
      body: Pick<Partial<ClinicRecord>, "clinicWeeklyHours" | "clinicHolidays">,
    ) => {
      const staff = await actor(header);
      if (staff.role !== "owner") throw new AppError(403, "Only the owner can change clinic settings");
      const before = await findClinicById(clinicOf(staff));
      if (!before) throw new AppError(404, "Clinic not found");
      return { visits: await previewHoursChange(before, { ...before, ...body }) };
    },
    connectRazorpay: async (
      header: string | undefined,
      body: { keyId: string; keySecret?: string | null; webhookSecret?: string | null },
    ) => connectClinicRazorpay(await actor(header), body),
    disconnectRazorpay: async (header: string | undefined) => disconnectClinicRazorpay(await actor(header)),
    requestPlanChange: async (header: string | undefined, plan: "solo" | "starter" | "pro" | "enterprise") =>
      auth.requestPlanChange(await actor(header), plan),
    choosePlan: async (header: string | undefined, plan: "solo" | "starter" | "pro" | "enterprise") =>
      auth.choosePlan(await actor(header), plan),
  };
}
