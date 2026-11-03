import { AppError } from "./errors.ts";
import type { ClinicCountry } from "../domain.ts";

export function toE164(input: string, country: ClinicCountry = "IN"): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("+")) {
    const digits = trimmed.slice(1).replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) {
      throw new AppError(400, "Enter a valid phone number");
    }
    return `+${digits}`;
  }

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) {
    if (country === "US") {
      return `+1${digits}`;
    }
    return `+91${digits}`;
  }
  if (digits.length === 11 && digits.startsWith("1") && country === "US") {
    return `+${digits}`;
  }
  if (digits.length === 12 && digits.startsWith("91")) {
    return `+${digits}`;
  }
  if (digits.length === 11 && digits.startsWith("0") && country === "IN") {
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

export function maskPhone(phone: string, country: ClinicCountry = "IN"): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return phone;
  const last4 = digits.slice(-4);
  if (country === "US" || (digits.length === 11 && digits.startsWith("1"))) {
    return `(•••) •••-${last4}`;
  }
  return `•••• ${last4}`;
}

export function detectCountryFromPhone(input: string): ClinicCountry {
  const trimmed = input.trim();
  const digits = trimmed.replace(/\D/g, "");

  if (trimmed.startsWith("+1") || (digits.length === 11 && digits.startsWith("1"))) {
    return "US";
  }

  if (trimmed.startsWith("+91") || (digits.length === 12 && digits.startsWith("91"))) {
    return "IN";
  }

  if (digits.length === 10 && /^[6-9]/.test(digits)) {
    return "IN";
  }

  return "IN";
}

export function getCountryDefaults(country: ClinicCountry) {
  if (country === "US") {
    return {
      country: "US" as const,
      currency: "USD" as const,
      currencySymbol: "$",
      dateFormat: "MM/DD/YYYY" as const,
      timezone: "America/New_York",
      phoneCountryCode: "+1",
    };
  }
  return {
    country: "IN" as const,
    currency: "INR" as const,
    currencySymbol: "₹",
    dateFormat: "DD/MM/YYYY" as const,
    timezone: "Asia/Kolkata",
    phoneCountryCode: "+91",
  };
}

