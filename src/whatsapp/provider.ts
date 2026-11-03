export type OutboundMessage = {
  to: string;
  templateName?: string;
  templateParams?: string[];
  text: string;
  fromPhoneNumberId?: string;
  /** Tappable choices. `text` still lists them, for phones or errors that fall back to plain text. */
  interactive?: { prompt: string; options: string[] };
};

export interface WhatsAppProvider {
  send(message: OutboundMessage): Promise<{ id: string }>;
}

export function renderTemplate(template: string, params: string[]): string {
  return params.reduce((text, value, index) => text.replaceAll(`{{${index + 1}}}`, value), templateBodies[template] ?? template);
}

const templateBodies: Record<string, string> = {
  booking_confirmation:
    "Hello {{1}}, your visit with {{2}} on {{3}} is confirmed. Token: {{4}}. Reply CANCEL to cancel or CHANGE to reschedule.",
  reminder_evening: "Reminder: tomorrow {{1}}, {{2}}, token {{3}}. Reply CANCEL if you cannot come.",
  reminder_morning: "Good morning {{1}}. Today's visit: {{2}}, token {{3}}. Live queue: {{4}}",
  turn_alert: "{{1}}, {{2}} patients are ahead of you at {{3}}. Please start heading to the clinic. Live queue: {{4}}",
  delay_notice: "{{1}} is running about {{2}} minutes late today. Your token {{3}} is unchanged. Sorry for the wait.",
  leave_notice: "{{1}} will not be available on {{2}}. Reply CHANGE to pick another day.",
  follow_up_recall: "Namaste {{1}}, Dr. {{2}} recommended a follow-up consultation. Notes: {{3}}. Tap here to book your slot: {{4}}",
  chamber_handoff: "Namaste {{1}}, Dr. {{2}} has referred you to {{3}}. Your priority token is #{{4}}. Please proceed directly to the chamber.",
  nps_feedback: "Namaste {{1}}, how was your consultation with Dr. {{2}} today? Please rate your experience from 1 to 5 stars: {{3}}",
  no_show_rebook: "Hello {{1}}, we missed you for your visit with Dr. {{2}} on {{3}}. Reply REBOOK to pick a new day, or STOP to end these reminders.",
  refill_reminder: "Hello {{1}}, your medicines from Dr. {{2}} are about to run out. Please book a review before they finish: {{3}}. Reply STOP to end these reminders.",
  chronic_recall: "Hello {{1}}, it is time for your regular check-up at {{2}}. Book your visit here: {{3}}. Reply STOP to end these reminders.",
  prescription_summary:
    "{{1}}\nHello {{2}}, {{3}} sent your prescription.\nMedicines: {{4}}\n{{5}}",
};
