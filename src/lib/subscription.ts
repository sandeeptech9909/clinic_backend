import type { ClinicRecord } from "../repositories/clinic.repository.ts";
import type { ClinicSubscriptionStatus } from "../domain.ts";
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

/**
 * Checks whether a clinic's free trial has expired.
 */
function isProPlan(clinic: ClinicRecord): boolean {
  return (clinic.plan || "starter") === "pro";
}

export function isTrialExpired(clinic: ClinicRecord): boolean {
  if (clinic.subscriptionStatus === "active") {
    return false;
  }
  if (clinic.subscriptionStatus === "past_due" || clinic.subscriptionStatus === "cancelled") {
    return true;
  }
  if (clinic.subscriptionStatus === "trialing") {
    if (!isProPlan(clinic)) return true;
    const expiresAt = trialEndMs(clinic);
    return expiresAt !== null && expiresAt < Date.now();
  }
  return false;
}

/**
 * Calculates remaining days in the Pro free trial from the real end date.
 * Missing trialEndsAt falls back to createdAt + trialDays — never a fake window.
 */
export function getTrialDaysRemaining(clinic: ClinicRecord, now = new Date()): number {
  const days = daysUntilTrialEnd(clinic, now);
  if (days === null) return 0;
  return Math.max(0, days);
}

/**
 * Returns effective subscription status ("past_due" if trial expired).
 */
export function getEffectiveSubscriptionStatus(clinic: ClinicRecord): ClinicSubscriptionStatus {
  if (isTrialExpired(clinic)) {
    return "past_due";
  }
  return clinic.subscriptionStatus || "trialing";
}

/**
 * Guard that blocks queue operations (new visits, calls, bookings) if trial has expired.
 */
export function assertActiveSubscription(clinic: ClinicRecord): void {
  if (clinic.subscriptionStatus === "trialing" && !isProPlan(clinic)) {
    throw new AppError(403, "A free trial is only available on the Pro plan.");
  }
  if (isTrialExpired(clinic)) {
    throw new AppError(
      403,
      "Your 2-month Pro trial has expired. Ask ClinicTurn to approve a plan before new queue bookings can continue.",
    );
  }
}
