import type { ClinicRecord } from "../repositories/clinic.repository.ts";
import type { ClinicSubscriptionStatus } from "../domain.ts";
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
    return startedAt + (clinic.trialDays || 30) * MS_PER_DAY;
  }
  return null;
}

/**
 * Checks whether a clinic's 30-day free trial has expired.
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
 * Calculates remaining days in the 30-day free trial from the real end date.
 * Missing trialEndsAt falls back to createdAt + trialDays — never a fake 30.
 */
export function getTrialDaysRemaining(clinic: ClinicRecord): number {
  if (!isProPlan(clinic) || clinic.subscriptionStatus !== "trialing") return 0;
  const expiresAt = trialEndMs(clinic);
  if (expiresAt === null) return 0;
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / MS_PER_DAY));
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
      "Your 30-day Pro trial has expired. Please upgrade to a paid subscription to continue patient queue operations.",
    );
  }
}
