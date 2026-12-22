import { sealMerchantSecret } from "../lib/merchant-secret.ts";
import { collection, mongoOptions } from "../db/database.ts";
import { forgetCachedLogins } from "../lib/login-cache.ts";
import type {
  ClinicCountry,
  ClinicCurrency,
  ClinicDateFormat,
  ClinicPlan,
  ClinicStatus,
  ClinicSubscriptionStatus,
  ClinicAutomation,
  RoleAccess,
  ClinicAi,
} from "../domain.ts";
import { effectiveAutomation, planHasTrial, TRIAL_DAYS, type ClinicKind, type ClinicSeatOverrides, type SeatCounts } from "../domain.ts";

export type { ClinicPlan, ClinicStatus, ClinicCountry, ClinicCurrency, ClinicDateFormat, ClinicSubscriptionStatus };
export type WhatsAppChannelType = "shared" | "dedicated";

export type PlanRequest = {
  plan: ClinicPlan;
  requestedAt: string;
  requestedByName: string;
  requestedByEmail?: string;
};

export type ExpiryMail = {
  d2: string | null;
  d1: string | null;
};

/** Notices already sent for one paid period. A renewal has a new end date, so it starts clean. */
export type PlanExpiryMail = {
  periodEnd: string;
  sentDays: number[];
};

export type ClinicRecord = {
  /** A clinic with doctors, or a diagnostic lab with collection counters. */
  kind: ClinicKind;
  /** Seats and messages agreed with this customer instead of the plan's (Admin). Null: the plan's. */
  seatOverrides: ClinicSeatOverrides | null;
  /** Seats bought on top of the plan; charged with the plan every period. Kept on the main clinic, copied to branches. */
  extraSeats: SeatCounts;
  /** Seats given free (people already in use when the plans changed). Never charged. */
  bonusSeats: SeatCounts;
  /** Own WhatsApp number: Meta funds the owner said they added, and what the messages since have cost (estimate, ₹). */
  metaFunds: MetaFunds | null;
  id: string;
  /** Shared across same-owner branches. Defaults to clinic id for single-location orgs. */
  orgId: string;
  /** Billing / plan clinic for the org. Plan changes apply here then sync to siblings. */
  orgPrimary: boolean;
  /** Extra branch frozen after plan downgrade (over maxBranches). Owner may switch away. */
  orgFrozen: boolean;
  slug: string;
  name: string;
  address: string | null;
  /** Structured location (newer clinics). `address` stays the one-line form shown to patients. */
  addressLine?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  /** The practice's main specialty, from signup. */
  specialty?: string | null;
  phone: string | null;
  timezone: string;
  defaultLanguage: string;
  turnAlertAhead: number;
  /** ClinicTurn admin allowed the desk to type its own WhatsApp messages. Off until approved. */
  chatRepliesAllowed: boolean;
  retentionDays: number;
  plan: ClinicPlan;
  status: ClinicStatus;
  statusReason: string | null;
  subscriptionStatus: ClinicSubscriptionStatus;
  trialEndsAt: string | null;
  trialDays: number;
  /** End of admin-approved paid period (1 month / 1 year). Null on the free trial or legacy unlimited. */
  planExpiresAt: string | null;
  /** 1 or 12 when admin last approved a paid period. */
  billingPeriodMonths: number | null;
  /**
   * Free / trial dental labs can sign in but cannot open the desk until ClinicTurn admin clears this.
   * Paid creates start with false.
   */
  requiresAdminApproval: boolean;
  createdAt: string | null;
  googleMapsUrl: string | null;
  googleReviewUrl: string | null;
  /** Clinic UPI VPA used to mint desk walk-in / payment QR codes. */
  deskUpiVpa: string | null;
  /** Pro+: ask for a UPI advance on the public booking page before the visit is “confirmed” at desk. */
  webBookingHoldEnabled: boolean;
  /** Fixed advance in ₹. Null/0 = use the doctor's consultation fee when set. */
  webBookingHoldAmountInr: number | null;
  /** Clinic's own Razorpay Key ID — patient advances settle to this account. Optional. */
  razorpayKeyId: string | null;
  /** Clinic's own Razorpay Key Secret. Never returned to the client. */
  razorpayKeySecret: string | null;
  /** Webhook secret from the clinic's Razorpay dashboard (optional; callback confirm still works). */
  razorpayWebhookSecret: string | null;
  /** Walk-in payment tab default: free | pending (pay later) | paid. */
  defaultWalkInPaymentStatus: "free" | "pending" | "paid";
  /** GSTIN for tax invoices (15 chars). Null when the clinic does not issue GST invoices. */
  gstin: string | null;
  /** Legal / trade name on invoices when different from the display name. */
  legalName: string | null;
  /** Invoice number prefix, e.g. INV → INV-2026-11-20-12. */
  invoicePrefix: string | null;
  /** GST % on taxable amount (0 = no tax line / composition). */
  gstRatePercent: number;
  operatingHours: string | null;
  /** Default clinic open/close used as doctor weekly-hours template. */
  clinicOpenTime: string;
  clinicCloseTime: string;
  /** Google-style weekly hours (weekday 0=Sun … 6=Sat). */
  clinicWeeklyHours: Array<{
    weekday: number;
    closed: boolean;
    open24Hours: boolean;
    openTime?: string;
    closeTime?: string;
    shifts: Array<{ openTime: string; closeTime: string }>;
  }>;
  /** One-off holidays / custom or half days (ISO date YYYY-MM-DD). */
  clinicHolidays: Array<{
    date: string;
    closed: boolean;
    open24Hours: boolean;
    openTime?: string;
    closeTime?: string;
    label?: string;
    shifts: Array<{ openTime: string; closeTime: string }>;
  }>;
  /** True after the owner saves clinic hours at least once. */
  clinicHoursConfigured: boolean;
  facilities: string | null;
  /** Specialty tools the owner chose; null follows the clinic's specialties. */
  careTools: string[] | null;
  /** Pages each role opens by default here (Settings → Roles & access). */
  roleAccess: RoleAccess | null;
  /** The AI add-on (lib/ai/access.ts). */
  ai: ClinicAi;
  emergencyPhone: string | null;
  whatsappChannelType: WhatsAppChannelType;
  whatsappPhoneNumberId: string | null;
  whatsappBusinessAccountId: string | null;
  whatsappDisplayPhone: string | null;
  /** When Meta approved every template on the clinic's own number; until then the ClinicTurn number sends. */
  whatsappOwnLineLiveAt: string | null;
  logoUrl: string | null;
  bannerUrl: string | null;
  country: ClinicCountry;
  currency: ClinicCurrency;
  currencySymbol: string;
  dateFormat: ClinicDateFormat;
  phoneCountryCode: string;
  planRequest: PlanRequest | null;
  /** True only for a new self-serve clinic that has not picked a plan yet. */
  needsPlanChoice: boolean;
  expiryMail: ExpiryMail | null;
  planExpiryMail: PlanExpiryMail | null;
  automation: ClinicAutomation;
  lastPaymentAt: string | null;
  lastPaymentPlan: ClinicPlan | null;
  lastPaymentAmount: number | null;
  lastPaymentCurrency: ClinicCurrency | null;
  lastPaymentRef: string | null;
  deletedAt: string | null;
};

