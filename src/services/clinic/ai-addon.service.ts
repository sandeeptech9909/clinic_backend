import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AI_COSTS, aiProviderIssue, aiStatus, aiUsageSince, creditsForCost, monthlyBudgetUsd, refreshAiSpend } from "../../lib/ai/access.ts";
import { AI_TEXT_MODEL, AI_VISION_MODEL } from "../../lib/ai/claude.ts";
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

    /** ClinicTurn admin: run the subscription until a date and/or add credits. */
    async grant(staff: StaffRecord, clinicId: string, input: { activeUntil?: string | null; addCredits?: number }) {
      if (staff.role !== "superadmin") throw new AppError(403, "Only ClinicTurn admins can change the AI add-on");
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      const credits = Math.min(MAX_CREDITS, Math.max(0, clinic.ai.credits + Math.round(input.addCredits ?? 0)));
      const activeUntil = input.activeUntil === undefined ? clinic.ai.activeUntil : input.activeUntil;
      // Ending the subscription also switches AI off.
      const enabled = activeUntil ? clinic.ai.enabled : false;
      await updateClinic(clinicId, { ai: { enabled, activeUntil, credits } });
      await writeAudit({ clinicId, actor: staff.id, action: "ai_granted", entity: "clinic", entityId: clinicId });
      return view(clinicId);
    },
  };
}
