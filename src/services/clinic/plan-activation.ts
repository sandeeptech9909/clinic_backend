import { planExpiresAtFromMonths, TRIAL_DAYS, type BillingPeriodMonths, type ClinicPlan, type SeatCounts } from "../../domain.ts";
import { collection } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { applyPlanCompliance } from "../../lib/plan-compliance.ts";
import { claimPlanChoice, findClinicById, updateClinic, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { opsEmail } from "../../lib/ops-email.ts";
import { sendNewClinicSignupOpsEmail, sendPlanDecisionEmail } from "../email/mail.service.ts";

export type PaymentRecord = { amount: number; ref: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/** The end of the clinic's free Pro trial, when that trial is still running. */
export function runningProTrialEnd(clinic: Pick<ClinicRecord, "plan" | "subscriptionStatus" | "trialEndsAt" | "trialDays" | "createdAt">, now = Date.now()) {
  if ((clinic.plan || "starter") !== "pro" || clinic.subscriptionStatus !== "trialing") return null;
  const end = clinic.trialEndsAt
    ? new Date(clinic.trialEndsAt)
    : clinic.createdAt
      ? new Date(new Date(clinic.createdAt).getTime() + (clinic.trialDays || TRIAL_DAYS) * DAY_MS)
      : null;
  return end && !Number.isNaN(end.getTime()) && end.getTime() > now ? end : null;
}

/**
 * When a newly paid period starts. Paying for Pro during the free Pro trial keeps the rest of the
 * trial: the paid time starts when the trial ends. Renewing the same plan early adds to the time
 * already paid for. Anything else (an upgrade, a switch) starts now.
 */
export function paidPeriodStart(clinic: ClinicRecord, plan: ClinicPlan, now = new Date()): { from: Date; trialUntil: Date | null } {
  const paidUntil = clinic.plan === plan && clinic.subscriptionStatus === "active" && clinic.planExpiresAt ? new Date(clinic.planExpiresAt) : null;
  if (paidUntil && paidUntil.getTime() > now.getTime()) return { from: paidUntil, trialUntil: null };
  const trialEnd = plan === "pro" ? runningProTrialEnd(clinic, now.getTime()) : null;
  if (trialEnd) return { from: trialEnd, trialUntil: trialEnd };
  return { from: now, trialUntil: null };
}

const shortDate = (date: Date) => date.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

/** Opens a paid period, whether an admin approved it or the owner paid online. */
export async function applyPaidPlan(
  clinicId: string,
  plan: ClinicPlan,
  billingMonths: BillingPeriodMonths,
  askedBy: string,
  payment?: PaymentRecord,
  /** The extra seats paid with this plan. Left out: worked out (kept on renewal, people in use on a change). */
  seats?: SeatCounts | null,
) {
  const notify = await activatePaidPlan(clinicId, plan, billingMonths, askedBy, payment, seats);
  await notify();
}

/** Return the notifications so payment callers can dispatch them after a committed grant. */
export async function activatePaidPlan(
  clinicId: string,
  plan: ClinicPlan,
  billingMonths: BillingPeriodMonths,
  askedBy: string,
  payment?: PaymentRecord,
  /** The extra seats paid with this plan. Left out: worked out (kept on renewal, people in use on a change). */
  seats?: SeatCounts | null,
) {
  const clinic = await findClinicById(clinicId);
  if (!clinic) throw new AppError(404, "Clinic not found");
  // Extra seats live on the owner's main clinic; decided before the plan changes.
  const { orgPrimaryOf } = await import("../../lib/org-branches.ts");
  const { applyExtraSeats, extrasForPlan } = await import("./extra-seats.service.ts");
  const primary = (await orgPrimaryOf(clinicId)) ?? clinic;
  const nextSeats = seats ?? (await extrasForPlan(primary, plan));
  // Claim signup completion before writing plan fields so choosePlan cannot send a second ops mail.
  const claimedSignup = clinic.needsPlanChoice ? await claimPlanChoice(clinicId) : false;
  const firstSignupPayment = Boolean(payment && claimedSignup);
  const { from: startsFrom, trialUntil } = paidPeriodStart(clinic, plan);
  const planExpiresAt = planExpiresAtFromMonths(billingMonths, startsFrom);
  await updateClinic(clinicId, {
    plan,
    subscriptionStatus: "active",
    trialEndsAt: null,
    trialDays: 0,
    billingPeriodMonths: billingMonths,
    planExpiresAt,
    planRequest: null,
    // Paying (or admin marking paid) opens the desk — no separate approval step.
    requiresAdminApproval: false,
    status: clinic.status === "suspended" && payment ? clinic.status : "active",
    statusReason: clinic.status === "suspended" && payment ? clinic.statusReason : null,
    ...(payment
      ? {
          lastPaymentAt: new Date().toISOString(),
          lastPaymentPlan: plan,
          lastPaymentAmount: payment.amount,
          lastPaymentCurrency: clinic.currency,
          lastPaymentRef: payment.ref,
        }
      : {}),
  });
  await applyExtraSeats(primary.id, nextSeats);
  await applyPlanCompliance(clinicId);
  return async () => {
    const label = clinic.kind === "dental_lab" ? "the Dental Lab plan" : plan === "enterprise" ? "Enterprise" : plan === "pro" ? "Pro" : "Starter";
    // Said plainly, so nobody reads "1 month" as the free trial being cut short.
    const periodLabel =
      (billingMonths === 12 ? "1 year" : "1 month") +
      (trialUntil ? ` after the free trial (paid until ${shortDate(new Date(planExpiresAt))})` : "");
    const directory = await listDirectory();
    const owner = directory.find((row) => row.clinicId === clinicId && row.role === "owner");
    if (owner?.email) {
      await sendPlanDecisionEmail({
        to: owner.email,
        name: owner.name,
        clinicName: clinic.name,
        plan: `${label} (${periodLabel})`,
        accepted: true,
      });
    }
    // First online payment that finishes signup → ops-only alert (not during mid-signup).
    if (firstSignupPayment && owner) {
      try {
        const adminUrl = `${(process.env.ADMIN_APP_URL || "http://localhost:3003").replace(/\/$/, "")}/clinics/${clinic.id}`;
        await sendNewClinicSignupOpsEmail({
          to: opsEmail(),
          clinicName: clinic.name,
          clinicSlug: clinic.slug,
          clinicId: clinic.id,
          ownerName: owner.name,
          ownerEmail: owner.email,
          phone: clinic.phone || "",
          plan: plan === "enterprise" ? "enterprise" : plan === "starter" ? "starter" : "pro",
          status: "paid_online",
          adminUrl,
        });
      } catch (err) {
        console.error("[PLAN] Could not dispatch ops new-clinic paid email:", err);
      }
    }
    const { pushClinicInbox, pushAdminInbox } = await import("../inbox.notify.ts");
    await pushClinicInbox({
      clinicId,
      type: "plan",
      title: payment ? "Payment received" : "Plan approved",
      body: `${clinic.name} is on ${label} for ${periodLabel}.`,
      href: "/app/settings",
    });
    await pushAdminInbox({
      clinicId,
      type: "plan",
      title: payment ? "Plan paid online" : "Plan approved",
      body: `${askedBy} — ${clinic.name} is on ${label} for ${periodLabel}.`,
      href: `/clinics/${clinicId}`,
    });
  };
}

/**
 * One-time repair: before this fix, approving or paying for Pro during the free trial ended the
 * trial that day. Those clinics get the lost trial days added to their paid period. Only clinics
 * that signed up themselves (they all start with the 2-month trial) are looked at, once each.
 */
export async function returnLostProTrials(now = new Date()) {
  const clinics = collection<{
    _id: string;
    name: string;
    plan?: string;
    subscriptionStatus?: string;
    planExpiresAt?: string | null;
    billingPeriodMonths?: number | null;
    createdAt?: string;
    trialCreditChecked?: boolean;
  }>("clinics");
  const rows = await clinics
    .find({
      plan: "pro",
      subscriptionStatus: "active",
      planExpiresAt: { $type: "string" },
      billingPeriodMonths: { $in: [1, 12] },
      planChosenAt: { $exists: true },
      createdAt: { $type: "string" },
      trialCreditChecked: { $ne: true },
    })
    .toArray();
  let repaired = 0;
  for (const row of rows) {
    const trialEnd = new Date(row.createdAt!).getTime() + TRIAL_DAYS * DAY_MS;
    const paidEnd = new Date(row.planExpiresAt!);
    const paidStart = new Date(paidEnd.getTime());
    paidStart.setUTCMonth(paidStart.getUTCMonth() - row.billingPeriodMonths!);
    const lost = trialEnd - paidStart.getTime();
    // A few hours of rounding is not a lost trial.
    if (Number.isNaN(lost) || lost < DAY_MS / 2) {
      await clinics.updateOne({ _id: row._id }, { $set: { trialCreditChecked: true } });
      continue;
    }
    const planExpiresAt = new Date(paidEnd.getTime() + lost).toISOString();
    await clinics.updateOne({ _id: row._id }, { $set: { planExpiresAt, trialCreditChecked: true } });
    repaired += 1;
    const { pushClinicInbox, pushAdminInbox } = await import("../inbox.notify.ts");
    const days = Math.round(lost / DAY_MS);
    await pushClinicInbox({
      clinicId: row._id,
      type: "plan",
      title: "Free trial days added back",
      body: `Your paid Pro plan now starts after the free trial. ${days} days were added: Pro runs until ${shortDate(new Date(planExpiresAt))}.`,
      href: "/app/settings",
    });
    await pushAdminInbox({
      clinicId: row._id,
      type: "plan",
      title: "Free trial days added back",
      body: `${row.name}: ${days} trial days added to the paid Pro plan, now until ${shortDate(new Date(planExpiresAt))}.`,
      href: `/clinics/${row._id}`,
    });
  }
  return { checked: rows.length, repaired, at: now.toISOString() };
}
