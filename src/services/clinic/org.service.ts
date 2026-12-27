import { setClinicSeats } from "../../repositories/clinic.repository.ts";
import { randomUUID } from "node:crypto";
import { PLAN_LIMITS, type StaffRecord, planLimitsFor } from "../../domain.ts";
import { getClinicToday } from "../../lib/dates.ts";
import { countOpenAppointmentsForClinic } from "../../repositories/appointment.repository.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { assertActiveSubscription } from "../../lib/subscription.ts";
import { detectCountryFromPhone, toE164 } from "../../lib/phone.ts";
import { isSharedWhatsAppPhone } from "../../lib/whatsapp-line.ts";
import {
  findClinicById,
  findClinicByPhone,
  insertClinic,
  listClinicsByOrgId,
  updateClinic,
  type ClinicRecord,
} from "../../repositories/clinic.repository.ts";
import { softDeleteClinic } from "../../repositories/clinic-lifecycle.repository.ts";
import { findStaffById, setStaffClinicId } from "../../repositories/staff.repository.ts";
import { uniqueSlug } from "./auth.service.ts";
import { enforceOrgBranchCap } from "../../lib/org-branches.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";

function requireOwner(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can manage branches.");
}

async function activeClinic(staff: StaffRecord): Promise<ClinicRecord> {
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic || clinic.deletedAt) throw new AppError(404, "Clinic not found");
  return clinic;
}

async function orgClinicsForOwner(staff: StaffRecord): Promise<{ primary: ClinicRecord; branches: ClinicRecord[] }> {
  requireOwner(staff);
  const current = await activeClinic(staff);
  const branches = await listClinicsByOrgId(current.orgId);
  if (!branches.some((row) => row.id === current.id)) {
    throw new AppError(403, "This login is not part of that organisation.");
  }
  const primary = branches.find((row) => row.orgPrimary) ?? branches.find((row) => row.id === current.orgId) ?? branches[0];
  if (!primary) throw new AppError(404, "Clinic not found");
  return { primary, branches };
}

