/**
 * AI credit packs the owner buys online. Bigger packs carry bonus credits. A pack also keeps the AI
 * add-on running for a year from today (or from the current end, if later), so buying credits is
 * all a clinic needs to do. 1 credit is about ₹0.25 (see AI_CREDIT_VALUE_INR).
 */
export const AI_PACKS = [
  { id: "ai_800", credits: 800, priceInr: 199, label: "Starter" },
  { id: "ai_2200", credits: 2200, priceInr: 499, label: "Clinic", bonus: "10% extra" },
  { id: "ai_4800", credits: 4800, priceInr: 999, label: "Busy clinic", bonus: "20% extra" },
] as const;
export type AiPackId = (typeof AI_PACKS)[number]["id"];
export const AI_PACK_VALID_DAYS = 365;

/** Below this many credits the owner is told once (about ₹25 of use left). */
export const AI_LOW_CREDITS = 100;
