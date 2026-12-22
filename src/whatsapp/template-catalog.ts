/** ClinicTurn outbound WhatsApp templates. Logical names map to live (current Meta) + next (pro) versions. */

import type { ClinicAutomation, ClinicKind } from "../domain.ts";

/** AUTHENTICATION: Meta's one-time-code template (fixed wording, a Copy code button, an expiry). */
export type TemplateCategory = "UTILITY" | "MARKETING" | "AUTHENTICATION";

export type TemplateGroup = "booking" | "queue" | "reminders" | "visit_ops" | "after_visit" | "outreach";

export type CatalogButton =
  | { type: "QUICK_REPLY"; text: string }
  | { type: "URL"; text: string; url: string }
  | { type: "OTP"; text: string };

export type TemplateVersionDef = {
  /** Exact Meta template name. */
  metaName: string;
  body: string;
  examples: string[];
  buttons?: CatalogButton[];
  category?: TemplateCategory;
};

export type CatalogTemplate = {
  /** Logical name used in code (`queueTemplate({ template: name })`). */
  name: string;
  category: TemplateCategory;
  /**
   * LIVE version — matches what is already APPROVED on Meta (or the safe send shape).
   * Sending always works against this until admin activates `next`.
   */
  body: string;
  examples: string[];
  buttons?: CatalogButton[];
  /**
   * NEXT version — professional layout + buttons on a new Meta name (`*_pro`).
   * Submit to Meta without touching live; admin switches when APPROVED.
   */
  next?: TemplateVersionDef;
  /**
   * When the sender always passes the richest (next) param list, map down for live Meta.
   * Omit when live and next share the same param count/order.
   */
  toLiveParams?: (fullParams: string[]) => string[];
  outreach: boolean;
  mustHave: boolean;
  /**
   * Always sent from the ClinicTurn number, never from a clinic's own: a clinic's own account
   * does not need it, and its "all approved" check leaves it out.
   */
  platformOnly?: boolean;
  trigger: string;
  group: TemplateGroup;
  usedIn: string;
  /** The automation switch that turns it off. None: it always goes (a one-time code). */
  switchKey?: keyof ClinicAutomation;
};

export const TEMPLATE_LANGUAGES = ["en", "en_US"] as const;
export type TemplateLanguage = (typeof TEMPLATE_LANGUAGES)[number];
export const SUBMIT_LANGUAGE: TemplateLanguage = "en";

const QUEUE_LINK = "https://clinicturn.com/q/city-clinic/7f3c?n=12";
const BOOK_LINK = "https://wa.me/919909228051?text=BOOK%20city-clinic";
const RX_LINK = "https://api.clinicturn.com/public/rx?n=example";

const BTN_CANCEL = { type: "QUICK_REPLY" as const, text: "Cancel visit" };
const BTN_CHANGE = { type: "QUICK_REPLY" as const, text: "Change date" };
/** One button for both: the chat then asks "another time that day, or another day?". */
const BTN_RESCHEDULE = { type: "QUICK_REPLY" as const, text: "Change date or time" };
const BTN_REBOOK = { type: "QUICK_REPLY" as const, text: "Book again" };
const BTN_STOP = { type: "QUICK_REPLY" as const, text: "Stop reminders" };
const BTN_LOCATION = { type: "QUICK_REPLY" as const, text: "Clinic location" };
const BTN_ON_WAY = { type: "QUICK_REPLY" as const, text: "On my way" };
const BTN_LATE = { type: "QUICK_REPLY" as const, text: "Running late" };
const BTN_AT_CLINIC = { type: "QUICK_REPLY" as const, text: "I'm at the clinic" };
const BTN_WILL_COME = { type: "QUICK_REPLY" as const, text: "I will come" };
const BTN_COMING = { type: "QUICK_REPLY" as const, text: "Coming now" };
const BTN_FIVE_MIN = { type: "QUICK_REPLY" as const, text: "Need 5 minutes" };
const BTN_FOLLOW_UP = { type: "QUICK_REPLY" as const, text: "Book follow-up" };
const BTN_ASK = { type: "QUICK_REPLY" as const, text: "Ask the clinic" };
const BTN_DOSE_TAKEN = { type: "QUICK_REPLY" as const, text: "Taken" };
const BTN_DOSE_MISSED = { type: "QUICK_REPLY" as const, text: "Missed dose" };
const BTN_RATE_GREAT = { type: "QUICK_REPLY" as const, text: "Excellent" };
const BTN_RATE_GOOD = { type: "QUICK_REPLY" as const, text: "Good" };
const BTN_RATE_BAD = { type: "QUICK_REPLY" as const, text: "Not happy" };

/**
 * The English label on every template button, and the bot keyword a tap on it sends.
 * Meta sends the label back as the reply text, so these must match the buttons exactly.
 */
export const TEMPLATE_BUTTON_KEYWORDS: Record<string, string> = {
  "cancel visit": "cancel",
  "change date": "change",
  "change date or time": "change",
  "book again": "rebook",
  "stop reminders": "stop",
  "clinic location": "location",
  "on my way": "onway",
  "i'm at the clinic": "here",
  "i will come": "onway",
  "coming now": "onway",
  "running late": "late",
  "need 5 minutes": "late",
  "book follow-up": "followup",
  "ask the clinic": "help",
  "book a visit": "book",
  excellent: "rate_great",
  good: "rate_good",
  "not happy": "rate_bad",
  taken: "dose_taken",
  "missed dose": "dose_missed",
};

