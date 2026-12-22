/** A collector is a lab login that only sees and updates the home collections it is sent on. */
export type Role = "owner" | "receptionist" | "doctor" | "collector" | "superadmin";
export type ApptStatus = "booked" | "arrived" | "in_consultation" | "done" | "no_show" | "cancelled";
export type ApptSource = "whatsapp" | "walkin" | "web";

export type ApptPriority = "normal" | "high" | "emergency";
export type PaymentStatus = "paid" | "pending" | "free";
export type PaymentMode = "cash" | "upi" | "card" | "other";

/** ClinicTurn is sold in India only: one country, rupees, Indian dates. */
export type ClinicCountry = "IN";
export type ClinicCurrency = "INR";
export type ClinicDateFormat = "DD/MM/YYYY";

/** The free trial on Solo, Starter and Pro. One per owner email and one per clinic mobile. */
export const TRIAL_DAYS = 60;

/** Paid plan periods an admin can approve (months). */
export const BILLING_PERIOD_MONTHS = [1, 12] as const;
export type BillingPeriodMonths = (typeof BILLING_PERIOD_MONTHS)[number];

export function isBillingPeriodMonths(value: number): value is BillingPeriodMonths {
  return (BILLING_PERIOD_MONTHS as readonly number[]).includes(value);
}

/** ISO end date for an approved paid period starting now. */
export function planExpiresAtFromMonths(months: BillingPeriodMonths, from = new Date()): string {
  const end = new Date(from.getTime());
  const day = end.getUTCDate();
  // Jump from the 1st so 31 Jan + 1 month lands on the last day of February, not in March.
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  return end.toISOString();
}

export type PatientVitals = {
  bpSystolic?: number | null;
  bpDiastolic?: number | null;
  pulse?: number | null;
  weightKg?: number | null;
  temperatureF?: number | null;
  spo2?: number | null;
};

export type PrescriptionItem = {
  medicineName: string;
  dosage: string;
  duration: string;
  instruction: string;
  /** Doses morning-afternoon-night as "1-0-1" (or "1-1-1-1", "SOS"); lets the PDF say it in the patient's language. */
  pattern?: string | null;
  timing?: RxTiming | null;
  days?: number | null;
};

export type RxTiming = "after_food" | "before_food" | "empty_stomach" | "bedtime" | "with_food";
export type RxLanguage = "en" | "hi" | "gu";

export type DigitalRx = {
  accentColor?: string;
  rxId?: string;
  doctorId?: string;
  doctorName?: string;
  complaints?: string | null;
  diagnosis?: string | null;
  advice?: string | null;
  followUpDays?: number | null;
  medicines: PrescriptionItem[];
  instructions?: string | null;
  /** The language of the patient's dose instructions on the PDF (English is always printed too). */
  language?: RxLanguage;
  /** The doctor asked for WhatsApp reminders at each dose time (the clinic's dose-reminder add-on). */
  doseReminders?: boolean;
  createdAt?: string;
};

export const ACTIVE_STATUSES: ApptStatus[] = ["booked", "arrived", "in_consultation"];
export const TERMINAL_STATUSES: ApptStatus[] = ["done", "no_show", "cancelled"];

export const CONSENT_VERSION = "2026-10-17";
/** Meta templates already say "Dr. {{n}}", and doctor names are usually stored as "Dr. Mehta". */
export function doctorNameWithoutTitle(name: string) {
  return name.replace(/^\s*dr\.?\s+/i, "").trim() || name;
}

/**
 * The AI add-on, a subscription of its own: the owner switches it on, it runs only until
 * `activeUntil`, and every AI call spends credits. Any of the three missing and AI stays off.
 */
export type ClinicAi = { enabled: boolean; activeUntil: string | null; credits: number };

/** The pages each role opens by default in this clinic; a missing role uses ClinicTurn's defaults. */
export type RoleAccess = { receptionist?: string[] | null; doctor?: string[] | null };

