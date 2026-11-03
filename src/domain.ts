export type Role = "owner" | "receptionist" | "doctor" | "superadmin";
export type ApptStatus = "booked" | "arrived" | "in_consultation" | "done" | "no_show" | "cancelled";
export type ApptSource = "whatsapp" | "walkin" | "web";

export type ApptPriority = "normal" | "high" | "emergency";
export type PaymentStatus = "paid" | "pending" | "free";
export type PaymentMode = "cash" | "upi" | "card" | "zelle" | "insurance" | "other";

export type ClinicCountry = "IN" | "US";
export type ClinicCurrency = "INR" | "USD";
export type ClinicDateFormat = "DD/MM/YYYY" | "MM/DD/YYYY";

/** Self-serve Pro trial. One per owner email and one per clinic mobile. */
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
};

export type DigitalRx = {
  rxId?: string;
  doctorId?: string;
  doctorName?: string;
  complaints?: string | null;
  diagnosis?: string | null;
  advice?: string | null;
  followUpDays?: number | null;
  medicines: PrescriptionItem[];
  instructions?: string | null;
  createdAt?: string;
};

export const ACTIVE_STATUSES: ApptStatus[] = ["booked", "arrived", "in_consultation"];
export const TERMINAL_STATUSES: ApptStatus[] = ["done", "no_show", "cancelled"];

export const CONSENT_VERSION = "2026-10-17";
/** Meta templates already say "Dr. {{n}}", and doctor names are usually stored as "Dr. Mehta". */
export function doctorNameWithoutTitle(name: string) {
  return name.replace(/^\s*dr\.?\s+/i, "").trim() || name;
}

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
};

export type ClinicStatus = "active" | "inactive" | "suspended";
export type ClinicPlan = "starter" | "pro" | "enterprise";
export type ClinicSubscriptionStatus = "trialing" | "active" | "past_due" | "cancelled";

export type PlanLimits = {
  label: string;
  maxDoctors: number;
  allowDedicatedWhatsApp: boolean;
  allowTvDisplay: boolean;
  allowGoogleReview: boolean;
  allowDigitalRx: boolean;
  allowDeskUpi: boolean;
  allowDeskCard: boolean;
  allowPrioritySupport: boolean;
  allowStaffInbox: boolean;
  /** Extra front-desk logins. Starter stays owner plus one doctor. */
  allowReceptionistLogins: boolean;
};

export const PLAN_PRICES: Record<ClinicPlan, { INR: number; USD: number }> = {
  starter: { INR: 1999, USD: 29 },
  pro: { INR: 4999, USD: 79 },
  enterprise: { INR: 9999, USD: 199 },
};

export const PLAN_LIMITS: Record<ClinicPlan, PlanLimits> = {
  starter: {
    label: "Starter",
    maxDoctors: 1,
    allowDedicatedWhatsApp: false,
    allowTvDisplay: false,
    allowGoogleReview: false,
    allowDigitalRx: true,
    allowDeskUpi: false,
    allowDeskCard: false,
    allowPrioritySupport: false,
    allowStaffInbox: false,
    allowReceptionistLogins: false,
  },
  pro: {
    label: "Pro",
    maxDoctors: 5,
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
  },
  enterprise: {
    label: "Enterprise",
    maxDoctors: 50,
    allowDedicatedWhatsApp: true,
    allowTvDisplay: true,
    allowGoogleReview: true,
    allowDigitalRx: true,
    allowDeskUpi: true,
    allowDeskCard: true,
    allowPrioritySupport: true,
    allowStaffInbox: true,
    allowReceptionistLogins: true,
  },
};

/** Yearly totals, matching the public pricing page. */
export const PLAN_ANNUAL_PRICES: Record<ClinicPlan, { INR: number; USD: number }> = {
  starter: { INR: 19188, USD: 288 },
  pro: { INR: 47988, USD: 768 },
  enterprise: { INR: 95988, USD: 1908 },
};

export function planPeriodPrice(plan: ClinicPlan, currency: ClinicCurrency, months: BillingPeriodMonths): number {
  return months === 12 ? PLAN_ANNUAL_PRICES[plan][currency] : PLAN_PRICES[plan][currency];
}

/** What a clinic owner can switch off. Missing values use `DEFAULT_AUTOMATION`. */
export type ClinicAutomation = {
  noShowRebook: boolean;
  refillReminders: boolean;
  chronicRecalls: boolean;
  dailySummary: boolean;
};

export const DEFAULT_AUTOMATION: ClinicAutomation = {
  noShowRebook: true,
  refillReminders: true,
  chronicRecalls: true,
  dailySummary: true,
};

export function monthlyPlanPrice(plan: ClinicPlan, currency: ClinicCurrency = "INR"): number {
  return PLAN_PRICES[plan][currency];
}

export function allowedDeskModes(plan: ClinicPlan, country: ClinicCountry = "IN"): PaymentMode[] {
  const limits = PLAN_LIMITS[plan];
  const modes: PaymentMode[] = ["cash"];
  if (country === "US") {
    if (limits.allowDeskUpi) modes.push("zelle");
    if (limits.allowDeskCard) modes.push("card");
    if (plan === "enterprise") modes.push("insurance");
  } else {
    if (limits.allowDeskUpi) modes.push("upi");
    if (limits.allowDeskCard) modes.push("card");
  }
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