export const TEMPLATE_CATALOG: CatalogTemplate[] = [
  {
    name: "booking_otp",
    // Meta writes the body of an authentication template itself; this is what it sends.
    category: "AUTHENTICATION",
    body: "{{1}} is your verification code. For your security, do not share this code.",
    examples: ["482913"],
    buttons: [{ type: "OTP", text: "Copy code" }],
    outreach: false,
    mustHave: true,
    platformOnly: true,
    trigger: "A patient books on the booking page: the code checks the WhatsApp number is theirs. Until Meta approves it the code goes by email.",
    group: "booking",
    usedIn: "Booking page (web) - verify the WhatsApp number (ClinicTurn number only)",
  },
  {
    name: "visit_booked",
    switchKey: "bookingConfirmation",
    category: "UTILITY",
    // LIVE — keep Meta APPROVED shape (4 params). Date+time go together in {{3}} until next is activated.
    body: "Appointment update for {{1}}: your appointment with {{2}} on {{3}} is confirmed. Queue number: {{4}}. Reply CANCEL to cancel or CHANGE to reschedule.",
    examples: ["Asha Shah", "Dr Mehta", "12 Nov 2026 · 10:00 AM - 10:30 AM", "12"],
    next: {
      // v2: "Change date or time" in place of "Change date". Until Meta approves it, the approved
      // visit_booked_pro (same values, see TEMPLATE_SEND_FALLBACKS) still goes out.
      metaName: "visit_booked_pro_v2",
      category: "UTILITY",
      body: [
        "*Appointment confirmed*",
        "",
        "Patient: {{1}}",
        "Doctor: {{2}}",
        "Date: {{3}}",
        "Time: {{4}}",
        "Queue number: {{5}}",
        "",
        "Please arrive 10 minutes early. Use the buttons below to cancel, to change the date or time, or to get directions.",
      ].join("\n"),
      examples: ["Asha Shah", "Dr Mehta", "12 Nov 2026", "10:00 AM - 10:30 AM", "12"],
      buttons: [BTN_CANCEL, BTN_RESCHEDULE, BTN_LOCATION],
    },
    // Sender passes [name, doctor, date, time, queue]. Live Meta still has 4 vars.
    toLiveParams: (p) => {
      const date = (p[2] ?? "-").trim() || "-";
      const time = (p[3] ?? "").trim();
      const when = time && time !== "As per queue" ? `${date} · ${time}` : date;
      return [p[0] ?? "-", p[1] ?? "-", when, p[4] ?? "-"];
    },
    outreach: false,
    mustHave: true,
    trigger: "Booking made on WhatsApp, the queue page, or at the desk",
    group: "booking",
    usedIn: "Desk book / walk-in / WhatsApp BOOK / queue page",
  },
  {
    // A walk-in is already standing at the desk: the token number, nothing to cancel or move.
    name: "walkin_token",
    switchKey: "bookingConfirmation",
    category: "UTILITY",
    body: [
      "*Your queue number*",
      "",
      "Patient: {{1}}",
      "Doctor: {{2}}",
      "Date: {{3}}",
      "Queue number: {{4}}",
      "",
      "Please wait in the waiting room. The desk will call you when it is your turn.",
      "",
      "Live queue:",
      "{{5}}",
      "",
      "Thank you.",
    ].join("\n"),
    examples: ["Ravi Kumar", "Dr Mehta", "29 Nov 2026", "7", QUEUE_LINK],
    outreach: false,
    mustHave: true,
    trigger: "The desk adds a walk-in for today",
    group: "booking",
    usedIn: "Walk-in (desk)",
  },
  {
    name: "turn_alert",
    switchKey: "turnAlert",
    category: "UTILITY",
    body: "Hello {{1}}, {{2}} patients are ahead of you for {{3}}. Please start heading to the clinic. Live queue: {{4}}\nThank you.",
    examples: ["Asha", "2", "Dr Mehta", QUEUE_LINK],
    next: {
      // v2 asks whether the patient is already at the clinic; until Meta approves it,
      // turn_alert_pro (same values, see TEMPLATE_SEND_FALLBACKS) still goes out.
      metaName: "turn_alert_pro_v2",
      body: [
        "*Almost your turn*",
        "",
        "Hello {{1}},",
        "{{2}} patients are ahead of you for {{3}}.",
        "",
        "Please start heading to the clinic now.",
        "",
        "Live queue:",
        "{{4}}",
        "",
        "Already at the clinic? Tap below and we will not send more queue messages until your visit is done.",
      ].join("\n"),
      examples: ["Asha", "2", "Dr Mehta", QUEUE_LINK],
      buttons: [BTN_AT_CLINIC, BTN_ON_WAY, BTN_LATE],
    },
    outreach: false,
    mustHave: true,
    trigger: "Queue moves to within the clinic's alert distance",
    group: "queue",
    usedIn: "Live queue (queue page alerts)",
  },
  {
    name: "turn_reminder",
    switchKey: "turnAlert",
    category: "UTILITY",
    body: [
      "*You are next*",
      "",
      "Patient: {{1}}",
      "Doctor: {{2}}",
      "Queue number: {{3}}",
      "",
      "Please come to the clinic now so you do not miss your turn. Live queue: {{4}}",
      "",
      "Tap a button below to let the clinic know.",
    ].join("\n"),
    examples: ["Asha", "Dr Mehta", "12", QUEUE_LINK],
    buttons: [BTN_ON_WAY, BTN_LATE],
    outreach: false,
    mustHave: false,
    trigger: "The doctor or desk taps Remind on the next patient",
    group: "queue",
    usedIn: "Doctor desk / Queue - Remind",
  },
  {
    name: "time_passed",
    switchKey: "timePassed",
    category: "UTILITY",
    body: [
      "*Your booked time has passed*",
      "",
      "Hello {{1}},",
      "Your visit today was booked for {{2}} with {{3}}, and you have not checked in yet.",
      "",
      "Still coming? Check in at reception when you reach. You will join the line from the time you arrive.",
      "",
      "Live queue: {{4}}",
      "",
      "Tap below to tell the clinic, change the time, or cancel.",
    ].join("\n"),
    examples: ["Asha", "4:00 PM", "Dr Mehta", QUEUE_LINK],
    buttons: [BTN_ON_WAY, BTN_RESCHEDULE, BTN_CANCEL],
    outreach: false,
    mustHave: false,
    trigger: "A booked time passes and the patient has not checked in",
    group: "queue",
    usedIn: "Reminder cron (same day)",
  },
  {
    name: "visit_payment_due",
    switchKey: "paymentReminder",
    category: "UTILITY",
    body: [
      "*Fee still due*",
      "",
      "Patient: {{1}}",
      "Amount: {{2}}",
      "Clinic: {{3}}",
      "Queue number: {{4}}",
      "",
      "Pay: {{5}}",
      "",
      "Or pay at the desk when you arrive.",
    ].join("\n"),
    examples: ["Asha", "₹500", "City Clinic", "12", "https://rzp.io/i/example"],
    next: {
      // One way to pay, said once: a link, the clinic's UPI ID, or the desk. Until Meta approves it,
      // the live version above still goes out with the same values.
      metaName: "visit_payment_due_v2",
      body: [
        "*Fee still due*",
        "",
        "Patient: {{1}}",
        "Amount: {{2}}",
        "Clinic: {{3}}",
        "Queue number: {{4}}",
        "",
        "How to pay: {{5}}",
        "",
        "Thank you.",
      ].join("\n"),
      examples: ["Asha", "₹500", "City Clinic", "12", "https://rzp.io/i/example"],
    },
    outreach: false,
    mustHave: false,
    trigger: "The desk taps Pay reminder on a Due visit",
    group: "visit_ops",
    usedIn: "Queue / Payment - Pay reminder",
  },
  {
    // The doctor changed a prescription the patient already got (services/clinic/after-visit.ts).
    name: "prescription_update",
    switchKey: "prescriptionSummary",
    category: "UTILITY",
    body: [
      "*Prescription updated*",
      "",
      "Clinic: {{1}}",
      "Patient: {{2}}",
      "Doctor: {{3}}",
      "",
      "Medicines:",
      "{{4}}",
      "",
      "Notes:",
      "{{5}}",
      "",
      "This replaces the earlier prescription from this visit.",
    ].join("\n"),
    examples: ["City Clinic", "Asha", "Dr Mehta", "Paracetamol 650 1-0-1 5 days After food; Pan 40 1-0-0 5 days Before food", "Diagnosis: Viral fever. PDF: https://api.clinicturn.com/public/rx?n=example"],
    buttons: [BTN_ASK],
    outreach: false,
    mustHave: false,
    trigger: "The doctor changes a prescription the patient already got",
    group: "after_visit",
    usedIn: "Doctor edits a saved prescription",
  },
  {
    // The prescription and the bill in one message after the visit (services/clinic/after-visit.ts).
    // Until Meta approves it, prescription_summary and payment_receipt go separately as before.
    name: "visit_summary",
    category: "UTILITY",
    body: [
      "*Your visit summary*",
      "",
      "Clinic: {{1}}",
      "Patient: {{2}}",
      "Doctor: {{3}}",
      "",
      "Medicines:",
      "{{4}}",
      "",
      "Notes:",
      "{{5}}",
      "",
      "Bill: {{6}}",
      "Receipt: {{7}}",
      "",
      "Questions about your medicines? Tap Ask the clinic.",
    ].join("\n"),
    examples: ["City Clinic", "Asha", "Dr Mehta", "Paracetamol 650 1-0-1 5 days After food", "Diagnosis: Viral fever. PDF: https://api.clinicturn.com/public/rx?n=example", "₹500", "https://api.clinicturn.com/public/invoice?t=example"],
    buttons: [BTN_FOLLOW_UP, BTN_ASK],
    outreach: false,
    mustHave: true,
    trigger: "Both the prescription and the bill are ready after the visit",
    group: "after_visit",
    usedIn: "Doctor saves prescription / desk marks Paid",
  },
  {
    name: "payment_receipt",
    switchKey: "paymentReceipt",
    category: "UTILITY",
    body: [
      "*Payment receipt*",
      "",
      "Hello {{1}},",
      "Payment of {{2}} at {{3}} is recorded (queue number {{4}}).",
      "",
      "Open your receipt: {{5}}",
      "",
      "The link is private and works for 90 days.",
    ].join("\n"),
    examples: ["Asha", "₹500", "City Clinic", "12", "https://api.clinicturn.com/public/invoice?t=example"],
    outreach: false,
    mustHave: false,
    trigger: "The desk marks Paid, or taps Send receipt",
    group: "after_visit",
    usedIn: "Queue / Payment",
  },
  {
    name: "queue_paused",
    switchKey: "delayNotice",
    category: "UTILITY",
    body: [
      "*The doctor has stepped out*",
      "",
      "Patient: {{1}}",
      "Doctor: {{2}}",
      "Queue number: {{3}}",
      "Back in: {{4}}",
      "",
      "Your place in line is kept, and you will get a message when it is nearly your turn. Live queue: {{5}}",
      "",
      "Tap a button below if your plans change.",
    ].join("\n"),
    examples: ["Asha", "Dr Mehta", "12", "about 30 minutes", QUEUE_LINK],
    buttons: [BTN_RESCHEDULE, BTN_CANCEL],
    outreach: false,
    mustHave: false,
    trigger: "The doctor pauses the queue (rounds, an emergency, a break)",
    group: "visit_ops",
    usedIn: "Doctor desk - Pause queue",
  },
  {
    name: "reminder_today",
    switchKey: "reminderMorning",
    category: "UTILITY",
    body: "Appointment reminder for {{1}}: appointment with {{2}} today. Queue number: {{3}}. Live queue link: {{4}}. Open the link for your place in line.",
    examples: ["Asha", "Dr Mehta", "12", QUEUE_LINK],
    next: {
      metaName: "reminder_today_pro",
      body: [
        "*Appointment today*",
        "",
        "Patient: {{1}}",
        "Doctor: {{2}}",
        "Queue number: {{3}}",
        "",
        "Open your live queue here:",
        "{{4}}",
        "",
        "Tap a button below to let the clinic know.",
      ].join("\n"),
      examples: ["Asha", "Dr Mehta", "12", QUEUE_LINK],
      buttons: [BTN_ON_WAY, BTN_CHANGE, BTN_CANCEL],
    },
    outreach: false,
    mustHave: true,
    trigger: "2 hours before the booked time (or the doctor's first shift, for the queue)",
    group: "reminders",
    usedIn: "Morning reminder cron",
  },
  {
    name: "reminder_tomorrow",
    switchKey: "reminderEvening",
    category: "UTILITY",
    body: "Appointment reminder: your appointment is on {{1}} with {{2}}. Queue number: {{3}}. Reply CANCEL if you cannot attend.",
    examples: ["13 Nov 2026", "Dr Mehta", "12"],
    next: {
      metaName: "reminder_tomorrow_pro",
      body: [
        "*Appointment tomorrow*",
        "",
        "Date: {{1}}",
        "Doctor: {{2}}",
        "Queue number: {{3}}",
        "",
        "Please confirm with a tap below, or change the date if you cannot come.",
      ].join("\n"),
      examples: ["13 Nov 2026", "Dr Mehta", "12"],
      buttons: [BTN_WILL_COME, BTN_CHANGE, BTN_CANCEL],
    },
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
    next: {
      metaName: "your_turn_pro",
      body: [
        "*Your turn now*",
        "",
        "Hello {{1}},",
        "Please go to the consultation room.",
        "",
        "Doctor: {{2}}",
        "Queue number: {{3}}",
        "",
        "The doctor is ready for you. Tap below if you need a few minutes.",
      ].join("\n"),
      examples: ["Asha", "Dr Mehta", "12"],
      buttons: [BTN_COMING, BTN_FIVE_MIN],
    },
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
    next: {
      metaName: "booking_cancelled_pro",
      body: [
        "*Visit cancelled*",
        "",
        "Hello {{1}},",
        "Your visit with {{2}} on {{3}} has been cancelled by the clinic.",
        "",
        "Tap below if you would like to book another day.",
      ].join("\n"),
      examples: ["Asha", "Dr Mehta", "12 Nov 2026"],
      buttons: [BTN_REBOOK],
    },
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
    next: {
      metaName: "delay_update_pro",
      body: [
        "*Doctor delay*",
        "",
        "Doctor {{1}} is running about {{2}} minutes late.",
        "",
        "Your queue number {{3}} is unchanged.",
        "We will message you again when your turn is close.",
        "",
        "Tap below if this time no longer suits you.",
      ].join("\n"),
      examples: ["Dr Mehta", "20", "12"],
      buttons: [BTN_CHANGE, BTN_CANCEL],
    },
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
    next: {
      metaName: "leave_notice_pro",
      body: [
        "*Doctor unavailable*",
        "",
        "Doctor {{1}} will not be available on {{2}}.",
        "",
        "Please choose another day using the button below, or cancel the visit.",
      ].join("\n"),
      examples: ["Dr Mehta", "14 Nov 2026"],
      buttons: [BTN_CHANGE, BTN_CANCEL],
    },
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
    next: {
      metaName: "chamber_refer_pro",
      body: [
        "*Room change*",
        "",
        "Hello {{1}},",
        "Dr. {{2}} has referred you to {{3}}.",
        "",
        "Queue number: {{4}}",
        "Please go to the consultation room now.",
      ].join("\n"),
      examples: ["Asha", "Mehta", "Dr Shah", "3"],
      buttons: [BTN_ON_WAY],
    },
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
    next: {
      metaName: "prescription_summary_pro",
      body: [
        "*Your prescription*",
        "",
        "Clinic: {{1}}",
        "Patient: {{2}}",
        "Doctor: {{3}}",
        "",
        "Medicines:",
        "{{4}}",
        "",
        "Notes:",
        "{{5}}",
        "",
        "Questions about your medicines? Tap Ask the clinic.",
      ].join("\n"),
      examples: [
        "City Clinic",
        "Asha",
        "Dr Mehta",
        "Paracetamol 500mg twice daily 5 days",
        `Follow-up in 7 days. PDF: ${RX_LINK}`,
      ],
      buttons: [BTN_FOLLOW_UP, BTN_ASK],
    },
    outreach: false,
    mustHave: false,
    trigger: "Doctor saves a prescription",
    group: "after_visit",
    usedIn: "Doctor console - Prescription",
  },
  // --- Labs (diagnostic centres on ClinicTurn) ---
  {
    name: "lab_booked",
    switchKey: "bookingConfirmation",
    category: "UTILITY",
    body: [
      "*Lab booking confirmed*",
      "",
      "Patient: {{1}}",
      "Lab: {{2}}",
      "Tests: {{3}}",
      "When: {{4}}",
      "Where: {{5}}",
      "Total: {{6}}",
      "Queue number: {{7}}",
      "",
      "Before you come: {{8}}",
      "",
      "Use the buttons below to cancel, or to change the date or time.",
    ].join("\n"),
    examples: ["Asha Shah", "City Lab", "CBC, Thyroid profile", "Thu 19 Nov · 8:00 AM", "Home collection · 12 MG Road, 380009", "₹800", "4", "Fast for 10 hours: water is fine."],
    buttons: [BTN_CANCEL, BTN_RESCHEDULE],
    outreach: false,
    mustHave: true,
    trigger: "A patient books tests at a lab",
    group: "booking",
    usedIn: "Lab booking page",
  },
  {
    name: "lab_reminder_tomorrow",
    switchKey: "reminderEvening",
    category: "UTILITY",
    body: [
      "*Lab visit tomorrow*",
      "",
      "Patient: {{1}}",
      "Lab: {{2}}",
      "Tests: {{3}}",
      "When: {{4}}",
      "Where: {{5}}",
      "Queue number: {{6}}",
      "",
      "Before you come: {{7}}",
      "",
      "Use the buttons below to change the date or time, or to cancel.",
    ].join("\n"),
    examples: ["Asha Shah", "City Lab", "CBC, Fasting sugar", "Fri 20 Nov · 9:00 AM", "Home collection · 12 MG Road, 380009", "4", "Fast for 10 hours before the sample. Water is fine."],
    buttons: [BTN_RESCHEDULE, BTN_CANCEL],
    outreach: false,
    mustHave: true,
    trigger: "6 pm the day before a lab visit",
    group: "reminders",
    usedIn: "Evening reminder cron (labs)",
  },
  {
    name: "lab_reminder_today",
    switchKey: "reminderMorning",
    category: "UTILITY",
    body: [
      "*Lab visit today*",
      "",
      "Patient: {{1}}",
      "Lab: {{2}}",
      "Tests: {{3}}",
      "Time: {{4}}",
      "Where: {{5}}",
      "Queue number: {{6}}",
      "",
      "Before you come: {{7}}",
      "Live queue: {{8}}",
      "",
      "Use the buttons below to change the time, or to cancel.",
    ].join("\n"),
    examples: ["Asha Shah", "City Lab", "CBC, Fasting sugar", "9:00 AM", "At the lab · CG Road", "4", "Fast for 10 hours before the sample. Water is fine.", QUEUE_LINK],
    buttons: [BTN_RESCHEDULE, BTN_CANCEL],
    outreach: false,
    mustHave: true,
    trigger: "About 2 hours before the booked time (or before opening, for the queue)",
    group: "reminders",
    usedIn: "Morning reminder cron (labs)",
  },
  {
    name: "lab_cancelled",
    switchKey: "bookingCancelled",
    category: "UTILITY",
    body: "Hello {{1}}, your lab booking at {{2}} on {{3}} has been cancelled by the lab. Tap below to book a new day.",
    examples: ["Asha", "City Lab", "20 Nov 2026"],
    buttons: [BTN_REBOOK],
    outreach: false,
    mustHave: false,
    trigger: "The lab cancels a booking",
    group: "booking",
    usedIn: "Lab desk - Cancel",
  },
  {
    name: "lab_visit_booked",
    switchKey: "bookingConfirmation",
    category: "UTILITY",
    body: [
      "*Lab booking confirmed*",
      "",
      "Patient: {{1}}",
      "Lab: {{2}}",
      "Date: {{3}}",
      "Time: {{4}}",
      "Booking number: {{5}}",
      "",
      "Use the buttons below to cancel or to change the date or time.",
    ].join("\n"),
    examples: ["Asha Shah", "City Lab", "12 Nov 2026", "10:00 AM - 10:15 AM", "12"],
    buttons: [BTN_CANCEL, BTN_RESCHEDULE],
    outreach: false,
    mustHave: true,
    trigger: "The lab desk books a visit (the lab's own booking page sends lab_booked)",
    group: "booking",
    usedIn: "Lab desk - Book appointment",
  },
  {
    name: "lab_payment_due",
    switchKey: "paymentReminder",
    category: "UTILITY",
    body: [
      "*Payment due*",
      "",
      "Patient: {{1}}",
      "Amount: {{2}}",
      "Lab: {{3}}",
      "Booking number: {{4}}",
      "",
      "Pay: {{5}}",
      "",
      "Or pay at the lab when you come.",
    ].join("\n"),
    examples: ["Asha", "₹500", "City Lab", "12", "https://rzp.io/i/example"],
    outreach: false,
    mustHave: false,
    trigger: "The lab desk taps Pay reminder on a Due visit",
    group: "visit_ops",
    usedIn: "Lab desk - Pay reminder",
  },
  {
    name: "lab_payment_receipt",
    switchKey: "paymentReceipt",
    category: "UTILITY",
    body: [
      "*Payment receipt*",
      "",
      "Hello {{1}},",
      "Payment of {{2}} at {{3}} is recorded (booking number {{4}}).",
      "",
      "Open your receipt: {{5}}",
      "",
      "The link is private and works for 90 days.",
    ].join("\n"),
    examples: ["Asha", "₹500", "City Lab", "12", "https://api.clinicturn.com/public/invoice?t=example"],
    outreach: false,
    mustHave: false,
    trigger: "The lab marks Paid, or taps Send receipt",
    group: "after_visit",
    usedIn: "Lab desk - Payment",
  },
  {
    name: "dental_lab_case_update",
    category: "UTILITY",
    body: [
      "*Lab case update*",
      "",
      "Hello {{1}},",
      "Case {{2}} for {{3}} ({{4}}) is now: *{{5}}*.",
      "",
      "{{6}}",
      "",
      "Reply here if you have a question about this case.",
    ].join("\n"),
    examples: ["City Dental Clinic", "1042", "Asha Patel", "Zirconia crown", "Dispatched", "Riya Dental Art"],
    outreach: false,
    mustHave: false,
    trigger: "A dental lab moves a clinic's case to a new step",
    group: "visit_ops",
    usedIn: "Dental lab - Cases",
  },
  {
    name: "dental_lab_invoice",
    category: "UTILITY",
    body: [
      "*Lab invoice*",
      "",
      "Hello {{1}},",
      "{{2}} has sent invoice {{3}} for {{4}}.",
      "Balance due: {{5}}, by {{6}}.",
      "",
      "Open the invoice: {{7}}",
      "",
      "The link is private and works for 120 days.",
    ].join("\n"),
    examples: ["City Dental Clinic", "Riya Dental Art", "RDL-2026-001", "₹5,600", "₹3,600", "23 Dec 2026", "https://api.clinicturn.com/public/dental-invoice?t=example"],
    outreach: false,
    mustHave: false,
    trigger: "A dental lab sends an invoice to a clinic",
    group: "after_visit",
    usedIn: "Dental lab - Invoices",
  },
  {
    name: "lab_closed_notice",
    switchKey: "leaveNotice",
    category: "UTILITY",
    body: [
      "*Lab closed*",
      "",
      "{{1}} is closed on {{2}}.",
      "",
      "Please choose another day using the button below, or cancel the booking.",
    ].join("\n"),
    examples: ["City Lab", "14 Nov 2026"],
    buttons: [BTN_CHANGE, BTN_CANCEL],
    outreach: false,
    mustHave: false,
    trigger: "The lab marks a booked day closed (a holiday)",
    group: "visit_ops",
    usedIn: "Lab settings - Holidays",
  },
  {
    name: "lab_missed",
    switchKey: "noShowRebook",
    category: "MARKETING",
    body: "Hello {{1}}, we missed you for your tests at {{2}} on {{3}} ({{4}}). Tap below to book a new day, or reply STOP to end these reminders.",
    examples: ["Asha", "City Lab", "19 Nov 2026", "CBC, Thyroid profile"],
    buttons: [BTN_REBOOK, BTN_STOP],
    outreach: true,
    mustHave: false,
    trigger: "A lab booking was missed",
    group: "outreach",
    usedIn: "No-show outreach cron (labs)",
  },
  {
    name: "lab_review",
    switchKey: "npsFeedback",
    category: "UTILITY",
    body: "Namaste {{1}}, how was your sample collection and report from {{2}}? Please rate us here: {{3}}\nThank you for your feedback.",
    examples: ["Asha", "City Lab", "https://g.page/r/example/review"],
    outreach: false,
    mustHave: false,
    trigger: "After the report is sent",
    group: "after_visit",
    usedIn: "Lab desk - report sent",
  },
  {
    name: "lab_collector_on_way",
    switchKey: "turnAlert",
    category: "UTILITY",
    body: "*Sample collector on the way*\n\nHello {{1}}, {{2}} from {{3}} is on the way to collect your sample.\nExpected around {{4}}.\n\nPlease keep the house number and gate open, and follow any fasting advice.",
    examples: ["Asha", "Ravi", "City Lab", "9:00 AM"],
    outreach: false,
    mustHave: false,
    trigger: "A collector sets out for a home collection",
    group: "visit_ops",
    usedIn: "Lab desk",
  },
  {
    name: "lab_sample_collected",
    switchKey: "yourTurn",
    category: "UTILITY",
    body: "*Sample received*\n\nHello {{1}}, {{2}} has received your sample for {{3}}.\nYour report is expected {{4}}.\n\nWe will send it here as soon as it is ready.",
    examples: ["Asha", "City Lab", "CBC, Thyroid profile", "by 6 pm today"],
    outreach: false,
    mustHave: false,
    trigger: "The lab marks the sample collected",
    group: "visit_ops",
    usedIn: "Lab desk",
  },
  {
    name: "lab_report_ready",
    switchKey: "prescriptionSummary",
    category: "UTILITY",
    body: "*Your report is ready*\n\nHello {{1}}, your {{2}} report from {{3}} is ready.\n\nOpen it here: {{4}}\n\nThe link is private to you and works for 90 days.",
    examples: ["Asha", "CBC, Thyroid profile", "City Lab", "https://api.clinicturn.com/public/lab-report?t=example"],
    outreach: false,
    mustHave: true,
    trigger: "The lab uploads the report",
    group: "after_visit",
    usedIn: "Lab desk",
  },
  {
    name: "nps_feedback",
    switchKey: "npsFeedback",
    category: "UTILITY",
    body: "Namaste {{1}}, how was your consultation with Dr. {{2}} today? Please rate your experience here: {{3}}\nThank you for your feedback.",
    examples: ["Asha", "Mehta", "https://g.page/r/example/review"],
    next: {
      metaName: "nps_feedback_pro",
      body: [
        "*How was your visit?*",
        "",
        "Namaste {{1}},",
        "How was your consultation with Dr. {{2}} today?",
        "",
        "Tap a button below to rate your visit.",
        "You can also leave a review here:",
        "{{3}}",
        "",
        "Thank you for your feedback.",
      ].join("\n"),
      examples: ["Asha", "Mehta", "https://g.page/r/example/review"],
      buttons: [BTN_RATE_GREAT, BTN_RATE_GOOD, BTN_RATE_BAD],
    },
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
    next: {
      // Meta moved follow_up_recall_pro to MARKETING (its "we look forward to seeing you" and
      // Stop button read as promotion). This version only states the doctor's instruction from
      // the patient's own visit, so it stays UTILITY. Until Meta approves it the UTILITY
      // follow_up_recall goes out (TEMPLATE_SEND_FALLBACKS), never the MARKETING _pro one.
      // v3: the booking link only, no Book follow-up button as well. Until Meta approves it,
      // follow_up_recall_v2 (same values) still goes out.
      metaName: "follow_up_recall_v3",
      category: "UTILITY",
      body: [
        "*Follow-up reminder*",
        "",
        "Namaste {{1}},",
        "At your last visit, Dr. {{2}} asked you to come back for a follow-up check.",
        "",
        "Doctor's note: {{3}}",
        "",
        "To book this follow-up, use this link:",
        "{{4}}",
        "",
        "Reply here if you have any questions about this follow-up.",
      ].join("\n"),
      examples: ["Asha", "Mehta", "Routine Health Review", BOOK_LINK],
    },
    outreach: false,
    mustHave: false,
    trigger: "Follow-up date set on a prescription arrives",
    group: "after_visit",
    usedIn: "Follow-up recall cron",
  },
  {
    name: "no_show_rebook",
    switchKey: "noShowRebook",
    category: "MARKETING",
    body: "Hello {{1}}, we missed you for your visit with Dr. {{2}} on {{3}}. Reply REBOOK to pick a new day, or STOP to end these reminders.",
    examples: ["Asha", "Mehta", "12 Nov 2026"],
    next: {
      metaName: "no_show_rebook_pro",
      category: "MARKETING",
      body: [
        "*We missed you*",
        "",
        "Hello {{1}},",
        "We missed your visit with Dr. {{2}} on {{3}}.",
        "",
        "Tap below to pick a new day, or stop these reminders.",
      ].join("\n"),
      examples: ["Asha", "Mehta", "12 Nov 2026"],
      buttons: [BTN_REBOOK, BTN_STOP],
    },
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
    next: {
      // v2: the booking link is in the message, so no Book button as well. Until Meta approves it,
      // refill_reminder_pro (same values, see TEMPLATE_SEND_FALLBACKS) still goes out.
      metaName: "refill_reminder_pro_v2",
      body: [
        "*Medicine refill*",
        "",
        "Hello {{1}},",
        "Your medicines from Dr. {{2}} are about to run out.",
        "",
        "Please book a review before they finish:",
        "{{3}}",
        "",
        "Tap below to stop these reminders.",
      ].join("\n"),
      examples: ["Asha", "Mehta", BOOK_LINK],
      buttons: [BTN_STOP],
    },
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
    next: {
      // v2: the booking link is in the message, so no Book button as well. Until Meta approves it,
      // chronic_recall_pro (same values, see TEMPLATE_SEND_FALLBACKS) still goes out.
      metaName: "chronic_recall_pro_v2",
      body: [
        "*Check-up reminder*",
        "",
        "Hello {{1}},",
        "It is time for your regular check-up at {{2}}.",
        "",
        "Book your visit here:",
        "{{3}}",
        "",
        "Tap below to stop these reminders.",
      ].join("\n"),
      examples: ["Asha", "City Clinic", BOOK_LINK],
      buttons: [BTN_STOP],
    },
    outreach: true,
    mustHave: false,
    trigger: "Patient's recall date arrives (automation switch)",
    group: "outreach",
    usedIn: "Chronic recall cron",
  },
  {
    name: "medicine_dose_reminder",
    switchKey: "doseReminders",
    category: "UTILITY",
    // States the doctor's own instructions from the patient's visit, so it stays UTILITY.
    body: [
      "*Medicine reminder*",
      "",
      "Hello {{1}},",
      "It is time for your {{2}} medicines prescribed by Dr. {{3}}:",
      "{{4}}",
      "",
      "Tap Taken once you have had them.",
    ].join("\n"),
    examples: ["Asha", "morning", "Mehta", "Paracetamol 650 (1, after food); Pan 40 (1, before food)"],
    // The answer goes to the patient's record for the doctor; the bot sends nothing back.
    buttons: [BTN_DOSE_TAKEN, BTN_DOSE_MISSED, BTN_STOP],
    outreach: false,
    mustHave: false,
    trigger: "Each dose time of a prescription the doctor ticked for reminders (paid add-on)",
    group: "after_visit",
    usedIn: "Dose reminder cron",
  },
  {
    name: "doctor_brief",
    switchKey: "doctorBrief",
    category: "UTILITY",
    // The copy Meta approved first; the layout below is the professional one.
    body: "Good morning {{1}}. Today at {{2}} you have {{3}} visits booked, the first at {{4}}. Your live queue: {{5}} Have a good day.",
    examples: ["Dr Mehta", "City Clinic", "12", "9:00 AM", QUEUE_LINK],
    next: {
      metaName: "doctor_brief_pro",
      body: [
        "*Good morning, {{1}}*",
        "",
        "Clinic: {{2}}",
        "Visits booked today: {{3}}",
        "First visit: {{4}}",
        "",
        "Your live queue:",
        "{{5}}",
        "",
        "Have a good day.",
      ].join("\n"),
      examples: ["Dr Mehta", "City Clinic", "12", "9:00 AM", QUEUE_LINK],
    },
    outreach: false,
    mustHave: false,
    trigger: "An hour before the doctor's first shift (Enterprise)",
    group: "visit_ops",
    usedIn: "Morning brief to each doctor's own WhatsApp",
  },
];