export type StaffRecord = {
  id: string;
  clinicId: string | null;
  role: Role;
  name: string;
  email: string;
  passwordHash: string;
  /** Incremented on password change so tokens signed before the change stop working. */
  tokenVersion: number;
  /** False until a new clinic chooses a password after the email code. Missing means the password is already set. */
  passwordSet: boolean;
  doctorId: string | null;
  deletedAt: string | null;
  /**
   * A doctor running the clinic alone: no reception login and the only active doctor. Patients walk
   * in one after another, so this doctor also does the desk's work (fees, receipts, reminders, chat).
   * Set when the login is read; never stored.
   */
  soloDesk?: boolean;
  /** What the login's account is (clinic, lab, dental lab). Set when the login is read; never stored. */
  accountKind?: ClinicKind;
  /** Pages the owner gave this reception or doctor login (lib/permissions.ts). Null: the role's defaults. */
  permissions?: string[] | null;
  /** The clinic's own defaults per role (Settings → Roles & access), read with the login. */
  roleAccess?: RoleAccess | null;
};

/** Owner, reception, or a doctor running the clinic alone (no reception login, the only doctor). */
export function canRunDesk(staff: Pick<StaffRecord, "role" | "soloDesk">): boolean {
  return staff.role === "owner" || staff.role === "receptionist" || (staff.role === "doctor" && staff.soloDesk === true);
}

export type ClinicStatus = "active" | "inactive" | "suspended";
/**
 * A clinic with doctors, a diagnostic lab with collection counters, or a dental lab (dental art)
 * that makes crowns, bridges and dentures for clinics. A dental lab is created only by ClinicTurn admin.
 */
export type ClinicKind = "clinic" | "lab" | "dental_lab";
/**
 * Every clinic plan, cheapest first. Solo is one doctor who is also the owner, with no reception:
 * the patients' WhatsApp line runs the queue. Labs and dental labs never use Solo.
 */
export const CLINIC_PLANS = ["solo", "starter", "pro", "enterprise"] as const;
export type ClinicPlan = (typeof CLINIC_PLANS)[number];

/** Plans that start with the 2-month free trial: Pro and every plan below it. Enterprise is paid from day one. */
const TRIAL_PLANS: readonly ClinicPlan[] = ["solo", "starter", "pro"];
export function planHasTrial(plan: ClinicPlan | null | undefined) {
  return TRIAL_PLANS.includes(plan || "starter");
}
/** Plans a diagnostic lab can be on (Solo is for one doctor working alone). */
export const LAB_PLANS = ["solo", "starter", "pro", "enterprise"] as const satisfies readonly ClinicPlan[];
export type ClinicSubscriptionStatus = "trialing" | "active" | "past_due" | "cancelled";

export type PlanLimits = {
  label: string;
  maxDoctors: number;
  /** WhatsApp messages the clinic may send each calendar month before using bought credits. */
  monthlyMessageCredits: number;
  allowDedicatedWhatsApp: boolean;
  allowTvDisplay: boolean;
  allowGoogleReview: boolean;
  allowDigitalRx: boolean;
  allowDeskUpi: boolean;
  allowDeskCard: boolean;
  allowPrioritySupport: boolean;
  allowStaffInbox: boolean;
  /** Extra front-desk logins. Every plan but Solo has them. */
  allowReceptionistLogins: boolean;
  /**
   * Pro and Enterprise: setting up the clinic's own WhatsApp Business number (its name on every chat).
   */
  allowOwnWhatsAppNumber: boolean;
  /** Pro and Enterprise: weekly owner report, doctors' morning brief, and long-wait alerts. */
  allowAdvancedAutomation: boolean;
  /** Pro and Enterprise: the owner picks which WhatsApp messages go out. Starter has a fixed set. */
  allowChooseAutomation: boolean;
  /** Pro+: visit insights (footfall, collection, doctor load). */
  allowReports: boolean;
  /** Enterprise: download every visit as CSV. */
  allowReportsCsv: boolean;
  /** Labs: sample collection at the patient's home, with collectors assigned to each visit. */
  allowHomeCollection: boolean;
  /** Lab collector logins (home sample collection staff). */
  maxCollectors: number;
  /** Reception logins across all branches. Starter 1, Pro 2, Enterprise 5. */
  maxReceptionists: number;
  /** Same-owner locations (primary + extras). Starter 1, Pro 2, Enterprise 3. */
  maxBranches: number;
};

/** Default monthly prices. The live prices are in the pricing store (Admin → Pricing). */
export const PLAN_PRICES: Record<ClinicPlan, { INR: number }> = {
  solo: { INR: 999 },
  starter: { INR: 1999 },
  pro: { INR: 4499 },
  enterprise: { INR: 9999 },
};

