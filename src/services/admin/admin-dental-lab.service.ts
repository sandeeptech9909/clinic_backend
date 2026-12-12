import { DENTAL_LAB_PRICES, type StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { ownLineLive } from "../../lib/whatsapp-line.ts";
import { daysUntilPlanEnd, getEffectiveSubscriptionStatus, getTrialDaysRemaining, isTrialExpired } from "../../lib/subscription.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById, listClinics, updateClinic } from "../../repositories/clinic.repository.ts";
import {
  listDentalCases,
  listDentalClients,
  listDentalInvoices,
} from "../../repositories/dental-lab.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { sendPlanDecisionEmail } from "../email/mail.service.ts";
import { pushClinicInbox } from "../inbox.notify.ts";
import { addMonthsIso, requireSuperadmin } from "./admin-clinic.service.ts";

async function ownerOf(labId: string) {
  return (await listDirectory({ includeArchived: true })).find((row) => row.clinicId === labId && row.role === "owner");
}

/** ClinicTurn admin's view of dental labs: their plan, their work, and free months. A product apart from clinics. */
export function createAdminDentalLabService() {
  async function labOrThrow(labId: string) {
    const lab = await findClinicById(labId);
    if (!lab || lab.kind !== "dental_lab") throw new AppError(404, "Dental lab not found");
    return lab;
  }

  return {
    async labs(staff: StaffRecord) {
      requireSuperadmin(staff);
      const [all, directory] = await Promise.all([listClinics(), listDirectory({ includeArchived: true })]);
      const labs = [];
      for (const lab of all.filter((row) => row.kind === "dental_lab")) {
        const owner = directory.find((row) => row.clinicId === lab.id && row.role === "owner");
        const [clients, cases, invoices] = await Promise.all([listDentalClients(lab.id), listDentalCases({ labId: lab.id }), listDentalInvoices({ labId: lab.id })]);
        const status = getEffectiveSubscriptionStatus(lab);
        labs.push({
          id: lab.id,
          name: lab.name,
          slug: lab.slug,
          city: lab.city ?? null,
          phone: lab.phone,
          status: lab.status || "active",
          deletedAt: lab.deletedAt,
          ownerName: owner?.name ?? null,
          ownerEmail: owner?.email ?? null,
          ownerPasswordSet: owner ? owner.passwordSet : false,
          subscriptionStatus: status,
          planBlocked: isTrialExpired(lab),
          requiresAdminApproval: lab.requiresAdminApproval === true,
          trialDaysLeft: status === "trialing" ? getTrialDaysRemaining(lab) : null,
          planExpiresAt: lab.planExpiresAt,
          planDaysLeft: daysUntilPlanEnd(lab),
          lastPaymentAmount: lab.lastPaymentAmount,
          lastPaymentRef: lab.lastPaymentRef,
          whatsappLive: ownLineLive(lab),
          gstin: lab.gstin,
          clients: clients.filter((row) => row.active).length,
          openCases: cases.filter((row) => !["delivered", "cancelled"].includes(row.status)).length,
          totalCases: cases.length,
          outstanding: Math.round(invoices.filter((row) => row.status !== "cancelled" && row.status !== "draft").reduce((sum, row) => sum + row.balance, 0)),
          createdAt: lab.createdAt ?? null,
        });
      }
      return { labs, prices: { monthly: DENTAL_LAB_PRICES.monthly, annual: DENTAL_LAB_PRICES.annual } };
    },

    /**
     * Months on the house: the plan runs on from where it ends now (or from today), and nothing is
     * charged. A running trial counts as time already given, so the free months start after it.
     */
    async grantFreeMonths(staff: StaffRecord, labId: string, months: number, note: string | null) {
      requireSuperadmin(staff);
      if (!Number.isInteger(months) || months < 1 || months > 36) throw new AppError(400, "Give 1 to 36 free months.");
      const lab = await labOrThrow(labId);
      if (lab.deletedAt) throw new AppError(409, "Restore this lab first.");
      const now = Date.now();
      const paidUntil = lab.subscriptionStatus === "active" && lab.planExpiresAt ? new Date(lab.planExpiresAt).getTime() : 0;
      const trialUntil = lab.subscriptionStatus === "trialing" && lab.trialEndsAt ? new Date(lab.trialEndsAt).getTime() : 0;
      const from = new Date(Math.max(now, paidUntil || 0, trialUntil || 0));
      const planExpiresAt = addMonthsIso(from, months);
      await updateClinic(lab.id, {
        plan: "pro",
        subscriptionStatus: "active",
        trialEndsAt: null,
        trialDays: 0,
        billingPeriodMonths: null,
        planExpiresAt,
        planRequest: null,
        // Admin is granting access themselves — open the desk.
        requiresAdminApproval: false,
        status: "active",
        statusReason: null,
        lastPaymentAt: new Date().toISOString(),
        lastPaymentPlan: "pro",
        lastPaymentAmount: 0,
        lastPaymentCurrency: "INR",
        lastPaymentRef: `free:${months}m${note ? `:${note.slice(0, 40)}` : ""}`,
      });
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "plan.free_months", entity: "clinic", entityId: lab.id, detail: `${months} free month${months > 1 ? "s" : ""}${note ? ` · ${note}` : ""}` });
      const owner = await ownerOf(lab.id);
      const until = new Date(planExpiresAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
      if (owner?.email) {
        await sendPlanDecisionEmail({ to: owner.email, name: owner.name, clinicName: lab.name, plan: `the Dental Lab plan (${months} month${months > 1 ? "s" : ""} free, until ${until})`, accepted: true }).catch(() => false);
      }
      await pushClinicInbox({ clinicId: lab.id, type: "plan", title: "Free months added", body: `ClinicTurn added ${months} free month${months > 1 ? "s" : ""}. Your plan runs until ${until}.`, href: "/dental-lab/settings" });
      return this.labs(staff);
    },

    /** Opens a free / trial dental lab desk that was waiting for ClinicTurn admin. */
    async approveAccess(staff: StaffRecord, labId: string) {
      requireSuperadmin(staff);
      const lab = await labOrThrow(labId);
      if (lab.deletedAt) throw new AppError(409, "Restore this lab first.");
      if (!lab.requiresAdminApproval) return this.labs(staff);
      await updateClinic(lab.id, { requiresAdminApproval: false, status: "active", statusReason: null });
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "plan.admin_approved", entity: "clinic", entityId: lab.id, detail: "Desk opened by ClinicTurn admin" });
      const owner = await ownerOf(lab.id);
      if (owner?.email) {
        await sendPlanDecisionEmail({
          to: owner.email,
          name: owner.name,
          clinicName: lab.name,
          plan: "the Dental Lab desk (ClinicTurn admin approved access)",
          accepted: true,
        }).catch(() => false);
      }
      await pushClinicInbox({
        clinicId: lab.id,
        type: "plan",
        title: "Access approved",
        body: "ClinicTurn admin approved your lab. You can open the desk and start work.",
        href: "/dental-lab/dashboard",
      });
      return this.labs(staff);
    },
  };
}

export type AdminDentalLabService = ReturnType<typeof createAdminDentalLabService>;
