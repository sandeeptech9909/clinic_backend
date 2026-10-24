import { z } from "zod/v4";
import { isValidIsoDate, isValidTimeZone } from "./dates.ts";

/** True for an absolute http or https URL. Rejects javascript:, data:, and similar schemes. */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Empty string means "clear this field". Anything else must be an http(s) URL. */
export const optionalHttpUrl = z
  .string()
  .max(2048)
  .refine((value) => value.trim() === "" || isHttpUrl(value.trim()), "Enter a link that starts with http:// or https://");

export const timeZoneField = z.string().max(64).refine(isValidTimeZone, "Unknown time zone");

export const passwordField = z.string().min(8).max(128);
export const emailField = z.string().max(254).pipe(z.email());

/** A real calendar date written as YYYY-MM-DD. */
export const isoDateField = z.string().refine(isValidIsoDate, "Enter a valid date (YYYY-MM-DD)");