export function createOrgService(options: {
  /** Build the same session payload as GET /auth/me after a branch switch. */
  sessionFor: (staff: StaffRecord) => Promise<unknown>;
}) {
  return {
    async listBranches(staff: StaffRecord) {
      const { primary, branches } = await orgClinicsForOwner(staff);
      const limits = planLimitsFor(primary);
      return {
        orgId: primary.orgId,
        maxBranches: limits.maxBranches,
        plan: primary.plan || "starter",
        activeClinicId: clinicOf(staff),
        canAdd: branches.length < limits.maxBranches && limits.maxBranches > 1,
        branches: branches.map((row) => ({
          id: row.id,
          name: row.name,
          slug: row.slug,
          kind: row.kind,
          orgPrimary: row.orgPrimary,
          orgFrozen: row.orgFrozen,
          isActive: row.id === clinicOf(staff),
          phone: row.phone,
          address: row.address,
        })),
      };
    },

    async createBranch(
      staff: StaffRecord,
      input: { name: string; slug?: string; phone: string; address?: string | null },
    ) {
      const { primary, branches } = await orgClinicsForOwner(staff);
      assertActiveSubscription(primary);
      const limits = planLimitsFor(primary);
      if (limits.maxBranches <= 1) {
        throw new AppError(403, `Extra branches need Pro (up to ${PLAN_LIMITS.pro.maxBranches}) or Enterprise (up to ${PLAN_LIMITS.enterprise.maxBranches}).`);
      }
      if (branches.length >= limits.maxBranches) {
        throw new AppError(
          409,
          `This plan allows ${limits.maxBranches} branch${limits.maxBranches === 1 ? "" : "es"}. Upgrade or remove one first.`,
        );
      }

      const name = input.name.trim().slice(0, 120);
      if (name.length < 2) throw new AppError(400, "Enter a branch name.");
      const country = detectCountryFromPhone(input.phone) || primary.country || "IN";
      const phone = toE164(input.phone, country);
      if (await findClinicByPhone(phone)) {
        throw new AppError(409, "This mobile number already has a ClinicTurn clinic.");
      }
      if (isSharedWhatsAppPhone(phone)) {
        throw new AppError(409, "This is the shared ClinicTurn WhatsApp number. Use the branch's own number.");
      }

      let slug = await uniqueSlug(input.slug?.trim() || name);
      const id = randomUUID();
      const address = input.address?.trim().slice(0, 300) || null;

      for (let attempt = 0; ; attempt += 1) {
        try {
          await insertClinic({
            id,
            orgId: primary.orgId,
            orgPrimary: false,
            orgFrozen: false,
            kind: primary.kind,
            slug,
            name,
            address,
            phone,
            plan: primary.plan,
            status: "active",
            subscriptionStatus: primary.subscriptionStatus,
            trialEndsAt: primary.trialEndsAt,
            trialDays: primary.trialDays,
            planExpiresAt: primary.planExpiresAt,
            billingPeriodMonths: primary.billingPeriodMonths,
            planChosenAt: new Date().toISOString(),
            country: primary.country,
            currency: primary.currency,
            currencySymbol: primary.currencySymbol,
            dateFormat: primary.dateFormat,
            timezone: primary.timezone,
            phoneCountryCode: primary.phoneCountryCode,
          });
          // Ensure primary carries orgId explicitly for legacy rows.
          if (!primary.orgId || primary.orgId === primary.id) {
            await updateClinic(primary.id, { orgId: primary.orgId || primary.id, orgPrimary: true });
          }
          break;
        } catch (error) {
          if (attempt >= 3) throw error;
          slug = await uniqueSlug(slug);
        }
      }

      // The owner's seats (bought and free) are shared: the new branch reads the same limits.
      await setClinicSeats(id, { extraSeats: primary.extraSeats, bonusSeats: primary.bonusSeats });
      await setStaffClinicId(staff.id, id);
      const nextStaff = (await findStaffById(staff.id)) ?? { ...staff, clinicId: id, doctorId: null };
      return {
        branch: {
          id,
          name,
          slug,
          kind: primary.kind,
          orgPrimary: false,
          orgFrozen: false,
          isActive: true,
          phone,
          address,
        },
        session: await options.sessionFor(nextStaff),
      };
    },

    async switchBranch(staff: StaffRecord, clinicId: string) {
      const { branches } = await orgClinicsForOwner(staff);
      const target = branches.find((row) => row.id === clinicId);
      if (!target) throw new AppError(404, "That branch is not in your organisation.");
      if (target.orgFrozen) {
        throw new AppError(409, "This branch is frozen on the current plan. Switch to another branch or upgrade.");
      }
      if (target.deletedAt) throw new AppError(404, "Branch not found");
      await setStaffClinicId(staff.id, target.id);
      const nextStaff = (await findStaffById(staff.id)) ?? { ...staff, clinicId: target.id, doctorId: null };
      return options.sessionFor(nextStaff);
    },

    /**
     * Enterprise: collection / dues / footfall across every branch in the org for a date range.
     * Owner-only; needs more than one branch (or still useful with one for future growth).
     */
    async moneySummary(staff: StaffRecord, from: string, to: string) {
      const { primary, branches } = await orgClinicsForOwner(staff);
      const limits = planLimitsFor(primary);
      if (!limits.allowReportsCsv) {
        throw new AppError(403, "Org-wide money needs the Enterprise plan.");
      }
      if (!from || !to || from > to) throw new AppError(400, "Choose a valid date range.");
      const { addDays, isValidIsoDate } = await import("../../lib/dates.ts");
      if (!isValidIsoDate(from) || !isValidIsoDate(to)) throw new AppError(400, "Choose a valid date range.");
      if (addDays(from, 366) < to) throw new AppError(400, "Choose a range of one year or less.");
      const { periodTotals } = await import("../../repositories/report.repository.ts");
      const activeBranches = branches.filter((row) => !row.orgFrozen);
      const branchRows = [];
      let visits = 0;
      let collected = 0;
      let pendingAmount = 0;
      let pendingCount = 0;
      for (const branch of activeBranches) {
        const totals = await periodTotals(branch.id, from, to);
        branchRows.push({
          clinicId: branch.id,
          name: branch.name,
          orgPrimary: branch.orgPrimary,
          visits: totals.total,
          collected: totals.collected,
          pendingAmount: totals.pending.amount,
          pendingCount: totals.pending.count,
          paymentModes: totals.paymentModes,
        });
        visits += totals.total;
        collected += totals.collected;
        pendingAmount += totals.pending.amount;
        pendingCount += totals.pending.count;
      }
      branchRows.sort((a, b) => b.collected - a.collected || a.name.localeCompare(b.name));
      return {
        orgId: primary.orgId,
        from,
        to,
        branchCount: activeBranches.length,
        totals: { visits, collected, pendingAmount, pendingCount },
        branches: branchRows,
      };
    },

    /** Archive a non-primary branch so the plan slot frees up. Owner moves to primary first if needed. */
    async retireBranch(staff: StaffRecord, clinicId: string) {
      const { primary, branches } = await orgClinicsForOwner(staff);
      const target = branches.find((row) => row.id === clinicId);
      if (!target) throw new AppError(404, "That branch is not in your organisation.");
      if (target.orgPrimary || target.id === primary.id) {
        throw new AppError(409, "Archive a side branch, not the primary clinic. Contact ClinicTurn to close the whole practice.");
      }
      // Those patients would arrive at a closed door: the owner sees or cancels them first (a cancel tells them).
      const openVisits = await countOpenAppointmentsForClinic(target.id, getClinicToday(target.timezone || "Asia/Kolkata"));
      if (openVisits > 0) {
        throw new AppError(409, `${openVisits} patient${openVisits === 1 ? " is" : "s are"} still booked or waiting at ${target.name}. See or cancel ${openVisits === 1 ? "that visit" : "those visits"} first, then archive.`);
      }
      if (staff.clinicId === target.id) {
        await setStaffClinicId(staff.id, primary.id);
      }
      await softDeleteClinic(target.id, "Archived by owner (branch retire)");
      await writeAudit({
        clinicId: primary.id,
        actor: staff.id,
        action: "org_branch_retire",
        entity: "clinic",
        entityId: target.id,
      });
      await enforceOrgBranchCap(primary.id);
      return { ok: true as const, clinicId: target.id };
    },
  };
}

export type OrgService = ReturnType<typeof createOrgService>;
