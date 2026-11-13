import { AppError } from "./errors.ts";
import type { ClinicCountry } from "../domain.ts";

/** Indian mobiles start with 6–9 (same rule as the signup form). */
function assertIndianMobileNational(national10: string) {
  if (!/^[6-9]\d{9}$/.test(national10)) {
    throw new AppError(400, "Enter a valid Indian mobile number (10 digits, starting with 6–9)");
  }
}

export function toE164(input: string, country: ClinicCountry = "IN"): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("+")) {
    const digits = trimmed.slice(1).replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) {
      throw new AppError(400, "Enter a valid phone number");
    }
    if (country === "IN" && digits.length === 12 && digits.startsWith("91")) {
      assertIndianMobileNational(digits.slice(2));
    }
    return `+${digits}`;
  }

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) {
    if (country === "IN") assertIndianMobileNational(digits);
    return `+91${digits}`;
  }
  if (digits.length === 12 && digits.startsWith("91")) {
    if (country === "IN") assertIndianMobileNational(digits.slice(2));
    return `+${digits}`;
  }
  if (digits.length === 11 && digits.startsWith("0") && country === "IN") {
    assertIndianMobileNational(digits.slice(1));
    return `+91${digits.slice(1)}`;
  }
  throw new AppError(400, "Enter a valid phone number");
}

/**
 * WhatsApp delivers the sender as international digits without a plus sign
 * (for example `15551234567`). Treat 11 to 15 digit input as already international so
 * numbers outside India are not rejected. Shorter input still goes through `toE164`.
 */
export function toE164FromWhatsApp(input: string, country: ClinicCountry = "IN"): string {
  const trimmed = input.trim();
  if (!trimmed.startsWith("+")) {
    const digits = trimmed.replace(/\D/g, "");
    if (digits.length >= 11 && digits.length <= 15 && digits === trimmed && !digits.startsWith("0")) {
      return `+${digits}`;
    }
  }
  return toE164(trimmed, country);
}

export function maskPhone(phone: string, _country: ClinicCountry = "IN"): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return phone;
  const last4 = digits.slice(-4);
  return `•••• ${last4}`;
}

/** ClinicTurn serves Indian clinics only. Kept so callers need not change. */
export function detectCountryFromPhone(_input: string): ClinicCountry {
  return "IN";
}

export function getCountryDefaults(_country: ClinicCountry = "IN") {
  return {
    country: "IN" as const,
    currency: "INR" as const,
    currencySymbol: "₹",
    dateFormat: "DD/MM/YYYY" as const,
    timezone: "Asia/Kolkata",
    phoneCountryCode: "+91",
  };
}