/** Earlier *_pro versions still approved on Meta, kept so their messages read right in Messages. */
const PREVIOUS_PRO_BODIES: Record<string, string> = {
  visit_booked_pro: [
    "*Appointment confirmed*",
    "",
    "Patient: {{1}}",
    "Doctor: {{2}}",
    "Date: {{3}}",
    "Time: {{4}}",
    "Queue number: {{5}}",
    "",
    "Please arrive 10 minutes early. Use the buttons below to cancel, change the date, or get directions.",
  ].join("\n"),
};

export const templateBodies: Record<string, string> = {
  ...PREVIOUS_PRO_BODIES,
  ...Object.fromEntries(
    TEMPLATE_CATALOG.flatMap((row) => {
      const entries: Array<[string, string]> = [[row.name, row.body]];
      if (row.next) entries.push([row.next.metaName, row.next.body]);
      return entries;
    }),
  ),
};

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
  // Retired after Meta moved it to MARKETING; old messages still name it.
  follow_up_recall_pro: "follow_up_recall",
};

/** Live Meta aliases still APPROVED on some accounts — try after the primary live name. */
export const TEMPLATE_SEND_FALLBACKS: Record<string, string[]> = {
  visit_booked: ["visit_confirmed"],
  // A redesigned *_pro version not approved yet: the previous approved one, with the same values.
  visit_booked_pro_v2: ["visit_booked_pro"],
  // A walk-in token before Meta approves walkin_token: the booking confirmation, time "As per queue".
  walkin_token: ["visit_booked_pro_v2", "visit_booked_pro", "visit_booked"],
  turn_alert_pro_v2: ["turn_alert_pro"],
  // Not follow_up_recall_pro: Meta made that one MARKETING. The UTILITY live version, same values.
  follow_up_recall_v2: ["follow_up_recall"],
  follow_up_recall_v3: ["follow_up_recall_v2", "follow_up_recall"],
  refill_reminder_pro_v2: ["refill_reminder_pro"],
  chronic_recall_pro_v2: ["chronic_recall_pro"],
  // A new lab's first bookings, before Meta approves lab_booked: the clinic booking confirmation.
  lab_booked: ["visit_booked_pro_v2", "visit_booked_pro", "visit_booked"],
  // A new lab's reminders and cancellations, before Meta approves the lab versions.
  lab_reminder_tomorrow: ["reminder_tomorrow_pro", "reminder_tomorrow", "visit_reminder_tomorrow"],
  lab_reminder_today: ["reminder_today_pro", "reminder_today", "visit_reminder_today"],
  lab_cancelled: ["booking_cancelled_pro", "booking_cancelled"],
  // "You are next" before Meta approves it: the approved turn alert, "1 patient ahead".
  turn_reminder: ["turn_alert_pro_v2", "turn_alert_pro", "turn_alert"],
  // A pause with a "back in" time, before Meta approves queue_paused: the running-late message.
  queue_paused: ["delay_update_pro", "delay_update"],
  reminder_today: ["visit_reminder_today"],
  reminder_tomorrow: ["visit_reminder_tomorrow"],
  delay_update: ["delay_notice_v2"],
  chamber_refer: ["chamber_handoff_v2"],
};

