import type { ClinicRecord } from "../repositories/clinic.repository.ts";
import { PLATFORM_APPROVAL_CONTACT, type ClinicSubscriptionStatus } from "../domain.ts";
import { getClinicToday } from "./dates.ts";
import { AppError } from "./errors.ts";

const MS_PER_DAY = 1000 * 60 * 60 * 24;

function trialEndMs(clinic: ClinicRecord): number | null {
  if (clinic.trialEndsAt) {
    const expiresAt = new Date(clinic.trialEndsAt).getTime();
    return Number.isNaN(expiresAt) ? null : expiresAt;
  }
  if (clinic.createdAt) {
    const startedAt = new Date(clinic.createdAt).getTime();
    if (Number.isNaN(startedAt)) return null;
    return startedAt + (clinic.trialDays || 60) * MS_PER_DAY;
  }
  return null;
}

function planPeriodEndMs(clinic: ClinicRecord): number | null {
  if (!clinic.planExpiresAt) return null;
  const end = new Date(clinic.planExpiresAt).getTime();
  return Number.isNaN(end) ? null : end;
}

/** Whole clinic-local calendar days from today until the end date. 0 means the end date is today. */
export function calendarDaysUntil(endIso: string, timeZone: string, now = new Date()): number | null {
  const endMs = new Date(endIso).getTime();
  if (Number.isNaN(endMs)) return null;
  const today = getClinicToday(timeZone, now);
  const endDay = getClinicToday(timeZone, new Date(endMs));
  const [y1, m1, d1] = today.split("-").map(Number);
  const [y2, m2, d2] = endDay.split("-").map(Number);
  const start = Date.UTC(y1 ?? 0, (m1 ?? 1) - 1, d1 ?? 1);
  const end = Date.UTC(y2 ?? 0, (m2 ?? 1) - 1, d2 ?? 1);
  return Math.round((end - start) / MS_PER_DAY);
}

/** Days left on a Pro trial, in the clinic's own calendar. Null when this clinic is not on a trial. */
export function daysUntilTrialEnd(clinic: ClinicRecord, now = new Date()): number | null {
  if ((clinic.plan || "starter") !== "pro" || clinic.subscriptionStatus !== "trialing") return null;
  const end = trialEndMs(clinic);
  if (end === null) return null;
  return calendarDaysUntil(new Date(end).toISOString(), clinic.timezone || "Asia/Kolkata", now);
}

function isProPlan(clinic: ClinicRecord): boolean {
  return (clinic.plan || "starter") === "pro";
}

/**
 * True when desk login / queue ops must stop until ClinicTurn admin approves a plan period.
 * Covers: cancelled, past_due, expired Pro trial, expired paid planExpiresAt.
 */
export function isTrialExpired(clinic: ClinicRecord, now = new Date()): boolean {
  if (clinic.subscriptionStatus === "past_due" || clinic.subscriptionStatus === "cancelled") {
    return true;
  }
  if (clinic.subscriptionStatus === "trialing") {
    if (!isProPlan(clinic)) return true;
    const expiresAt = trialEndMs(clinic);
    return expiresAt !== null && expiresAt < now.getTime();
  }
  if (clinic.subscriptionStatus === "active") {
    const paidEnd = planPeriodEndMs(clinic);
    return paidEnd !== null && paidEnd < now.getTime();
  }
  return false;
}

/** Days left on a Pro free trial from the real end date. */
export function getTrialDaysRemaining(clinic: ClinicRecord, now = new Date()): number {
  const days = daysUntilTrialEnd(clinic, now);
  if (days === null) return 0;
  return Math.max(0, days);
}

/** Calendar days left on an admin-approved paid period. Null when no planExpiresAt. */
export function daysUntilPlanEnd(clinic: ClinicRecord, now = new Date()): number | null {
  if (!clinic.planExpiresAt) return null;
  return calendarDaysUntil(clinic.planExpiresAt, clinic.timezone || "Asia/Kolkata", now);
}

export function getEffectiveSubscriptionStatus(clinic: ClinicRecord): ClinicSubscriptionStatus {
  if (isTrialExpired(clinic)) {
    return "past_due";
  }
  return clinic.subscriptionStatus || "trialing";
}

export function planAccessBlockedMessage(clinic: ClinicRecord): string {
  if (clinic.kind === "dental_lab") {
    return clinic.subscriptionStatus === "trialing"
      ? "Your 10-day Dental Lab trial has ended. Pay ₹15,000 for a year or ₹1,500 for a month to open the lab desk again."
      : "Your Dental Lab plan has ended. Pay ₹15,000 for a year or ₹1,500 for a month to open the lab desk again.";
  }
  if (clinic.subscriptionStatus === "trialing" || (clinic.plan === "pro" && clinic.trialEndsAt && !clinic.planExpiresAt)) {
    return "Your 2-month Pro trial has ended. Contact ClinicTurn admin to approve a paid plan (1 month or 1 year) before signing in.";
  }
  return "This clinic’s plan period has ended. Contact ClinicTurn admin to renew (1 month or 1 year) before signing in.";
}

/** Free / trial hold until ClinicTurn admin opens the desk. Login still works. */
export function requiresAdminApproval(clinic: ClinicRecord): boolean {
  return clinic.requiresAdminApproval === true;
}

export function adminApprovalBlockedMessage(): string {
  return `ClinicTurn admin approval is required before you can use this account. Call ${PLATFORM_APPROVAL_CONTACT.name} on ${PLATFORM_APPROVAL_CONTACT.phoneDisplay}.`;
}

/** Blocks queue / booking when trial or paid period has lapsed, or admin approval is still pending. */
export function assertActiveSubscription(clinic: ClinicRecord): void {
  if (clinic.orgFrozen) {
    throw new AppError(
      403,
      "This branch is frozen on the current plan. Switch to another branch or upgrade to Pro / Enterprise.",
    );
  }
  if (requiresAdminApproval(clinic)) {
    throw new AppError(403, adminApprovalBlockedMessage(), "admin_approval_required");
  }
  if (clinic.subscriptionStatus === "trialing" && !isProPlan(clinic)) {
    throw new AppError(403, "A free trial is only available on the Pro plan. Contact ClinicTurn admin for Starter or Enterprise.");
  }
  if (isTrialExpired(clinic)) {
    throw new AppError(403, planAccessBlockedMessage(clinic));
  }
}