/** A lab's default monthly prices (Admin → Pricing can change them). */
export const LAB_PLAN_PRICES: Record<ClinicPlan, { INR: number }> = {
  // Never sold to a lab (LAB_PLANS); kept so every plan has a price.
  solo: { INR: 999 },
  starter: { INR: 999 },
  pro: { INR: 2999 },
  enterprise: { INR: 5999 },
};

/** A lab's default yearly totals: two months free. */
export const LAB_PLAN_ANNUAL_PRICES: Record<ClinicPlan, { INR: number }> = {
  solo: { INR: 9990 },
  starter: { INR: 9990 },
  pro: { INR: 29990 },
  enterprise: { INR: 59990 },
};

/**
 * A dental lab has one plan: a year at ₹15,000 or a month at ₹1,500, after a 10-day free trial.
 * It is stored as plan "pro" (so the trial and own-WhatsApp rules apply) with kind "dental_lab".
 */
export const DENTAL_LAB_PRICES = { monthly: 1500, annual: 15000 } as const;
export const DENTAL_LAB_TRIAL_DAYS = 10;

/** Who free / trial dental labs must call until ClinicTurn admin opens the desk. */
export const PLATFORM_APPROVAL_CONTACT = {
  name: "Sandeep Prajapati",
  phone: "9909228051",
  phoneDisplay: "+91 99092 28051",
} as const;

/** One seat more than the plan includes, per month (a year costs 10 months). Admin → Pricing can change them. */
export type ExtraSeatPrices = { doctor: number; reception: number; collector: number; branch: number };

export const EXTRA_SEAT_PRICES: Record<"clinic" | "lab", ExtraSeatPrices> = {
  clinic: { doctor: 599, reception: 299, collector: 299, branch: 1499 },
  lab: { doctor: 599, reception: 299, collector: 299, branch: 999 },
};

/** Seats on top of the plan: bought (`extraSeats`, paid every period) or given free (`bonusSeats`). */
export type SeatCounts = { doctors: number; reception: number; collectors: number; branches: number };

/** When a clinic on its own WhatsApp number is warned that its Meta balance is running out (₹). */
export const META_BALANCE_ALERTS = { firstInr: 100, lastInr: 10 } as const;

export const PLAN_LIMITS: Record<ClinicPlan, PlanLimits> = {
  // One doctor who is also the owner. No reception logins: patients check in on WhatsApp and the
  // doctor taps Next. Reminders and the live queue are on; extras wait for an upgrade.
  solo: {
    label: "Solo",
    maxDoctors: 1,
    monthlyMessageCredits: 300,
    allowDedicatedWhatsApp: false,
    allowTvDisplay: false,
    allowGoogleReview: false,
    allowDigitalRx: true,
    allowDeskUpi: true,
    allowDeskCard: false,
    allowPrioritySupport: false,
    allowStaffInbox: false,
    allowReceptionistLogins: false,
    allowOwnWhatsAppNumber: false,
    allowAdvancedAutomation: false,
    allowChooseAutomation: false,
    allowReports: false,
    allowReportsCsv: false,
    allowHomeCollection: false,
    maxReceptionists: 0,
    maxCollectors: 0,
    maxBranches: 1,
  },
  starter: {
    label: "Starter",
    maxDoctors: 2,
    monthlyMessageCredits: 500,
    allowDedicatedWhatsApp: false,
    allowTvDisplay: false,
    allowGoogleReview: false,
    allowDigitalRx: true,
    // UPI is on every plan: Solo has it, so the bigger plan must too.
    allowDeskUpi: true,
    allowDeskCard: false,
    allowPrioritySupport: false,
    allowStaffInbox: false,
    allowReceptionistLogins: true,
    allowOwnWhatsAppNumber: false,
    allowAdvancedAutomation: false,
    allowChooseAutomation: false,
    allowReports: false,
    allowReportsCsv: false,
    allowHomeCollection: false,
    maxReceptionists: 1,
    maxCollectors: 0,
    maxBranches: 1,
  },
  pro: {
    label: "Pro",
    maxDoctors: 10,
    monthlyMessageCredits: 2000,
    allowDedicatedWhatsApp: true,
    allowTvDisplay: true,
    allowGoogleReview: true,
    allowDigitalRx: true,
    allowDeskUpi: true,
    // Desk card is a POS confirmation record (no gateway) — same as UPI confirm on Pro.
    allowDeskCard: true,
    allowPrioritySupport: false,
    allowStaffInbox: true,
    allowReceptionistLogins: true,
    allowOwnWhatsAppNumber: true,
    // Pro: live insights (footfall / collection / doctor load). CSV export stays Enterprise.
    allowAdvancedAutomation: true,
    allowChooseAutomation: true,
    allowReports: true,
    allowReportsCsv: false,
    allowHomeCollection: true,
    maxReceptionists: 2,
    maxCollectors: 3,
    maxBranches: 2,
  },
  enterprise: {
    label: "Enterprise",
    maxDoctors: 20,
    monthlyMessageCredits: 5000,
    allowDedicatedWhatsApp: true,
    allowTvDisplay: true,
    allowGoogleReview: true,
    allowDigitalRx: true,
    allowDeskUpi: true,
    allowDeskCard: true,
    allowPrioritySupport: true,
    allowStaffInbox: true,
    allowReceptionistLogins: true,
    allowOwnWhatsAppNumber: true,
    allowAdvancedAutomation: true,
    allowChooseAutomation: true,
    allowReports: true,
    allowReportsCsv: true,
    allowHomeCollection: true,
    maxReceptionists: 5,
    maxCollectors: 8,
    maxBranches: 3,
  },
};

