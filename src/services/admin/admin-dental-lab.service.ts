import { DENTAL_LAB_PRICES, planLimitsFor, type StaffRecord } from "../../domain.ts";
import { getClinicToday } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { ownLineLive } from "../../lib/whatsapp-line.ts";
import { daysUntilPlanEnd, getEffectiveSubscriptionStatus, getTrialDaysRemaining, isTrialExpired } from "../../lib/subscription.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById, listClinics, updateClinic, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import {
  DENTAL_CASE_STATUSES,
  dentalItemId,
  ensureDentalLabCode,
  findDentalLabProfile,
  listDentalCases,
  listDentalClients,
  listDentalInvoices,
  listDentalRates,
  type DentalCase,
  type DentalInvoice,
  type DentalLabClient,
} from "../../repositories/dental-lab.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { sendPlanDecisionEmail } from "../email/mail.service.ts";
import { pushClinicInbox } from "../inbox.notify.ts";
import { addMonthsIso, requireSuperadmin } from "./admin-clinic.service.ts";

async function ownerOf(labId: string) {
  return (await listDirectory({ includeArchived: true })).find((row) => row.clinicId === labId && row.role === "owner");
}

type Owner = Awaited<ReturnType<typeof ownerOf>>;

const round = (value: number) => Math.round(value);
const isOpen = (row: DentalCase) => row.status !== "delivered" && row.status !== "cancelled";
const isIssued = (row: DentalInvoice) => row.status !== "cancelled" && row.status !== "draft";

/** One lab as the list and its own page show it: who runs it, its plan, and how much work it has. */
function labRow(lab: ClinicRecord, owner: Owner, clients: DentalLabClient[], cases: DentalCase[], invoices: DentalInvoice[]) {
  const status = getEffectiveSubscriptionStatus(lab);
  return {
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
    openCases: cases.filter(isOpen).length,
    totalCases: cases.length,
    outstanding: round(invoices.filter(isIssued).reduce((sum, row) => sum + row.balance, 0)),
    createdAt: lab.createdAt ?? null,
  };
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
        labs.push(labRow(lab, owner, clients, cases, invoices));
      }
      return { labs, prices: { monthly: DENTAL_LAB_PRICES.monthly, annual: DENTAL_LAB_PRICES.annual } };
    },

    /**
     * One lab's own page: its work, the clinics it serves, its money and how far its setup got.
     * Support sees order ids and work, never a patient's name.
     */
    async lab(staff: StaffRecord, labId: string) {
      requireSuperadmin(staff);
      const lab = await labOrThrow(labId);
      const [owner, people, clients, cases, invoices, rates, profile] = await Promise.all([
        ownerOf(lab.id),
        listDirectory(),
        listDentalClients(lab.id),
        listDentalCases({ labId: lab.id }),
        listDentalInvoices({ labId: lab.id }),
        listDentalRates(lab.id),
        findDentalLabProfile(lab.id),
      ]);
      const timezone = lab.timezone || "Asia/Kolkata";
      const today = getClinicToday(timezone);
      const month = today.slice(0, 7);
      const monthOf = (iso: string) => getClinicToday(timezone, new Date(iso)).slice(0, 7);
      const live = cases.filter((row) => row.status !== "cancelled");
      const open = live.filter(isOpen);
      const issued = invoices.filter(isIssued);
      const overdue = issued.filter((row) => row.balance > 0 && row.dueDate && row.dueDate < today);
      const names = new Map(clients.map((row) => [row.id, row.name]));
      // Only a lab with work needs its order code, and opening this page must not make one.
      const code = cases.length ? await ensureDentalLabCode(lab.id, lab.name) : "";
      return {
        lab: labRow(lab, owner, clients, cases, invoices),
        prices: { monthly: DENTAL_LAB_PRICES.monthly, annual: DENTAL_LAB_PRICES.annual },
        work: {
          byStatus: DENTAL_CASE_STATUSES.map((status) => ({ status, count: cases.filter((row) => row.status === status).length })),
          dueToday: open.filter((row) => row.dueDate === today).length,
          late: open.filter((row) => row.dueDate && row.dueDate < today).length,
          readyToBill: live.filter((row) => row.status === "delivered" && !row.invoiceId).length,
          receivedThisMonth: live.filter((row) => monthOf(row.createdAt) === month).length,
          deliveredThisMonth: live.filter((row) => row.deliveredAt && monthOf(row.deliveredAt) === month).length,
          remakesThisMonth: live.filter((row) => row.remakeOf && monthOf(row.createdAt) === month).length,
        },
        money: {
          // An opening balance brought in from before ClinicTurn is owed, but was not billed this month.
          billedThisMonth: round(issued.filter((row) => !row.invoiceNo.startsWith("OPEN-") && row.invoiceDate.startsWith(month)).reduce((sum, row) => sum + row.total, 0)),
          outstanding: round(issued.reduce((sum, row) => sum + row.balance, 0)),
          overdue: round(overdue.reduce((sum, row) => sum + row.balance, 0)),
          overdueInvoices: overdue.length,
        },
        recentCases: cases.slice(0, 10).map((row) => ({
          id: row.id,
          orderId: dentalItemId(code, row),
          clinicName: names.get(row.clientId) ?? "-",
          workName: row.workName,
          units: row.units,
          status: row.status,
          dueDate: row.dueDate,
          late: isOpen(row) && Boolean(row.dueDate && row.dueDate < today),
          urgent: row.urgent,
          createdAt: row.createdAt,
        })),
        clinics: clients
          .map((client) => {
            const mine = live.filter((row) => row.clientId === client.id);
            return {
              id: client.id,
              name: client.name,
              doctorName: client.doctorName,
              active: client.active,
              openCases: mine.filter(isOpen).length,
              totalCases: mine.length,
              outstanding: round(issued.filter((row) => row.clientId === client.id).reduce((sum, row) => sum + row.balance, 0)),
              // Cases come newest first.
              lastCaseAt: mine[0]?.createdAt ?? null,
            };
          })
          .sort((a, b) => Number(b.active) - Number(a.active) || b.totalCases - a.totalCases || a.name.localeCompare(b.name)),
        setup: {
          priceList: rates.filter((row) => row.active).length,
          logo: Boolean(lab.logoUrl),
          upi: Boolean(lab.deskUpiVpa),
          bankDetails: Boolean(profile.invoice.bankDetails?.trim()),
          orderQr: clients.some((row) => row.orderKey),
          automation: profile.automation,
          autoReminders: profile.invoice.autoReminders,
        },
        staffLogins: {
          used: people.filter((row) => row.clinicId === lab.id && row.role === "receptionist").length,
          limit: planLimitsFor(lab).maxReceptionists,
        },
      };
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