/**
 * Values for a fallback template that has a different shape. lab_booked sends
 * [patient, lab, tests, "Thu 19 Nov · 8:00 AM", where, total, queue no., preparation].
 */
export function fallbackParams(primary: string, fallback: string, params: string[]): string[] | null {
  // queue_paused: [patient, doctor, queue no., "about 30 minutes", link] → delay_update: [doctor, minutes, queue no.].
  // With no time given ("soon"), a "minutes late" message would say something untrue: skip it.
  if (primary === "queue_paused") {
    const back = params[3] ?? "";
    const minutes = /hour/i.test(back) ? String(60 * Number(back.match(/(\d+)/)?.[1] ?? 1)) : back.match(/(\d+)/)?.[1];
    return minutes ? [params[1] ?? "-", minutes, params[2] ?? "-"] : null;
  }
  // walkin_token: [patient, doctor, date, queue no., link] → the booking confirmation's values.
  if (primary === "walkin_token") {
    if (fallback === "visit_booked") return [params[0] ?? "-", params[1] ?? "-", `${params[2] ?? "-"} · As per queue`, params[3] ?? "-"];
    return [params[0] ?? "-", params[1] ?? "-", params[2] ?? "-", "As per queue", params[3] ?? "-"];
  }
  // turn_reminder: [patient, doctor, queue no., link] → turn_alert: [patient, "1" ahead, doctor, link]
  if (primary === "turn_reminder") return [params[0] ?? "-", "1", params[1] ?? "-", params[3] ?? "-"];
  // lab_reminder_tomorrow: [patient, lab, tests, "Fri 20 Nov · 9:00 AM", where, queue, preparation] → [date, lab, queue]
  if (primary === "lab_reminder_tomorrow") return [(params[3] ?? "-").split(" · ")[0] ?? "-", params[1] ?? "-", params[5] ?? "-"];
  // lab_reminder_today: [patient, lab, tests, time, where, queue, preparation, link] → [patient, lab, queue, link]
  if (primary === "lab_reminder_today") return [params[0] ?? "-", params[1] ?? "-", params[5] ?? "-", params[7] ?? "-"];
  if (primary !== "lab_booked") return params;
  const [day = "-", time = ""] = (params[3] ?? "-").split(" · ");
  const queueTime = !time || /queue order/i.test(time) ? "As per queue" : time;
  if (fallback === "visit_booked") return [params[0] ?? "-", params[1] ?? "-", params[3] ?? "-", params[6] ?? "-"];
  return [params[0] ?? "-", params[1] ?? "-", day, queueTime, params[6] ?? "-"];
}