/**
 * A diagnostic lab's plans, kept apart from a clinic's so either can change on its own. A lab has
 * no doctors (its two collection counters come from its hours and are not seats); it has reception
 * and, from Pro, home-sample collectors. Features a lab shares with a clinic come from PLAN_LIMITS.
 */
export const LAB_PLAN_LIMITS: Record<ClinicPlan, PlanLimits> = {
  // Never sold to a lab (LAB_PLANS); a lab that somehow has it gets Starter's limits.
  solo: { ...PLAN_LIMITS.starter, maxReceptionists: 1, maxCollectors: 1, maxBranches: 1, allowHomeCollection: true },
  // Even a small lab collects samples at home, so Starter has one collector.
  starter: { ...PLAN_LIMITS.starter, maxReceptionists: 1, maxCollectors: 1, maxBranches: 1, allowHomeCollection: true },
  pro: { ...PLAN_LIMITS.pro, maxReceptionists: 2, maxCollectors: 3, maxBranches: 2 },
  enterprise: { ...PLAN_LIMITS.enterprise, maxReceptionists: 5, maxCollectors: 8, maxBranches: 3 },
};

/** A dental lab's limits: its own WhatsApp number, lab staff logins, no doctors or collectors. */
export const DENTAL_LAB_LIMITS: PlanLimits = {
  ...PLAN_LIMITS.pro,
  label: "Dental Lab",
  maxDoctors: 0,
  monthlyMessageCredits: 2000,
  allowTvDisplay: false,
  allowGoogleReview: false,
  allowDigitalRx: false,
  allowHomeCollection: false,
  maxReceptionists: 5,
  maxCollectors: 0,
  maxBranches: 1,
};

/** The seats a plan includes. Admin → Pricing can change them for clinics and labs on their own. */
export type PlanSeats = { doctors: number; reception: number; collectors: number; branches: number };

export function defaultPlanSeats(kind: "clinic" | "lab", plan: ClinicPlan): PlanSeats {
  const limits = kind === "lab" ? LAB_PLAN_LIMITS[plan] : PLAN_LIMITS[plan];
  return { doctors: limits.maxDoctors, reception: limits.maxReceptionists, collectors: limits.maxCollectors, branches: limits.maxBranches };
}

/**
 * Seats one clinic or lab has instead of its plan's (Admin → Clinics → Seats for this clinic), for a
 * deal made with that customer. A missing number means the plan's. `messages` is the monthly
 * WhatsApp allowance.
 */
export type ClinicSeatOverrides = Partial<PlanSeats & { messages: number }>;

/** The seats saved in Admin → Pricing, loaded with the price list (see pricing.service). */
let savedSeats: Record<"clinic" | "lab", Partial<Record<ClinicPlan, Partial<PlanSeats>>>> = { clinic: {}, lab: {} };

