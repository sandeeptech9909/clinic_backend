/** ClinicTurn outbound WhatsApp templates. Names must match Meta template names exactly. */

import type { ClinicAutomation } from "../domain.ts";

export type TemplateCategory = "UTILITY" | "MARKETING";

export type TemplateGroup = "booking" | "queue" | "reminders" | "visit_ops" | "after_visit" | "outreach";

export type CatalogTemplate = {
  name: string;
  category: TemplateCategory;
  /**
   * Meta rejects a body that starts or ends with a {{n}}, or has too little fixed text around them.
   * Keep the count and order of {{n}} fixed: the senders pass params by position, and a body already
   * approved on Meta keeps working only while those match.
   */
  body: string;
  /** Sample values for Meta review (one per {{n}}). */
  examples: string[];
  /** Used for outreach cron; Meta must approve before enabling WHATSAPP_OUTREACH_TEMPLATES_APPROVED. */
  outreach: boolean;
  /** Sent on every booking day, so the patient misses visits without them. Submit these first. */
  mustHave: boolean;
  /** What triggers the send, for the admin screen. */
  trigger: string;
  /** Journey group shown on the admin Usage map. */
  group: TemplateGroup;
  /** Short product surface where this message originates. */
  usedIn: string;
  /** The clinic's on/off switch for this message. */
  switchKey: keyof ClinicAutomation;
};

/** The sender tries these in order, so `en` is the one submitted. An `en_US` copy made by hand still counts. */
export const TEMPLATE_LANGUAGES = ["en", "en_US"] as const;
export type TemplateLanguage = (typeof TEMPLATE_LANGUAGES)[number];
export const SUBMIT_LANGUAGE: TemplateLanguage = "en";

/** Avoid the word "token" in examples — Meta often misreads it as an auth/OTP template. */
const QUEUE_LINK = "https://clinicturn.com/q/city-clinic/7f3c?n=12";
const BOOK_LINK = "https://wa.me/917096986001?text=BOOK%20city-clinic";
const RX_LINK = "https://api.clinicturn.com/public/rx?n=example";