type ClinicDoc = {
  kind?: ClinicKind;
  seatOverrides?: ClinicSeatOverrides | null;
  extraSeats?: Partial<SeatCounts> | null;
  bonusSeats?: Partial<SeatCounts> | null;
  metaFunds?: MetaFunds | null;
  _id: string;
  orgId?: string;
  orgPrimary?: boolean;
  orgFrozen?: boolean;
  slug: string;
  name: string;
  address: string | null;
  /** Structured location (newer clinics). `address` stays the one-line form shown to patients. */
  addressLine?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  /** The practice's main specialty, from signup. */
  specialty?: string | null;
  phone: string | null;
  timezone: string;
  defaultLanguage: string;
  turnAlertAhead: number;
  /** ClinicTurn admin allowed the desk to type its own WhatsApp messages. Off until approved. */
  chatRepliesAllowed?: boolean;
  retentionDays: number;
  plan?: ClinicPlan;
  status?: ClinicStatus;
  statusReason?: string | null;
  subscriptionStatus?: ClinicSubscriptionStatus;
  trialEndsAt?: string | null;
  trialDays?: number;
  planExpiresAt?: string | null;
  billingPeriodMonths?: number | null;
  requiresAdminApproval?: boolean;
  createdAt?: string;
  googleMapsUrl?: string | null;
  googleReviewUrl?: string | null;
  deskUpiVpa?: string | null;
  webBookingHoldEnabled?: boolean;
  webBookingHoldAmountInr?: number | null;
  razorpayKeyId?: string | null;
  razorpayKeySecret?: string | null;
  razorpayWebhookSecret?: string | null;
  defaultWalkInPaymentStatus?: "free" | "pending" | "paid";
  gstin?: string | null;
  legalName?: string | null;
  invoicePrefix?: string | null;
  gstRatePercent?: number;
  operatingHours?: string | null;
  clinicOpenTime?: string;
  clinicCloseTime?: string;
  clinicWeeklyHours?: Array<{
    weekday: number;
    closed: boolean;
    open24Hours?: boolean;
    openTime?: string;
    closeTime?: string;
    shifts?: Array<{ openTime: string; closeTime: string }>;
  }>;
  clinicHolidays?: Array<{
    date: string;
    closed: boolean;
    open24Hours?: boolean;
    openTime?: string;
    closeTime?: string;
    label?: string;
    shifts?: Array<{ openTime: string; closeTime: string }>;
  }>;
  clinicHoursConfigured?: boolean;
  facilities?: string | null;
  careTools?: string[] | null;
  roleAccess?: RoleAccess | null;
  ai?: Partial<ClinicAi> | null;
  emergencyPhone?: string | null;
  whatsappChannelType?: WhatsAppChannelType;
  whatsappPhoneNumberId?: string | null;
  whatsappBusinessAccountId?: string | null;
  whatsappDisplayPhone?: string | null;
  whatsappOwnLineLiveAt?: string | null;
  logoUrl?: string | null;
  bannerUrl?: string | null;
  country?: ClinicCountry;
  currency?: ClinicCurrency;
  currencySymbol?: string;
  dateFormat?: ClinicDateFormat;
  phoneCountryCode?: string;
  planRequest?: PlanRequest | null;
  planChosenAt?: string | null;
  expiryMail?: ExpiryMail | null;
  planExpiryMail?: PlanExpiryMail | null;
  automation?: Partial<ClinicAutomation>;
  summarySentOn?: string | null;
  lastPaymentAt?: string | null;
  lastPaymentPlan?: ClinicPlan | null;
  lastPaymentAmount?: number | null;
  lastPaymentCurrency?: ClinicCurrency | null;
  lastPaymentRef?: string | null;
  deletedAt?: string | null;
};