export function setSavedPlanSeats(next: Record<"clinic" | "lab", Partial<Record<ClinicPlan, Partial<PlanSeats>>>>) {
  savedSeats = next;
}

/**
 * The limits for this clinic or lab: a lab reads LAB_PLAN_LIMITS, a clinic PLAN_LIMITS, and the seats
 * saved in Admin → Pricing take the place of the code's seats.
 */
export function planLimitsFor(
  clinic:
    | {
        plan?: ClinicPlan | null;
        kind?: ClinicKind | null;
        seatOverrides?: ClinicSeatOverrides | null;
        extraSeats?: Partial<SeatCounts> | null;
        bonusSeats?: Partial<SeatCounts> | null;
      }
    | null
    | undefined,
): PlanLimits {
  const plan = clinic?.plan || "starter";
  if (clinic?.kind === "dental_lab") {
    const seats = definedOnly(clinic.seatOverrides);
    const more = (key: keyof SeatCounts) => Math.max(0, clinic.extraSeats?.[key] ?? 0) + Math.max(0, clinic.bonusSeats?.[key] ?? 0);
    return {
      ...DENTAL_LAB_LIMITS,
      maxReceptionists: (seats.reception ?? DENTAL_LAB_LIMITS.maxReceptionists) + more("reception"),
    };
  }
  const kind = clinic?.kind === "lab" ? "lab" : "clinic";
  const base = kind === "lab" ? LAB_PLAN_LIMITS[plan] : PLAN_LIMITS[plan];
  // This clinic's own deal first, then the plan's seats from Admin → Pricing, then the code's.
  const seats = { ...savedSeats[kind][plan], ...definedOnly(clinic?.seatOverrides) };
  // Seats bought on top of the plan, and seats given free (kept from before a plan change).
  const more = (key: keyof SeatCounts) => Math.max(0, clinic?.extraSeats?.[key] ?? 0) + Math.max(0, clinic?.bonusSeats?.[key] ?? 0);
  return {
    ...base,
    maxDoctors: (seats.doctors ?? base.maxDoctors) + more("doctors"),
    maxReceptionists: (seats.reception ?? base.maxReceptionists) + more("reception"),
    maxCollectors: (seats.collectors ?? base.maxCollectors) + more("collectors"),
    maxBranches: (seats.branches ?? base.maxBranches) + more("branches"),
  };
}

/** The plan's own seats for this clinic, before any extra or free seats. */
export function planSeatsOnly(clinic: { plan?: ClinicPlan | null; kind?: ClinicKind | null; seatOverrides?: ClinicSeatOverrides | null } | null | undefined): SeatCounts {
  const limits = planLimitsFor({ plan: clinic?.plan, kind: clinic?.kind, seatOverrides: clinic?.seatOverrides });
  return { doctors: limits.maxDoctors, reception: limits.maxReceptionists, collectors: limits.maxCollectors, branches: limits.maxBranches };
}

function definedOnly(overrides: ClinicSeatOverrides | null | undefined): Partial<PlanSeats> {
  if (!overrides) return {};
  return Object.fromEntries(
    (["doctors", "reception", "collectors", "branches"] as const).filter((key) => typeof overrides[key] === "number").map((key) => [key, overrides[key]]),
  );
}

/** Default yearly totals. The live prices are in the pricing store (Admin → Pricing). */
export const PLAN_ANNUAL_PRICES: Record<ClinicPlan, { INR: number }> = {
  solo: { INR: 9990 },
  starter: { INR: 19990 },
  pro: { INR: 44990 },
  enterprise: { INR: 99990 },
};

export function planPeriodPrice(plan: ClinicPlan, currency: ClinicCurrency, months: BillingPeriodMonths): number {
  return months === 12 ? PLAN_ANNUAL_PRICES[plan][currency] : PLAN_PRICES[plan][currency];
}

/**
 * What a clinic owner can switch off: every WhatsApp message the clinic sends on its own, plus the
 * owner's evening email. Missing values use `DEFAULT_AUTOMATION`, so older clinics keep sending.
 */
