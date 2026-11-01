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
  end.setUTCMonth(end.getUTCMonth() + months);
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
export const CONSENT_TEXT =
  "City Clinic will store your name, phone, and age to manage today's queue and send visit messages on WhatsApp. Reply YES to agree.";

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
