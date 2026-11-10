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

const PASSWORD_RULES = {
  length: "Password: use 8 to 128 characters.",
  lower: "Password: add a lowercase letter.",
  upper: "Password: add an uppercase letter.",
  number: "Password: add a number.",
  symbol: "Password: add a symbol, such as ! or @.",
} as const;

/** Rule messages safe to show the person typing, even when they come back as a validation error. */
export const PASSWORD_RULE_MESSAGES = new Set<string>(Object.values(PASSWORD_RULES));

/** First clinic password: length, both letter cases, a number, and a symbol. */
export function clinicPasswordError(password: string): string | null {
  if (password.length < 8 || password.length > 128) return PASSWORD_RULES.length;
  if (!/[a-z]/.test(password)) return PASSWORD_RULES.lower;
  if (!/[A-Z]/.test(password)) return PASSWORD_RULES.upper;
  if (!/[0-9]/.test(password)) return PASSWORD_RULES.number;
  if (!/[^A-Za-z0-9]/.test(password)) return PASSWORD_RULES.symbol;
  return null;
}

/** Same strength rules for setup, reset, change, and admin-created passwords. */
export const passwordField = z
  .string()
  // Length is checked by clinicPasswordError, so the person sees the same sentence for every rule.
  .superRefine((value, ctx) => {
    const problem = clinicPasswordError(value);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });
export const emailField = z.string().max(254).pipe(z.email());

/** A real calendar date written as YYYY-MM-DD. */
export const isoDateField = z.string().refine(isValidIsoDate, "Enter a valid date (YYYY-MM-DD)");