export const AUTOMATION_KEYS = [
  "bookingConfirmation",
  "reminderEvening",
  "reminderMorning",
  "turnAlert",
  /** A booked time passed and the patient has not come: "still coming?", the same day. */
  "timePassed",
  "yourTurn",
  "delayNotice",
  "leaveNotice",
  "bookingCancelled",
  "chamberHandoff",
  "prescriptionSummary",
  "npsFeedback",
  "followUpRecall",
  "noShowRebook",
  "refillReminders",
  "chronicRecalls",
  /** Paid add-on: the patient's medicine times on WhatsApp, for prescriptions the doctor ticks. */
  "doseReminders",
  "paymentReminder",
  "paymentReceipt",
  "dailySummary",
  // Enterprise automations.
  "weeklyReport",
  "doctorBrief",
  "longWaitAlert",
] as const;

export type ClinicAutomation = Record<(typeof AUTOMATION_KEYS)[number], boolean>;

/** Sent unless switched off, except dose reminders: several messages a day, so the owner opts in. */
export const DEFAULT_AUTOMATION: ClinicAutomation = {
  ...(Object.fromEntries(AUTOMATION_KEYS.map((key) => [key, true])) as ClinicAutomation),
  doseReminders: false,
};

/**
 * Starter's fixed set: the messages every visit needs, from booking to prescription. A Starter
 * clinic cannot switch these or add others; Pro and Enterprise choose their own from every message.
 */
export const STARTER_AUTOMATION: ClinicAutomation = {
  bookingConfirmation: true,
  reminderEvening: true,
  reminderMorning: true,
  turnAlert: true,
  timePassed: true,
  yourTurn: true,
  delayNotice: true,
  leaveNotice: true,
  bookingCancelled: true,
  chamberHandoff: true,
  prescriptionSummary: true,
  dailySummary: true,
  paymentReminder: true,
  paymentReceipt: true,
  npsFeedback: false,
  followUpRecall: false,
  noShowRebook: false,
  refillReminders: false,
  chronicRecalls: false,
  doseReminders: false,
  weeklyReport: false,
  doctorBrief: false,
  longWaitAlert: false,
};

/** What a clinic actually sends: Starter's fixed set, or the clinic's own choice on Pro and Enterprise. */
export function effectiveAutomation(plan: ClinicPlan | undefined | null, stored: Partial<ClinicAutomation> | undefined | null): ClinicAutomation {
  if (!PLAN_LIMITS[plan || "starter"].allowChooseAutomation) return { ...STARTER_AUTOMATION };
  return { ...DEFAULT_AUTOMATION, ...(stored ?? {}) };
}

/**
 * Default extra WhatsApp credit packs. Superadmin can change credits and prices in Admin → Pricing;
 * the ids stay fixed. Each credit must cost more than one Meta utility message (about ₹0.136 with GST).
 */
/**
 * Self-serve WhatsApp credit packs (clinic Settings → Buy).
 * Priced above Meta’s India Utility cost so ClinicTurn keeps margin on top-ups.
 */
export const CREDIT_PACKS = [
  { id: "credits_1k", credits: 1000, priceInr: 399 },
  { id: "credits_5k", credits: 5000, priceInr: 1499 },
  { id: "credits_20k", credits: 20000, priceInr: 4999 },
] as const;

/** Manual / custom top-up: clinic picks a count; billed at least this ₹ per credit. */
export const MANUAL_CREDIT_MIN_INR = 0.35;
export const MANUAL_CREDIT_MIN = 500;
export const MANUAL_CREDIT_MAX = 100_000;
export const MANUAL_CREDIT_STEP = 100;

export type CreditPackId = (typeof CREDIT_PACKS)[number]["id"];

/** Default credits for one message Meta bills as Marketing (about ₹1.02 with GST, vs ₹0.136 for Utility). */
export const MARKETING_CREDIT_COST = 7;

export function allowedDeskModes(plan: ClinicPlan, _country: ClinicCountry = "IN"): PaymentMode[] {
  const limits = PLAN_LIMITS[plan];
  const modes: PaymentMode[] = ["cash"];
  if (limits.allowDeskUpi) modes.push("upi");
  if (limits.allowDeskCard) modes.push("card");
  return modes;
}

export function isDeskModeAllowed(
  plan: ClinicPlan,
  country: ClinicCountry,
  mode: PaymentMode | null | undefined,
): boolean {
  if (!mode) return true;
  return allowedDeskModes(plan, country).includes(mode);
}
