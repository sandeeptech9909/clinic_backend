import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AI_COSTS, aiProviderIssue, aiStatus, aiUsageSince, creditsForCost, monthlyBudgetUsd, refreshAiSpend } from "../../lib/ai/access.ts";
import { AI_TEXT_MODEL, AI_VISION_MODEL } from "../../lib/ai/claude.ts";
import { AI_PACKS, AI_PACK_VALID_DAYS } from "../../lib/ai/packs.ts";
import { changeAiBalance, listAiLedger } from "../../repositories/ai-credit.repository.ts";
import { createAiPackPaymentLink, onlinePaymentAvailable } from "./payment.service.ts";
import { AppError } from "../../lib/errors.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById, updateClinic } from "../../repositories/clinic.repository.ts";
import { AI_MESSAGES_PER_PATIENT_PER_DAY } from "../whatsapp/ai-front-desk.ts";

const MAX_CREDITS = 1_000_000;

/**
 * The AI add-on for the owner (see it, switch it on or off) and for ClinicTurn's admin (start or
 * extend the subscription, add credits). Switching on needs a live subscription with credits.
 */
export function createAiAddonService() {
  async function view(clinicId: string) {
    const clinic = await findClinicById(clinicId);
    if (!clinic) throw new AppError(404, "Clinic not found");
    await refreshAiSpend();
    const status = aiStatus(clinic.ai);
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    return {
      enabled: clinic.ai.enabled,
      activeUntil: clinic.ai.activeUntil,
      credits: clinic.ai.credits,
      ready: status.ready,
      reason: status.reason,
      // The owner only learns that AI is paused on ClinicTurn's side, not why.
      serverReady: aiProviderIssue() === null,
      costs: AI_COSTS,
      limits: { messagesPerPatientPerDay: AI_MESSAGES_PER_PATIENT_PER_DAY },
      last30Days: await aiUsageSince(clinic.id, since),
      packs: AI_PACKS.map((pack) => ({ ...pack, bonus: "bonus" in pack ? pack.bonus : null })),
      packValidDays: AI_PACK_VALID_DAYS,
      canBuyOnline: onlinePaymentAvailable(clinic),
      ledger: await listAiLedger(clinic.id),
    };
  }

  return {
    async get(staff: StaffRecord) {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can see the AI add-on");
      return view(clinicOf(staff));
    },

    async setEnabled(staff: StaffRecord, enabled: boolean) {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can switch AI on or off");
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (enabled) {
        if (!clinic.ai.activeUntil || Date.parse(clinic.ai.activeUntil) <= Date.now()) throw new AppError(402, "The AI add-on is not active. Ask ClinicTurn to start or renew it.");
        if (clinic.ai.credits <= 0) throw new AppError(402, "No AI credits left. Add credits to switch AI on.");
      }
      await updateClinic(clinicId, { ai: { ...clinic.ai, enabled } });
      await writeAudit({ clinicId, actor: staff.id, action: enabled ? "ai_enabled" : "ai_disabled", entity: "clinic", entityId: clinicId });
      return view(clinicId);
    },

    /** The owner buys a pack: a Razorpay page; credits arrive when the payment is confirmed. */
    async buyPack(staff: StaffRecord, packId: string) {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can buy AI credits");
      const pack = AI_PACKS.find((row) => row.id === packId);
      if (!pack) throw new AppError(400, "Choose a credit pack");
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      return { url: await createAiPackPaymentLink(clinic, pack, { name: staff.name, email: staff.email }) };
    },

    /** ClinicTurn admin: one clinic's AI add-on, as the owner sees it. */
    async adminView(staff: StaffRecord, clinicId: string) {
      if (staff.role !== "superadmin") throw new AppError(403, "Only ClinicTurn admins can see this");
      return view(clinicId);
    },

    /** ClinicTurn admin: is AI running for the server, on which models, and this month's Anthropic spend. */
    async serverStatus(staff: StaffRecord) {
      if (staff.role !== "superadmin") throw new AppError(403, "Only ClinicTurn admins can see this");
      const spentUsd = await refreshAiSpend(true);
      return {
        issue: aiProviderIssue(),
        models: { text: AI_TEXT_MODEL(), vision: AI_VISION_MODEL() },
        month: { spentUsd: Math.round(spentUsd * 100) / 100, budgetUsd: monthlyBudgetUsd() },
        creditValueInr: Number(process.env.AI_CREDIT_VALUE_INR) || 0.25,
        // Credits charged for each US$1 of Anthropic cost, at the current markup.
        creditsPerDollar: creditsForCost(1),
      };
    },

    /**
     * ClinicTurn admin: add or take back credits and/or set the end date, for a trial, an offline
     * payment or a correction. Every change is a line in the clinic's AI ledger.
     */
    async grant(staff: StaffRecord, clinicId: string, input: { activeUntil?: string | null; addCredits?: number; note?: string | null }) {
      if (staff.role !== "superadmin") throw new AppError(403, "Only ClinicTurn admins can change the AI add-on");
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      const delta = Math.round(input.addCredits ?? 0);
      if (!delta && input.activeUntil === undefined) throw new AppError(400, "Add credits or set an end date");
      if (clinic.ai.credits + delta > MAX_CREDITS) throw new AppError(400, "That is more credits than a clinic can hold");
      await changeAiBalance({
        clinicId,
        kind: delta < 0 ? "deduct" : delta > 0 ? "grant" : "validity",
        credits: delta,
        activeUntil: input.activeUntil,
        note: input.note ?? null,
        by: staff.email || staff.name,
      });
      await writeAudit({ clinicId, actor: staff.id, action: "ai_granted", entity: "clinic", entityId: clinicId, detail: `credits ${delta >= 0 ? "+" : ""}${delta}` });
      return view(clinicId);
    },
  };
}