export const TEMPLATE_CATALOG: CatalogTemplate[] = [
  {
    // Fresh Meta name — older visit_confirmed / booking_confirmation_* were deleted after stuck PENDING.
    name: "visit_booked",
    switchKey: "bookingConfirmation",
    category: "UTILITY",
    // Dry appointment-update wording — soft greetings often get INCORRECT_CATEGORY from Meta.
    body: "Appointment update for {{1}}: your appointment with {{2}} on {{3}} is confirmed. Queue number: {{4}}. Reply CANCEL to cancel or CHANGE to reschedule.",
    examples: ["Asha Shah", "Dr Mehta", "12 Nov 2026", "12"],
    outreach: false,
    mustHave: true,
    trigger: "Booking made on WhatsApp, the queue page, or at the desk",
    group: "booking",
    usedIn: "Desk book / walk-in / WhatsApp BOOK / queue page",
  },
  {
    name: "turn_alert",
    switchKey: "turnAlert",
    category: "UTILITY",
    body: "Hello {{1}}, {{2}} patients are ahead of you for {{3}}. Please start heading to the clinic. Live queue: {{4}}\nThank you.",
    examples: ["Asha", "2", "Dr Mehta", QUEUE_LINK],
    outreach: false,
    mustHave: true,
    trigger: "Queue moves to within the clinic's alert distance",
    group: "queue",
    usedIn: "Live queue (queue page alerts)",
  },
  {
    name: "reminder_today",
    switchKey: "reminderMorning",
    category: "UTILITY",
    body: "Appointment reminder for {{1}}: appointment with {{2}} today. Queue number: {{3}}. Live queue link: {{4}}. Open the link for your place in line.",
    examples: ["Asha", "Dr Mehta", "12", QUEUE_LINK],
    outreach: false,
    mustHave: true,
    trigger: "An hour before the doctor's first shift",
    group: "reminders",
    usedIn: "Morning reminder cron",
  },
  {
    name: "reminder_tomorrow",
    switchKey: "reminderEvening",
    category: "UTILITY",
    body: "Appointment reminder: your appointment is on {{1}} with {{2}}. Queue number: {{3}}. Reply CANCEL if you cannot attend.",
    examples: ["13 Nov 2026", "Dr Mehta", "12"],
    outreach: false,
    mustHave: true,
    trigger: "6 pm the day before the visit",
    group: "reminders",
    usedIn: "Evening reminder cron",
  },
  {
    name: "your_turn",
    switchKey: "yourTurn",
    category: "UTILITY",
    body: "Hello {{1}}, it is your turn now with {{2}}. Your queue number is {{3}}. Please go to the consultation room.",
    examples: ["Asha", "Dr Mehta", "12"],
    outreach: false,
    mustHave: false,
    trigger: "Desk or doctor calls the patient in",
    group: "queue",
    usedIn: "Desk / doctor Call next",
  },
  {
    name: "booking_cancelled",
    switchKey: "bookingCancelled",
    category: "UTILITY",
    body: "Hello {{1}}, your visit with {{2}} on {{3}} has been cancelled by the clinic. Reply REBOOK to pick a new day.",
    examples: ["Asha", "Dr Mehta", "12 Nov 2026"],
    outreach: false,
    mustHave: false,
    trigger: "Clinic cancels a booking at the desk",
    group: "booking",
    usedIn: "Desk booking list - Cancel",
  },
  {
    name: "delay_update",
    switchKey: "delayNotice",
    category: "UTILITY",
    body: "Appointment update: {{1}} is delayed by about {{2}} minutes. Queue number {{3}} is unchanged.",
    examples: ["Dr Mehta", "20", "12"],
    outreach: false,
    mustHave: false,
    trigger: "Desk marks the doctor late",
    group: "visit_ops",
    usedIn: "Desk - Doctor delay",
  },
  {
    name: "leave_notice",
    switchKey: "leaveNotice",
    category: "UTILITY",
    body: "Update from your clinic: {{1}} will not be available on {{2}}. Reply CHANGE to pick another day.",
    examples: ["Dr Mehta", "14 Nov 2026"],
    outreach: false,
    mustHave: false,
    trigger: "Leave added on a day with bookings",
    group: "visit_ops",
    usedIn: "Doctor schedule - Add leave",
  },
  {
    name: "chamber_refer",
    switchKey: "chamberHandoff",
    category: "UTILITY",
    body: "Appointment update for {{1}}: Dr. {{2}} has referred you to {{3}}. Queue number: {{4}}. Please go to the consultation room.",
    examples: ["Asha", "Mehta", "Dr Shah", "3"],
    outreach: false,
    mustHave: false,
    trigger: "Doctor refers the patient to another doctor",
    group: "visit_ops",
    usedIn: "Doctor console - Refer / hand off",
  },
  {
    name: "prescription_summary",
    switchKey: "prescriptionSummary",
    category: "UTILITY",
    body: "Prescription from {{1}}\nHello {{2}}, {{3}} has sent your prescription.\nMedicines: {{4}}\nNotes: {{5}}\nPlease contact the clinic if you have any questions.",
    examples: [
      "City Clinic",
      "Asha",
      "Dr Mehta",
      "Paracetamol 500mg twice daily 5 days",
      `Follow-up in 7 days. PDF: ${RX_LINK}`,
    ],
    outreach: false,
    mustHave: false,
    trigger: "Doctor saves a prescription",
    group: "after_visit",
    usedIn: "Doctor console - Prescription",
  },
  {
    name: "nps_feedback",
    switchKey: "npsFeedback",
    // Prefer UTILITY (1 credit). Meta may still reclassify with allow_category_change.
    category: "UTILITY",
    body: "Namaste {{1}}, how was your consultation with Dr. {{2}} today? Please rate your experience here: {{3}}\nThank you for your feedback.",
    examples: ["Asha", "Mehta", "https://g.page/r/example/review"],
    outreach: false,
    mustHave: false,
    trigger: "Visit marked done (Pro and above, with a review link)",
    group: "after_visit",
    usedIn: "Visit done (feedback request)",
  },
  {
    name: "follow_up_recall",
    switchKey: "followUpRecall",
    category: "UTILITY",
    body: "Namaste {{1}}, Dr. {{2}} recommended a follow-up consultation. Notes: {{3}}. Tap here to book your slot: {{4}}\nWe look forward to seeing you.",
    examples: ["Asha", "Mehta", "Routine Health Review", BOOK_LINK],
    outreach: false,
    mustHave: false,
    trigger: "Follow-up date set on a prescription arrives",
    group: "after_visit",
    usedIn: "Follow-up recall cron",
  },
  {
    name: "no_show_rebook",
    switchKey: "noShowRebook",
    // Meta already holds this as MARKETING on the shared WABA — keep catalog aligned for credits.
    category: "MARKETING",
    body: "Hello {{1}}, we missed you for your visit with Dr. {{2}} on {{3}}. Reply REBOOK to pick a new day, or STOP to end these reminders.",
    examples: ["Asha", "Mehta", "12 Nov 2026"],
    outreach: true,
    mustHave: false,
    trigger: "Patient did not come (automation switch)",
    group: "outreach",
    usedIn: "No-show outreach cron",
  },
  {
    name: "refill_reminder",
    switchKey: "refillReminders",
    category: "UTILITY",
    body: "Hello {{1}}, your medicines from Dr. {{2}} are about to run out. Please book a review before they finish: {{3}}. Reply STOP to end these reminders.",
    examples: ["Asha", "Mehta", BOOK_LINK],
    outreach: true,
    mustHave: false,
    trigger: "3 days before a 14+ day course ends (automation switch)",
    group: "outreach",
    usedIn: "Refill outreach cron",
  },
  {
    name: "chronic_recall",
    switchKey: "chronicRecalls",
    category: "UTILITY",
    body: "Hello {{1}}, it is time for your regular check-up at {{2}}. Book your visit here: {{3}}. Reply STOP to end these reminders.",
    examples: ["Asha", "City Clinic", BOOK_LINK],
    outreach: true,
    mustHave: false,
    trigger: "Patient's recall date arrives (automation switch)",
    group: "outreach",
    usedIn: "Chronic recall cron",
  },
];