/** Legacy Meta / code names → logical catalog name. Does not rewrite `*_pro` Meta names. */
export function resolveTemplateName(name: string): string {
  return TEMPLATE_NAME_ALIASES[name.trim()] ?? name.trim();
}

export function catalogByName(name: string): CatalogTemplate | undefined {
  const resolved = resolveTemplateName(name);
  return (
    TEMPLATE_CATALOG.find((row) => row.name === resolved) ??
    TEMPLATE_CATALOG.find((row) => row.next?.metaName === resolved) ??
    // An earlier *_pro version (the fallback of the current one) belongs to the same template.
    TEMPLATE_CATALOG.find((row) => row.next && (TEMPLATE_SEND_FALLBACKS[row.next.metaName] ?? []).includes(resolved))
  );
}

/** Logical catalog key for automation switches / active-version store. */
export function logicalTemplateName(name: string): string {
  return catalogByName(name)?.name ?? resolveTemplateName(name);
}

export function templateNameFamily(name: string): string[] {
  const catalog = catalogByName(name);
  const logical = catalog?.name ?? resolveTemplateName(name);
  const aliases = Object.entries(TEMPLATE_NAME_ALIASES)
    .filter(([, value]) => value === logical)
    .map(([key]) => key);
  const names = [logical, ...aliases.filter((key) => key !== logical)];
  if (catalog?.next) names.push(catalog.next.metaName);
  // A lab's twin is the same message for once-only locks and "last sent" lookups.
  const twin = LAB_TEMPLATE_TWINS[logical]?.name ?? TWIN_OF[logical];
  if (twin && !names.includes(twin)) names.push(twin);
  return names;
}

