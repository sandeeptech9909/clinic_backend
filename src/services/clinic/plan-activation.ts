import { planExpiresAtFromMonths, type BillingPeriodMonths, type ClinicPlan } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { applyPlanCompliance } from "../../lib/plan-compliance.ts";
import { findClinicById, updateClinic } from "../../repositories/clinic.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { sendPlanDecisionEmail } from "../email/mail.service.ts";

export type PaymentRecord = { amount: number; ref: string };

/** Opens a paid period, whether an admin approved it or the owner paid online. */
export async function applyPaidPlan(
  clinicId: string,
  plan: ClinicPlan,
  billingMonths: BillingPeriodMonths,
  askedBy: string,
  payment?: PaymentRecord,
) {
  const clinic = await findClinicById(clinicId);
  if (!clinic) throw new AppError(404, "Clinic not found");
  // Renewing the same plan early adds to the time already paid for instead of discarding it.
  const paidUntil =
    clinic.plan === plan && clinic.subscriptionStatus === "active" && clinic.planExpiresAt
      ? new Date(clinic.planExpiresAt)
      : null;
  const startsFrom = paidUntil && paidUntil.getTime() > Date.now() ? paidUntil : new Date();
  const planExpiresAt = planExpiresAtFromMonths(billingMonths, startsFrom);
  await updateClinic(clinicId, {
    plan,
    subscriptionStatus: "active",
    trialEndsAt: null,
    trialDays: 0,
    billingPeriodMonths: billingMonths,
    planExpiresAt,
    planRequest: null,
    planChosenAt: clinic.needsPlanChoice ? new Date().toISOString() : undefined,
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
  await applyPlanCompliance(clinicId);
  const label = plan === "enterprise" ? "Enterprise" : plan === "pro" ? "Pro" : "Starter";
  const periodLabel = billingMonths === 12 ? "1 year" : "1 month";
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
}