export const templateBodies: Record<string, string> = Object.fromEntries(
  TEMPLATE_CATALOG.map((row) => [row.name, row.body]),
);

/**
 * Older Meta / code names map onto the live catalog. Keep until queued rows and old deploys drain.
 */
export const TEMPLATE_NAME_ALIASES: Record<string, string> = {
  booking_confirmation: "visit_booked",
  booking_confirmation_v2: "visit_booked",
  opd_booking_confirmed: "visit_booked",
  visit_confirmed: "visit_booked",
  reminder_morning: "reminder_today",
  reminder_morning_v2: "reminder_today",
  visit_reminder_today: "reminder_today",
  reminder_evening: "reminder_tomorrow",
  reminder_evening_v2: "reminder_tomorrow",
  visit_reminder_tomorrow: "reminder_tomorrow",
  delay_notice: "delay_update",
  delay_notice_v2: "delay_update",
  chamber_handoff: "chamber_refer",
  chamber_handoff_v2: "chamber_refer",
};

/**
 * Extra Meta names to try when the primary catalog name is still PENDING / missing (132001).
 * First successful APPROVED send wins. Keep empty unless a known APPROVED alias exists.
 */
export const TEMPLATE_SEND_FALLBACKS: Record<string, string[]> = {
  visit_booked: ["visit_confirmed"],
  reminder_today: ["visit_reminder_today"],
  reminder_tomorrow: ["visit_reminder_tomorrow"],
  delay_update: ["delay_notice_v2"],
  chamber_refer: ["chamber_handoff_v2"],
};

export function resolveTemplateName(name: string): string {
  return TEMPLATE_NAME_ALIASES[name] ?? name;
}

/** Canonical name plus any legacy aliases that mean the same message. */
export function templateNameFamily(name: string): string[] {
  const resolved = resolveTemplateName(name);
  const aliases = Object.entries(TEMPLATE_NAME_ALIASES)
    .filter(([, value]) => value === resolved)
    .map(([key]) => key);
  return [resolved, ...aliases.filter((key) => key !== resolved)];
}

export function catalogByName(name: string): CatalogTemplate | undefined {
  return TEMPLATE_CATALOG.find((row) => row.name === resolveTemplateName(name));
}

export const MUST_HAVE_TEMPLATE_NAMES = TEMPLATE_CATALOG.filter((row) => row.mustHave).map((row) => row.name);
export const OUTREACH_TEMPLATE_NAMES = TEMPLATE_CATALOG.filter((row) => row.outreach).map((row) => row.name);

/** Problems Meta rejects a body for. The catalog test runs this on every entry. */
export function templateLintErrors(template: Pick<CatalogTemplate, "body" | "examples">): string[] {
  const errors: string[] = [];
  const body = template.body;
  const numbers = [...body.matchAll(/\{\{(\d+)\}\}/g)].map((match) => Number(match[1]));
  if (/^\s*\{\{\d+\}\}/.test(body)) errors.push("starts with a variable");
  if (/\{\{\d+\}\}\s*$/.test(body)) errors.push("ends with a variable");
  if (numbers.some((value, index) => value !== index + 1)) errors.push("variables are not {{1}}, {{2}}, ... in order");
  if (numbers.length !== template.examples.length) errors.push("example count does not match the variables");
  if (template.examples.some((value) => !value.trim() || /[\n\t]/.test(value))) errors.push("an example is empty or has a newline");
  const words = body.replace(/\{\{\d+\}\}/g, " ").split(/\s+/).filter(Boolean).length;
  if (words < numbers.length * 2 + 1) errors.push("too many variables for its length");
  if (body.length > 1024) errors.push("longer than 1024 characters");
  // Meta reads "token" as a login code and rejects the template as the wrong category.
  if (/\btoken\b/i.test(body)) errors.push('says "token"; write "queue number"');
  return errors;
}

/** Set on the API once Meta approves the outreach templates. See SPEC.md. */
export function outreachFlagOn() {
  return process.env.WHATSAPP_OUTREACH_TEMPLATES_APPROVED === "1";
}