export function liveVersion(template: CatalogTemplate): TemplateVersionDef {
  return {
    metaName: template.name,
    body: template.body,
    examples: template.examples,
    buttons: template.buttons,
    category: template.category,
  };
}

export function versionDef(template: CatalogTemplate, version: "live" | "next"): TemplateVersionDef | null {
  if (version === "live") return liveVersion(template);
  return template.next ?? null;
}

/** Params count the sender should pass (richest / next when present). */
export function templateFullParamCount(template: CatalogTemplate) {
  const version = template.next ?? liveVersion(template);
  return version.examples.length;
}

export function adaptTemplateParams(template: CatalogTemplate, version: "live" | "next", fullParams: string[]) {
  if (version === "next" || !template.toLiveParams) return fullParams;
  return template.toLiveParams(fullParams);
}

export const MUST_HAVE_TEMPLATE_NAMES = TEMPLATE_CATALOG.filter((row) => row.mustHave).map((row) => row.name);
export const OUTREACH_TEMPLATE_NAMES = TEMPLATE_CATALOG.filter((row) => row.outreach).map((row) => row.name);

/** Every Meta name the sender may store on a message row (live + next + known legacy aliases). */
export const ALL_SENDABLE_TEMPLATE_NAMES: string[] = [
  ...new Set([
    ...TEMPLATE_CATALOG.flatMap((row) => [row.name, ...(row.next ? [row.next.metaName] : [])]),
    ...Object.keys(TEMPLATE_NAME_ALIASES),
    ...Object.values(TEMPLATE_SEND_FALLBACKS).flat(),
  ]),
];