function mapClinic(row: ClinicDoc): ClinicRecord {
  // India only. Older rows written while US was offered read back as Indian clinics.
  const country: ClinicCountry = "IN";
  const currency: ClinicCurrency = "INR";
  const currencySymbol = "₹";
  const dateFormat: ClinicDateFormat = "DD/MM/YYYY";
  const phoneCountryCode = "+91";
  const defaultTimezone = "Asia/Kolkata";

  return {
    id: row._id,
    orgId: row.orgId?.trim() || row._id,
    orgPrimary: typeof row.orgPrimary === "boolean" ? row.orgPrimary : !row.orgId || row.orgId === row._id,
    orgFrozen: row.orgFrozen === true,
    slug: row.slug,
    kind: row.kind === "lab" || row.kind === "dental_lab" ? row.kind : "clinic",
    name: row.name,
    address: row.address,
    addressLine: row.addressLine ?? null,
    city: row.city ?? null,
    state: row.state ?? null,
    pincode: row.pincode ?? null,
    specialty: row.specialty ?? null,
    phone: row.phone,
    timezone: row.timezone || defaultTimezone,
    defaultLanguage: row.defaultLanguage,
    turnAlertAhead: row.turnAlertAhead,
    chatRepliesAllowed: row.chatRepliesAllowed === true,
    retentionDays: row.retentionDays,
    plan: row.plan || "starter",
    status: row.status || "active",
    statusReason: row.statusReason ?? null,
    subscriptionStatus: (row.subscriptionStatus ||
      ((row.plan || "starter") === "pro" ? "trialing" : "active")) as ClinicSubscriptionStatus,
    trialEndsAt: row.trialEndsAt ?? null,
    trialDays: row.trialDays ?? ((row.plan || "starter") === "pro" ? 60 : 0),
    planExpiresAt: row.planExpiresAt ?? null,
    billingPeriodMonths: row.billingPeriodMonths ?? null,
    requiresAdminApproval: row.requiresAdminApproval === true,
    createdAt: row.createdAt ?? null,
    googleMapsUrl: row.googleMapsUrl ?? null,
    googleReviewUrl: row.googleReviewUrl ?? null,
    seatOverrides: row.seatOverrides && Object.keys(row.seatOverrides).length > 0 ? row.seatOverrides : null,
    extraSeats: seatCounts(row.extraSeats),
    bonusSeats: seatCounts(row.bonusSeats),
    metaFunds: row.metaFunds ?? null,
    deskUpiVpa: row.deskUpiVpa ?? null,
    webBookingHoldEnabled: row.webBookingHoldEnabled === true,
    webBookingHoldAmountInr:
      typeof row.webBookingHoldAmountInr === "number" && row.webBookingHoldAmountInr > 0
        ? Math.round(row.webBookingHoldAmountInr)
        : null,
    razorpayKeyId: row.razorpayKeyId?.trim() || null,
    razorpayKeySecret: row.razorpayKeySecret?.trim() || null,
    razorpayWebhookSecret: row.razorpayWebhookSecret?.trim() || null,
    defaultWalkInPaymentStatus:
      row.defaultWalkInPaymentStatus === "pending" ||
      row.defaultWalkInPaymentStatus === "free" ||
      row.defaultWalkInPaymentStatus === "paid"
        ? row.defaultWalkInPaymentStatus
        : "paid",
    gstin: row.gstin?.trim().toUpperCase() || null,
    legalName: row.legalName?.trim() || null,
    invoicePrefix: row.invoicePrefix?.trim() || null,
    gstRatePercent:
      typeof row.gstRatePercent === "number" && row.gstRatePercent >= 0 && row.gstRatePercent <= 28
        ? Math.round(row.gstRatePercent * 100) / 100
        : 0,
    operatingHours: row.operatingHours ?? null,
    clinicOpenTime: /^\d{2}:\d{2}$/.test(row.clinicOpenTime ?? "") ? row.clinicOpenTime! : "09:00",
    clinicCloseTime: /^\d{2}:\d{2}$/.test(row.clinicCloseTime ?? "") ? row.clinicCloseTime! : "21:00",
    clinicWeeklyHours: Array.isArray(row.clinicWeeklyHours)
      ? row.clinicWeeklyHours
          .filter((item) => item && typeof item.weekday === "number")
          .map((item) => {
            const shifts = Array.isArray(item.shifts)
              ? item.shifts
                  .filter((shift) => shift && typeof shift.openTime === "string" && typeof shift.closeTime === "string")
                  .map((shift) => ({
                    openTime: /^\d{2}:\d{2}$/.test(shift.openTime) ? shift.openTime : "09:00",
                    closeTime: /^\d{2}:\d{2}$/.test(shift.closeTime) ? shift.closeTime : "21:00",
                  }))
              : [];
            const openTime = /^\d{2}:\d{2}$/.test(item.openTime ?? "") ? item.openTime! : shifts[0]?.openTime ?? "09:00";
            const closeTime = /^\d{2}:\d{2}$/.test(item.closeTime ?? "")
              ? item.closeTime!
              : shifts[shifts.length - 1]?.closeTime ?? "21:00";
            return {
              weekday: item.weekday,
              closed: Boolean(item.closed),
              open24Hours: Boolean(item.open24Hours),
              openTime,
              closeTime,
              shifts:
                shifts.length > 0
                  ? shifts
                  : item.open24Hours
                    ? [{ openTime: "00:00", closeTime: "23:59" }]
                    : [{ openTime, closeTime }],
            };
          })
      : [],
    clinicHolidays: Array.isArray(row.clinicHolidays)
      ? row.clinicHolidays
          .filter((item) => item && typeof item.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.date))
          .map((item) => {
            const shifts = Array.isArray(item.shifts)
              ? item.shifts
                  .filter((shift) => shift && typeof shift.openTime === "string" && typeof shift.closeTime === "string")
                  .map((shift) => ({
                    openTime: /^\d{2}:\d{2}$/.test(shift.openTime) ? shift.openTime : "09:00",
                    closeTime: /^\d{2}:\d{2}$/.test(shift.closeTime) ? shift.closeTime : "13:00",
                  }))
              : [];
            const openTime = /^\d{2}:\d{2}$/.test(item.openTime ?? "") ? item.openTime! : shifts[0]?.openTime ?? "09:00";
            const closeTime = /^\d{2}:\d{2}$/.test(item.closeTime ?? "")
              ? item.closeTime!
              : shifts[shifts.length - 1]?.closeTime ?? "13:00";
            return {
              date: item.date,
              closed: Boolean(item.closed),
              open24Hours: Boolean(item.open24Hours),
              openTime,
              closeTime,
              label: typeof item.label === "string" ? item.label.slice(0, 80) : undefined,
              shifts:
                shifts.length > 0
                  ? shifts
                  : item.open24Hours
                    ? [{ openTime: "00:00", closeTime: "23:59" }]
                    : [{ openTime, closeTime }],
            };
          })
      : [],
    clinicHoursConfigured: Boolean(row.clinicHoursConfigured),
    facilities: row.facilities ?? null,
    careTools: Array.isArray(row.careTools) ? row.careTools : null,
    roleAccess: row.roleAccess && typeof row.roleAccess === "object" ? row.roleAccess : null,
    ai: {
      enabled: row.ai?.enabled === true,
      activeUntil: typeof row.ai?.activeUntil === "string" ? row.ai.activeUntil : null,
      credits: typeof row.ai?.credits === "number" && row.ai.credits > 0 ? Math.floor(row.ai.credits) : 0,
    },
    emergencyPhone: row.emergencyPhone ?? null,
    whatsappChannelType: row.whatsappChannelType || "shared",
    whatsappPhoneNumberId: row.whatsappPhoneNumberId ?? null,
    whatsappBusinessAccountId: row.whatsappBusinessAccountId ?? null,
    whatsappDisplayPhone: row.whatsappDisplayPhone ?? null,
    whatsappOwnLineLiveAt: row.whatsappOwnLineLiveAt ?? null,
    logoUrl: row.logoUrl ?? null,
    bannerUrl: row.bannerUrl ?? null,
    country,
    currency,
    currencySymbol,
    dateFormat,
    phoneCountryCode,
    planRequest: row.planRequest ?? null,
    needsPlanChoice: Object.prototype.hasOwnProperty.call(row, "planChosenAt") && !row.planChosenAt,
    expiryMail: row.expiryMail ?? null,
    planExpiryMail: row.planExpiryMail ?? null,
    // Starter sends a fixed set; Pro and Enterprise send what the owner chose.
    automation: effectiveAutomation(row.plan, row.automation),
    lastPaymentAt: row.lastPaymentAt ?? null,
    lastPaymentPlan: row.lastPaymentPlan ?? null,
    lastPaymentAmount: row.lastPaymentAmount ?? null,
    lastPaymentCurrency: row.lastPaymentCurrency ?? null,
    lastPaymentRef: row.lastPaymentRef ?? null,
    deletedAt: row.deletedAt ?? null,
  };
}

