import { randomUUID } from "node:crypto";
import { monthlyPlanPrice, type ClinicPlan, type StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { applyPlanCompliance } from "../../lib/plan-compliance.ts";
import { findClinicById, updateClinic } from "../../repositories/clinic.repository.ts";

export function createBillingService() {
  return {
    async subscribe(staff: StaffRecord, plan: ClinicPlan) {
      if (staff.role !== "owner") throw new AppError(403, "Only the owner can pay for a plan");
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");

      const currency = clinic.currency || "INR";
      const amount = monthlyPlanPrice(plan, currency);
      const paidAt = new Date().toISOString();
      const ref = `MOCK-${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;

      await updateClinic(clinic.id, {
        plan,
        subscriptionStatus: "active",
        trialEndsAt: null,
        lastPaymentAt: paidAt,
        lastPaymentPlan: plan,
        lastPaymentAmount: amount,
        lastPaymentCurrency: currency,
        lastPaymentRef: ref,
        planRequest: null,
      });
      await applyPlanCompliance(clinic.id);
      const { pushClinicInbox, pushAdminInbox } = await import("../inbox.notify.ts");
      const label = plan === "enterprise" ? "Enterprise" : plan === "pro" ? "Pro" : "Starter";
      await pushClinicInbox({
        clinicId: clinic.id,
        type: "plan",
        title: "Plan updated",
        body: `This clinic is now on ${label}.`,
        href: "/app/settings",
      });
      await pushAdminInbox({
        clinicId: clinic.id,
        type: "plan",
        title: "Clinic plan changed",
        body: `${clinic.name} is now on ${label}.`,
        href: "/clinics",
      });

      return {
        ok: true as const,
        plan,
        amount,
        currency,
        currencySymbol: clinic.currencySymbol || (currency === "USD" ? "$" : "₹"),
        ref,
        paidAt,
      };
    },
  };
}