const IDEMPOTENT_LOGICAL_NAMES = new Set([
  "visit_booked",
  "reminder_tomorrow",
  "reminder_today",
  "turn_alert",
  "leave_notice",
  "nps_feedback",
  "chamber_refer",
  "prescription_summary",
  "follow_up_recall",
  "no_show_rebook",
  "time_passed",
  "refill_reminder",
  "your_turn",
  "booking_cancelled",
  "lab_reminder_tomorrow",
  "lab_reminder_today",
  "lab_cancelled",
  "lab_missed",
  "lab_review",
  "turn_reminder",
  "visit_payment_due",
  "payment_receipt",
]);

/** Meta names that must stay once-per-appointment in the messages unique index. */
export const IDEMPOTENT_META_TEMPLATE_NAMES: string[] = ALL_SENDABLE_TEMPLATE_NAMES.filter((name) => {
  const logical = TEMPLATE_NAME_ALIASES[name] ?? (name.endsWith("_pro") ? name.slice(0, -4) : name);
  return IDEMPOTENT_LOGICAL_NAMES.has(logical) || IDEMPOTENT_LOGICAL_NAMES.has(name);
});

export function visitTimeLabel(timeSlot?: string | null) {
  const value = timeSlot?.trim();
  return value || "As per queue";
}

