/**
 * How far a new clinic or lab got after signing up. Shared by the admin clinic list and the
 * reminder emails, so both agree on who is still setting up.
 *
 * - unverified: the owner never entered the email code and chose a password.
 * - no_plan: verified, but left before choosing a plan (no trial or paid period yet).
 * - setup: a plan is running, but the address, hours or first doctor is still missing.
 * - ready: set up; it can take bookings.
 */
export type SignupStage = "unverified" | "no_plan" | "setup" | "ready";

/** What is still missing, in the owner's words. */
export type SetupGap = "verify" | "plan" | "address" | "hours" | "doctor";

export function signupStage(input: {
  /** A self-serve signup (not created by ClinicTurn admin) that has not chosen a plan. */
  needsPlanChoice: boolean;
  ownerPasswordSet: boolean;
  addressDone: boolean;
  hoursDone: boolean;
  /** Any doctor, even one switched off (a lab's collection counters count too). */
  doctorCount: number;
}): { stage: SignupStage; gaps: SetupGap[] } {
  if (input.needsPlanChoice && !input.ownerPasswordSet) return { stage: "unverified", gaps: ["verify"] };
  if (input.needsPlanChoice) return { stage: "no_plan", gaps: ["plan"] };
  // The same rule as the desk's first-run setup: a clinic with a doctor is past setup.
  if (input.doctorCount > 0) return { stage: "ready", gaps: [] };
  const gaps: SetupGap[] = [];
  if (!input.addressDone) gaps.push("address");
  if (!input.hoursDone) gaps.push("hours");
  gaps.push("doctor");
  return { stage: "setup", gaps };
}

/** A trial this long with no doctor or no booking is worth a call. */
export const NEEDS_CALL_AFTER_DAYS = 3;

/**
 * A trial clinic worth a call from ClinicTurn: on the trial for 3 days or more, and still without
 * a doctor or without a single booking.
 */
export function needsCall(input: {
  stage: SignupStage;
  subscriptionStatus: string;
  createdAt: string | null | undefined;
  visitCount: number;
  now?: Date;
}): { yes: boolean; reason: string | null; days: number } {
  const created = input.createdAt ? new Date(input.createdAt).getTime() : NaN;
  const days = Number.isFinite(created) ? Math.floor(((input.now ?? new Date()).getTime() - created) / 86_400_000) : 0;
  if (input.subscriptionStatus !== "trialing" || days < NEEDS_CALL_AFTER_DAYS) return { yes: false, reason: null, days };
  if (input.stage === "setup") return { yes: true, reason: "No doctor added yet", days };
  if (input.stage === "ready" && input.visitCount === 0) return { yes: true, reason: "No bookings yet", days };
  return { yes: false, reason: null, days };
}