export async function findClinicById(id: string): Promise<ClinicRecord | undefined> {
  const row = await collection<ClinicDoc>("clinics").findOne({ _id: id }, mongoOptions());
  return row ? mapClinic(row) : undefined;
}

/** Live clinics that share an org (same owner branches). */
export async function listClinicsByOrgId(orgId: string): Promise<ClinicRecord[]> {
  const rows = await collection<ClinicDoc>("clinics")
    .find({ deletedAt: null, $or: [{ orgId }, { _id: orgId }] } as never, mongoOptions())
    .sort({ createdAt: 1 })
    .toArray();
  const mapped = rows.map(mapClinic).filter((row) => row.orgId === orgId);
  const seen = new Set<string>();
  return mapped.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

export async function findClinicBySlug(slug: string): Promise<ClinicRecord | undefined> {
  const row = await collection<ClinicDoc>("clinics").findOne({ slug }, mongoOptions());
  return row ? mapClinic(row) : undefined;
}

export async function findClinicByWhatsappPhoneNumberId(phoneNumberId: string): Promise<ClinicRecord | undefined> {
  const row = await collection<ClinicDoc>("clinics").findOne({ whatsappPhoneNumberId: phoneNumberId }, mongoOptions());
  return row ? mapClinic(row) : undefined;
}

export async function findClinicByPhone(phone: string): Promise<ClinicRecord | undefined> {
  const clean = phone.replace(/\D/g, "");
  const row = await collection<ClinicDoc>("clinics").findOne(
    {
      deletedAt: null,
      $or: [
        { phone },
        { phone: `+${clean}` },
        { whatsappDisplayPhone: phone },
        { whatsappDisplayPhone: `+${clean}` },
      ],
    },
    mongoOptions(),
  );
  return row ? mapClinic(row) : undefined;
}

/** True when another live clinic already owns this mobile / WhatsApp display number. */
export async function isClinicPhoneTaken(phone: string, excludeClinicId?: string): Promise<boolean> {
  const clean = phone.replace(/\D/g, "");
  if (!clean) return false;
  const row = await collection<ClinicDoc>("clinics").findOne(
    {
      deletedAt: null,
      ...(excludeClinicId ? { _id: { $ne: excludeClinicId } } : {}),
      $or: [
        { phone },
        { phone: `+${clean}` },
        { whatsappDisplayPhone: phone },
        { whatsappDisplayPhone: `+${clean}` },
      ],
    },
    mongoOptions(),
  );
  return Boolean(row);
}

export async function listClinics(): Promise<ClinicRecord[]> {
  const rows = await collection<ClinicDoc>("clinics").find({}, mongoOptions()).sort({ name: 1 }).toArray();
  return rows.map(mapClinic);
}

export async function insertClinic(input: {
  kind?: ClinicKind;
  id: string;
  /** Defaults to clinic id (single-location org). */
  orgId?: string;
  orgPrimary?: boolean;
  orgFrozen?: boolean;
  slug: string;
  name: string;
  address: string | null;
  /** Structured location (newer clinics). `address` stays the one-line form shown to patients. */
  addressLine?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  /** The practice's main specialty, from signup. */
  specialty?: string | null;
  phone: string | null;
  timezone?: string;
  plan?: ClinicPlan;
  status?: ClinicStatus;
  statusReason?: string | null;
  googleMapsUrl?: string | null;
  googleReviewUrl?: string | null;
  operatingHours?: string | null;
  clinicOpenTime?: string;
  clinicCloseTime?: string;
  facilities?: string | null;
  careTools?: string[] | null;
  roleAccess?: RoleAccess | null;
  emergencyPhone?: string | null;
  whatsappChannelType?: WhatsAppChannelType;
  whatsappPhoneNumberId?: string | null;
  whatsappBusinessAccountId?: string | null;
  whatsappDisplayPhone?: string | null;
  whatsappOwnLineLiveAt?: string | null;
  logoUrl?: string | null;
  bannerUrl?: string | null;
  country?: ClinicCountry;
  currency?: ClinicCurrency;
  currencySymbol?: string;
  dateFormat?: ClinicDateFormat;
  phoneCountryCode?: string;
  subscriptionStatus?: ClinicSubscriptionStatus;
  trialEndsAt?: string | null;
  trialDays?: number;
  planExpiresAt?: string | null;
  billingPeriodMonths?: number | null;
  requiresAdminApproval?: boolean;
  planChosenAt?: string | null;
}) {
  const now = new Date().toISOString();
  const country: ClinicCountry = "IN";
  const currency: ClinicCurrency = "INR";
  const currencySymbol = "₹";
  const dateFormat: ClinicDateFormat = "DD/MM/YYYY";
  const phoneCountryCode = "+91";
  const timezone = input.timezone || "Asia/Kolkata";
  const plan = input.plan || "starter";
  let subscriptionStatus = input.subscriptionStatus || (plan === "pro" ? "trialing" : "active");
  if (subscriptionStatus === "trialing" && !planHasTrial(plan)) subscriptionStatus = "active";
  const onTrial = subscriptionStatus === "trialing";
  const trialDays = onTrial ? (input.trialDays ?? TRIAL_DAYS) : 0;
  const defaultTrialEndsAt = new Date(Date.now() + Math.max(trialDays, 1) * 24 * 60 * 60 * 1000).toISOString();
  const trialEndsAt = onTrial ? (input.trialEndsAt !== undefined ? input.trialEndsAt : defaultTrialEndsAt) : null;
  const planExpiresAt = onTrial ? null : (input.planExpiresAt ?? null);
  const billingPeriodMonths = onTrial ? null : (input.billingPeriodMonths ?? null);
  const requiresAdminApproval = input.requiresAdminApproval === true;

  await collection<ClinicDoc & { createdAt: string }>("clinics").insertOne(
    {
      _id: input.id,
      orgId: input.orgId ?? input.id,
      orgPrimary: input.orgPrimary ?? true,
      orgFrozen: input.orgFrozen === true,
      slug: input.slug,
      kind: input.kind === "lab" || input.kind === "dental_lab" ? input.kind : "clinic",
      name: input.name,
      address: input.address,
      addressLine: input.addressLine ?? null,
      city: input.city ?? null,
      state: input.state ?? null,
      pincode: input.pincode ?? null,
      specialty: input.specialty ?? null,
      phone: input.phone,
      timezone,
      defaultLanguage: "en",
      turnAlertAhead: 2,
      retentionDays: 1096,
      plan,
      status: input.status || "active",
      statusReason: input.statusReason ?? null,
      subscriptionStatus,
      trialEndsAt,
      trialDays,
      planExpiresAt,
      billingPeriodMonths,
      requiresAdminApproval,
      googleMapsUrl: input.googleMapsUrl ?? null,
      googleReviewUrl: input.googleReviewUrl ?? null,
      operatingHours: input.operatingHours ?? null,
      clinicOpenTime: input.clinicOpenTime ?? "09:00",
      clinicCloseTime: input.clinicCloseTime ?? "21:00",
      facilities: input.facilities ?? null,
      emergencyPhone: input.emergencyPhone ?? null,
      whatsappChannelType: input.whatsappChannelType || "shared",
      whatsappPhoneNumberId: input.whatsappPhoneNumberId ?? null,
      whatsappBusinessAccountId: input.whatsappBusinessAccountId ?? null,
      whatsappDisplayPhone: input.whatsappDisplayPhone ?? null,
      logoUrl: input.logoUrl ?? null,
      bannerUrl: input.bannerUrl ?? null,
      country,
      currency,
      currencySymbol,
      dateFormat,
      phoneCountryCode,
      createdAt: now,
      ...(input.planChosenAt !== undefined ? { planChosenAt: input.planChosenAt } : {}),
    },
    mongoOptions(),
  );
}

export async function listClinicIds(): Promise<string[]> {
  const rows = await collection<ClinicDoc>("clinics").find({}, mongoOptions()).toArray();
  return rows.map((row) => row._id);
}

const ACCESS_FIELDS = ["status", "deletedAt", "plan", "subscriptionStatus", "trialEndsAt", "planExpiresAt", "requiresAdminApproval", "orgFrozen", "orgId", "kind", "extraSeats", "bonusSeats", "planChosenAt"];

export async function updateClinic(
  id: string,
  input: {
    orgId?: string;
    orgPrimary?: boolean;
    orgFrozen?: boolean;
    name?: string;
    address?: string | null;
  /** Structured location (newer clinics). `address` stays the one-line form shown to patients. */
  addressLine?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  /** The practice's main specialty, from signup. */
  specialty?: string | null;
    phone?: string | null;
    timezone?: string;
    turnAlertAhead?: number;
    chatRepliesAllowed?: boolean;
    plan?: ClinicPlan;
    status?: ClinicStatus;
    statusReason?: string | null;
    subscriptionStatus?: ClinicSubscriptionStatus;
    trialEndsAt?: string | null;
    trialDays?: number;
    planExpiresAt?: string | null;
    billingPeriodMonths?: number | null;
    requiresAdminApproval?: boolean;
    googleMapsUrl?: string | null;
    googleReviewUrl?: string | null;
    deskUpiVpa?: string | null;
    webBookingHoldEnabled?: boolean;
    webBookingHoldAmountInr?: number | null;
    razorpayKeyId?: string | null;
    razorpayKeySecret?: string | null;
    razorpayWebhookSecret?: string | null;
    defaultWalkInPaymentStatus?: "free" | "pending" | "paid";
    gstin?: string | null;
    legalName?: string | null;
    invoicePrefix?: string | null;
    gstRatePercent?: number;
    operatingHours?: string | null;
    clinicOpenTime?: string;
    clinicCloseTime?: string;
    clinicWeeklyHours?: Array<{
      weekday: number;
      closed: boolean;
      open24Hours?: boolean;
      openTime?: string;
      closeTime?: string;
      shifts?: Array<{ openTime: string; closeTime: string }>;
    }>;
    clinicHolidays?: Array<{
      date: string;
      closed: boolean;
      open24Hours?: boolean;
      openTime?: string;
      closeTime?: string;
      label?: string;
      shifts?: Array<{ openTime: string; closeTime: string }>;
    }>;
    clinicHoursConfigured?: boolean;
    facilities?: string | null;
  careTools?: string[] | null;
  roleAccess?: RoleAccess | null;
  ai?: ClinicAi;
    emergencyPhone?: string | null;
    whatsappChannelType?: WhatsAppChannelType;
    whatsappPhoneNumberId?: string | null;
    whatsappBusinessAccountId?: string | null;
    whatsappDisplayPhone?: string | null;
    whatsappOwnLineLiveAt?: string | null;
    logoUrl?: string | null;
    bannerUrl?: string | null;
    country?: ClinicCountry;
    currency?: ClinicCurrency;
    currencySymbol?: string;
    dateFormat?: ClinicDateFormat;
    phoneCountryCode?: string;
    planRequest?: PlanRequest | null;
    planChosenAt?: string | null;
    expiryMail?: ExpiryMail | null;
    planExpiryMail?: PlanExpiryMail | null;
    automation?: ClinicAutomation;
    lastPaymentAt?: string | null;
    lastPaymentPlan?: ClinicPlan | null;
    lastPaymentAmount?: number | null;
    lastPaymentCurrency?: ClinicCurrency | null;
    lastPaymentRef?: string | null;
    deletedAt?: string | null;
  },
) {
  // Status, plan, trial, seats and branch changes decide who may sign in: no reused login check.
  if (ACCESS_FIELDS.some((key) => key in input)) forgetCachedLogins();
  const updateFields: Record<string, unknown> = {};
  if (input.orgId !== undefined) updateFields.orgId = input.orgId;
  if (input.orgPrimary !== undefined) updateFields.orgPrimary = input.orgPrimary;
  if (input.orgFrozen !== undefined) updateFields.orgFrozen = input.orgFrozen;
  if (input.name !== undefined) updateFields.name = input.name;
  if (input.address !== undefined) updateFields.address = input.address;
  for (const key of ["addressLine", "city", "state", "pincode", "specialty"] as const) {
    if (input[key] !== undefined) updateFields[key] = input[key];
  }
  if (input.phone !== undefined) updateFields.phone = input.phone;
  if (input.timezone !== undefined) updateFields.timezone = input.timezone;
  if (input.turnAlertAhead !== undefined) updateFields.turnAlertAhead = input.turnAlertAhead;
  if (input.chatRepliesAllowed !== undefined) updateFields.chatRepliesAllowed = input.chatRepliesAllowed;
  if (input.plan !== undefined) updateFields.plan = input.plan;
  if (input.status !== undefined) updateFields.status = input.status;
  if (input.statusReason !== undefined) updateFields.statusReason = input.statusReason;
  if (input.subscriptionStatus !== undefined) updateFields.subscriptionStatus = input.subscriptionStatus;
  if (input.trialEndsAt !== undefined) updateFields.trialEndsAt = input.trialEndsAt;
  if (input.trialDays !== undefined) updateFields.trialDays = input.trialDays;
  if (input.planExpiresAt !== undefined) updateFields.planExpiresAt = input.planExpiresAt;
  if (input.billingPeriodMonths !== undefined) updateFields.billingPeriodMonths = input.billingPeriodMonths;
  if (input.requiresAdminApproval !== undefined) updateFields.requiresAdminApproval = input.requiresAdminApproval;
  if (input.googleMapsUrl !== undefined) updateFields.googleMapsUrl = input.googleMapsUrl;
  if (input.googleReviewUrl !== undefined) updateFields.googleReviewUrl = input.googleReviewUrl;
  if (input.deskUpiVpa !== undefined) updateFields.deskUpiVpa = input.deskUpiVpa;
  if (input.webBookingHoldEnabled !== undefined) updateFields.webBookingHoldEnabled = input.webBookingHoldEnabled;
  if (input.webBookingHoldAmountInr !== undefined) updateFields.webBookingHoldAmountInr = input.webBookingHoldAmountInr;
  if (input.razorpayKeyId !== undefined) updateFields.razorpayKeyId = input.razorpayKeyId;
  if (input.razorpayKeySecret !== undefined) updateFields.razorpayKeySecret = sealMerchantSecret(id, "razorpayKeySecret", input.razorpayKeySecret);
  if (input.razorpayWebhookSecret !== undefined) updateFields.razorpayWebhookSecret = sealMerchantSecret(id, "razorpayWebhookSecret", input.razorpayWebhookSecret);
  if (input.defaultWalkInPaymentStatus !== undefined) {
    updateFields.defaultWalkInPaymentStatus = input.defaultWalkInPaymentStatus;
  }
  if (input.gstin !== undefined) updateFields.gstin = input.gstin;
  if (input.legalName !== undefined) updateFields.legalName = input.legalName;
  if (input.invoicePrefix !== undefined) updateFields.invoicePrefix = input.invoicePrefix;
  if (input.gstRatePercent !== undefined) updateFields.gstRatePercent = input.gstRatePercent;
  if (input.operatingHours !== undefined) updateFields.operatingHours = input.operatingHours;
  if (input.clinicOpenTime !== undefined) updateFields.clinicOpenTime = input.clinicOpenTime;
  if (input.clinicCloseTime !== undefined) updateFields.clinicCloseTime = input.clinicCloseTime;
  if (input.clinicWeeklyHours !== undefined) updateFields.clinicWeeklyHours = input.clinicWeeklyHours;
  if (input.clinicHolidays !== undefined) updateFields.clinicHolidays = input.clinicHolidays;
  if (input.clinicHoursConfigured !== undefined) updateFields.clinicHoursConfigured = input.clinicHoursConfigured;
  if (input.facilities !== undefined) updateFields.facilities = input.facilities;
  if (input.careTools !== undefined) updateFields.careTools = input.careTools;
  if (input.roleAccess !== undefined) updateFields.roleAccess = input.roleAccess;
  if (input.ai !== undefined) updateFields.ai = input.ai;
  if (input.emergencyPhone !== undefined) updateFields.emergencyPhone = input.emergencyPhone;
  if (input.whatsappChannelType !== undefined) updateFields.whatsappChannelType = input.whatsappChannelType;
  if (input.whatsappPhoneNumberId !== undefined) updateFields.whatsappPhoneNumberId = input.whatsappPhoneNumberId;
  if (input.whatsappBusinessAccountId !== undefined) updateFields.whatsappBusinessAccountId = input.whatsappBusinessAccountId;
  if (input.whatsappDisplayPhone !== undefined) updateFields.whatsappDisplayPhone = input.whatsappDisplayPhone;
  if (input.whatsappOwnLineLiveAt !== undefined) updateFields.whatsappOwnLineLiveAt = input.whatsappOwnLineLiveAt;
  // A different own number or business account (or back to the shared line) starts over: the
  // ClinicTurn number sends again until Meta approves the templates on the new account.
  if (
    input.whatsappOwnLineLiveAt === undefined &&
    (input.whatsappPhoneNumberId !== undefined || input.whatsappBusinessAccountId !== undefined || input.whatsappChannelType === "shared")
  ) {
    const current = await collection<ClinicDoc>("clinics").findOne(
      { _id: id },
      { projection: { whatsappPhoneNumberId: 1, whatsappBusinessAccountId: 1, whatsappOwnLineLiveAt: 1 }, ...mongoOptions() },
    );
    const changed =
      input.whatsappChannelType === "shared" ||
      (input.whatsappPhoneNumberId !== undefined && (input.whatsappPhoneNumberId ?? null) !== (current?.whatsappPhoneNumberId ?? null)) ||
      (input.whatsappBusinessAccountId !== undefined && (input.whatsappBusinessAccountId ?? null) !== (current?.whatsappBusinessAccountId ?? null));
    if (changed && current?.whatsappOwnLineLiveAt) updateFields.whatsappOwnLineLiveAt = null;
  }
  if (input.logoUrl !== undefined) updateFields.logoUrl = input.logoUrl;
  if (input.bannerUrl !== undefined) updateFields.bannerUrl = input.bannerUrl;
  if (input.country !== undefined) updateFields.country = input.country;
  if (input.currency !== undefined) updateFields.currency = input.currency;
  if (input.currencySymbol !== undefined) updateFields.currencySymbol = input.currencySymbol;
  if (input.dateFormat !== undefined) updateFields.dateFormat = input.dateFormat;
  if (input.phoneCountryCode !== undefined) updateFields.phoneCountryCode = input.phoneCountryCode;
  if (input.plan !== undefined && input.planRequest === undefined) updateFields.planRequest = null;
  if (input.planRequest !== undefined) updateFields.planRequest = input.planRequest;
  if (input.planChosenAt !== undefined) updateFields.planChosenAt = input.planChosenAt;
  if (input.expiryMail !== undefined) updateFields.expiryMail = input.expiryMail;
  if (input.planExpiryMail !== undefined) updateFields.planExpiryMail = input.planExpiryMail;
  if (input.automation !== undefined) updateFields.automation = input.automation;
  if (input.lastPaymentAt !== undefined) updateFields.lastPaymentAt = input.lastPaymentAt;
  if (input.lastPaymentPlan !== undefined) updateFields.lastPaymentPlan = input.lastPaymentPlan;
  if (input.lastPaymentAmount !== undefined) updateFields.lastPaymentAmount = input.lastPaymentAmount;
  if (input.lastPaymentCurrency !== undefined) updateFields.lastPaymentCurrency = input.lastPaymentCurrency;
  if (input.lastPaymentRef !== undefined) updateFields.lastPaymentRef = input.lastPaymentRef;
  if (input.deletedAt !== undefined) updateFields.deletedAt = input.deletedAt;

  await collection<ClinicDoc>("clinics").updateOne(
    { _id: id },
    { $set: updateFields },
    mongoOptions(),
  );
}

/** Claims today's owner summary. Only one API instance gets true, so one mail goes out. */
export async function claimDailySummary(clinicId: string, localDate: string) {
  const result = await collection<ClinicDoc>("clinics").updateOne(
    { _id: clinicId, summarySentOn: { $ne: localDate } },
    { $set: { summarySentOn: localDate } },
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}

/**
 * Marks the signup plan step done once. Double-clicks / parallel choosePlan calls
 * must not send two ops "new clinic" mails.
 */
export async function claimPlanChoice(clinicId: string, chosenAt = new Date().toISOString()) {
  const result = await collection<ClinicDoc>("clinics").updateOne(
    {
      _id: clinicId,
      $or: [{ planChosenAt: null }, { planChosenAt: { $exists: false } }],
    },
    { $set: { planChosenAt: chosenAt } },
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}

export type MetaFunds = {
  /** Rupees the owner added in Meta, as they told us. */
  addedInr: number;
  /** Estimated rupees spent on messages since then. */
  spentInr: number;
  addedAt: string;
  /** Which warnings were already sent for this top-up. */
  warnedFirst: boolean;
  warnedLast: boolean;
  /** Meta refused to send for a payment problem (error 131042), when it happened. */
  blockedAt: string | null;
};

const SEAT_KEYS = ["doctors", "reception", "collectors", "branches"] as const;

export function seatCounts(row: Partial<SeatCounts> | null | undefined): SeatCounts {
  return Object.fromEntries(SEAT_KEYS.map((key) => [key, Math.max(0, Math.floor(row?.[key] ?? 0))])) as SeatCounts;
}

/** Seats bought and seats given free, on one clinic (the main clinic of an owner; copied to branches). */
export async function setClinicSeats(id: string, input: { extraSeats?: Partial<SeatCounts>; bonusSeats?: Partial<SeatCounts> }) {
  const $set: Record<string, SeatCounts> = {};
  if (input.extraSeats) $set.extraSeats = seatCounts(input.extraSeats);
  if (input.bonusSeats) $set.bonusSeats = seatCounts(input.bonusSeats);
  if (Object.keys($set).length === 0) return;
  await collection<ClinicDoc>("clinics").updateOne({ _id: id }, { $set }, mongoOptions());
}

export async function setMetaFunds(id: string, funds: MetaFunds | null) {
  await collection<ClinicDoc>("clinics").updateOne({ _id: id }, { $set: { metaFunds: funds } }, mongoOptions());
}

/** Adds an estimated message cost; returns the funds after it, or null when none are tracked. */
export async function spendMetaFunds(id: string, inr: number): Promise<MetaFunds | null> {
  const row = await collection<ClinicDoc>("clinics").findOneAndUpdate(
    { _id: id, metaFunds: { $type: "object" } },
    { $inc: { "metaFunds.spentInr": inr } },
    { ...mongoOptions(), returnDocument: "after" },
  );
  return row?.metaFunds ?? null;
}

/** Marks a warning as sent, once: true only for the caller that set it. */
export async function claimMetaFundsWarning(id: string, which: "warnedFirst" | "warnedLast") {
  const result = await collection<ClinicDoc>("clinics").updateOne(
    { _id: id, [`metaFunds.${which}`]: false },
    { $set: { [`metaFunds.${which}`]: true } },
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}

/** Records a Meta payment refusal once per problem: true only the first time. */
export async function claimMetaFundsBlocked(id: string) {
  const at = new Date().toISOString();
  const result = await collection<ClinicDoc>("clinics").updateOne(
    { _id: id, $or: [{ "metaFunds.blockedAt": null }, { metaFunds: null }, { metaFunds: { $exists: false } }] },
    [{ $set: { metaFunds: { $mergeObjects: [{ addedInr: 0, spentInr: 0, addedAt: at, warnedFirst: true, warnedLast: true }, { $ifNull: ["$metaFunds", {}] }, { blockedAt: at }] } } }],
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}

/** Save (or clear, with null) the seats and messages agreed with this clinic. */
export async function setClinicSeatOverrides(id: string, overrides: ClinicSeatOverrides | null) {
  await collection<ClinicDoc>("clinics").updateOne(
    { _id: id },
    { $set: { seatOverrides: overrides && Object.keys(overrides).length > 0 ? overrides : null } },
    mongoOptions(),
  );
}