export function templateLintErrors(
  template: Pick<TemplateVersionDef, "body" | "examples" | "buttons">,
): string[] {
  const errors: string[] = [];
  // Meta writes an authentication template's wording itself: only its button is ours.
  if ((template.buttons ?? []).some((button) => button.type === "OTP")) return errors;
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
  if (/\btoken\b/i.test(body)) errors.push('says "token"; write "queue number"');
  for (const button of template.buttons ?? []) {
    if (button.type === "OTP") continue;
    if (!button.text.trim()) errors.push("a button has an empty label");
    if (button.text.length > 25) errors.push(`button "${button.text}" is longer than 25 characters`);
    if (button.type === "URL" && !button.url.trim()) errors.push(`URL button "${button.text}" has no url`);
  }
  if ((template.buttons?.length ?? 0) > 3) errors.push("more than 3 buttons");
  return errors;
}

export function outreachFlagOn() {
  return process.env.WHATSAPP_OUTREACH_TEMPLATES_APPROVED === "1";
}

/** Messages only a doctor's clinic sends (prescriptions, refills, the doctor's brief, the queue calls). */
const CLINIC_ONLY_TEMPLATES = new Set([
  // A lab sends its own lab_* twin of these (LAB_TEMPLATE_TWINS).
  "visit_booked",
  "visit_payment_due",
  "payment_receipt",
  "leave_notice",
  // A lab has no doctor running late.
  "delay_update",
  "queue_paused",
  "turn_reminder",
  // A lab sends its own lab_* versions of these.
  "reminder_today",
  "reminder_tomorrow",
  "booking_cancelled",
  "no_show_rebook",
  "time_passed",
  "nps_feedback",
  "turn_alert",
  "your_turn",
  "chamber_refer",
  "prescription_summary",
  "follow_up_recall",
  "refill_reminder",
  "chronic_recall",
  "medicine_dose_reminder",
  "doctor_brief",
]);

/**
 * A clinic template's twin for a lab: same moment, a lab's words ("booking number", "Lab:", "the lab
 * is closed"). Senders keep naming the clinic template; the notification service swaps it for a lab,
 * rewriting the values where the twin needs the lab's name instead of a doctor's.
 */
export const LAB_TEMPLATE_TWINS: Record<string, { name: string; params?: (params: string[], lab: { name: string }) => string[] }> = {
  // [name, doctor, date, time, queue] → [name, lab, date, time, booking]
  visit_booked: { name: "lab_visit_booked", params: (p, lab) => [p[0] ?? "-", lab.name, p[2] ?? "-", p[3] ?? "-", p[4] ?? "-"] },
  visit_payment_due: { name: "lab_payment_due" },
  payment_receipt: { name: "lab_payment_receipt" },
  // [doctor, date] → [lab, date]
  leave_notice: { name: "lab_closed_notice", params: (p, lab) => [lab.name, p[1] ?? "-"] },
};

const TWIN_OF: Record<string, string> = Object.fromEntries(Object.entries(LAB_TEMPLATE_TWINS).map(([clinic, twin]) => [twin.name, clinic]));

/** Who a template is for: a clinic, a lab, or both (the one-time code, and messages they share). */
export function templateAudience(name: string): "clinic" | "lab" | "dental_lab" | "both" {
  if (name.startsWith("dental_lab_")) return "dental_lab";
  if (name.startsWith("lab_")) return "lab";
  if (CLINIC_ONLY_TEMPLATES.has(name)) return "clinic";
  return "both";
}

/** The templates a clinic or a lab uses: a lab gets its own lab_* set, a clinic never sees them. */
export function templatesForKind(kind: ClinicKind | null | undefined, scope: "shared" | "clinic" = "shared") {
  // A clinic's own account never sends the ClinicTurn-only templates (the booking code).
  const rows = scope === "clinic" ? TEMPLATE_CATALOG.filter((row) => !row.platformOnly) : TEMPLATE_CATALOG;
  if (!kind) return rows;
  // A dental lab sends only its own dental_lab_* messages (case steps, invoices) to clinics.
  if (kind === "dental_lab") return rows.filter((row) => row.name.startsWith("dental_lab_"));
  return rows.filter((row) =>
    row.name.startsWith("dental_lab_") ? false : kind === "lab" ? !CLINIC_ONLY_TEMPLATES.has(row.name) : !row.name.startsWith("lab_"),
  );
}
