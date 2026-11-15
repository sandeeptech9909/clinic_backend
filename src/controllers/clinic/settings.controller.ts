import type { StaffRecord } from "../../domain.ts";
import type { createAuthService } from "../../services/clinic/auth.service.ts";

type AuthService = ReturnType<typeof createAuthService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createSettingsController(auth: AuthService, actor: ActorFn) {
  return {
    /** The signed-in staff member, for routes that call a service directly. */
    actor,
    updateSettings: async (
      header: string | undefined,
      body: {
        name: string;
        address: string | null;
        location?: { addressLine: string; city: string; state: string; pincode: string };
        phone: string | null;
        turnAlertAhead: number;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        deskUpiVpa?: string | null;
        operatingHours?: string | null;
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
    ) => auth.updateSettings(await actor(header), body),
    requestPlanChange: async (header: string | undefined, plan: "starter" | "pro" | "enterprise") =>
      auth.requestPlanChange(await actor(header), plan),
    choosePlan: async (header: string | undefined, plan: "starter" | "pro" | "enterprise") =>
      auth.choosePlan(await actor(header), plan),
  };
}
