import { collection, mongoOptions, transaction } from "../../db/database.ts";
import type { ClinicAi } from "../../domain.ts";
import { AI_LOW_CREDITS } from "./packs.ts";

/**
 * The AI add-on's gate and meter. AI runs for a clinic only while all three hold: the owner
 * switched it on, the subscription has not ended, and credits are left. Each AI call takes its
 * credits first (atomically, so two messages at once cannot overdraw), and gives them back if the
 * call fails.
 */

/**
 * Credits per call, at the default ₹0.25 a credit: a WhatsApp message or inbox label ₹0.25, a lab
 * report ₹2, a register page ₹1 (about 25 patients, so 1,000 patients is about ₹40).
 */
export const AI_COSTS = {
  frontDesk: 1,
  voiceRx: 16,
  inboxTriage: 1,
  reportRead: 8,
  registerScan: 4,
} as const;
export type AiFeature = keyof typeof AI_COSTS;

export type AiStatus = { ready: boolean; reason: "off" | "expired" | "no_subscription" | "no_credits" | "not_configured" | "unavailable" | null };

/** Whether a Claude API credential is set for the server (tests inject their own model). */
export function aiConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_AUTH_TOKEN?.trim()) || testModelSet;
}
let testModelSet = false;
export function markAiConfiguredForTests(on: boolean) {
  testModelSet = on;
  providerPause = null;
  budget = { at: 0, spentUsd: 0 };
}

/**
 * Server-wide stop for AI, for every clinic: the Anthropic account failed (bad key, no balance), or
 * this month's spend reached AI_MONTHLY_BUDGET_USD. While stopped, every feature behaves as if the
 * add-on were off (WhatsApp falls back to the normal menu, files are kept without reading) and no
 * clinic credits are taken.
 */
let providerPause: { until: number; reason: string } | null = null;
export function pauseAiProvider(reason: string, ms: number) {
  providerPause = { until: Date.now() + ms, reason };
  console.error(`[ai] paused for ${Math.round(ms / 60_000)} min: ${reason}`);
}

let budget = { at: 0, spentUsd: 0 };
const monthStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
export function monthlyBudgetUsd() {
  const value = Number(process.env.AI_MONTHLY_BUDGET_USD);
  return Number.isFinite(value) && value > 0 ? value : null;
}
/** This month's Anthropic spend across all clinics, read at most once a minute. */
export async function refreshAiSpend(force = false) {
  if (!force && Date.now() - budget.at < 60_000) return budget.spentUsd;
  const [row] = await collection<UsageDoc>("ai_usage")
    .aggregate<{ total: number }>([{ $match: { at: { $gte: monthStart() } } }, { $group: { _id: null, total: { $sum: "$costUsd" } } }], mongoOptions())
    .toArray();
  budget = { at: Date.now(), spentUsd: row?.total ?? 0 };
  return budget.spentUsd;
}

/** Why AI is stopped for the whole server, or null when it can run. */
export function aiProviderIssue(): string | null {
  if (!aiConfigured()) return "ANTHROPIC_API_KEY is not set on the server";
  if (providerPause && providerPause.until > Date.now()) return providerPause.reason;
  const cap = monthlyBudgetUsd();
  if (cap != null && budget.spentUsd >= cap) return "This month's AI budget (AI_MONTHLY_BUDGET_USD) is used up";
  return null;
}

export function aiStatus(ai: ClinicAi | null | undefined, now = new Date()): AiStatus {
  if (!ai?.activeUntil) return { ready: false, reason: "no_subscription" };
  if (Date.parse(ai.activeUntil) <= now.getTime()) return { ready: false, reason: "expired" };
  if (!ai.enabled) return { ready: false, reason: "off" };
  if (ai.credits <= 0) return { ready: false, reason: "no_credits" };
  if (!aiConfigured()) return { ready: false, reason: "not_configured" };
  if (aiProviderIssue()) return { ready: false, reason: "unavailable" };
  return { ready: true, reason: null };
}

type ClinicAiDoc = { _id: string; ai?: Partial<ClinicAi> };

/** Takes the credits for one call; false when the add-on is off, ended, or short of credits. */
export async function spendAiCredits(clinicId: string, feature: AiFeature, now = new Date()) {
  await refreshAiSpend(monthlyBudgetUsd() !== null);
  if (aiProviderIssue()) return false;
  const cost = AI_COSTS[feature];
  const result = await collection<ClinicAiDoc>("clinics").updateOne(
    { _id: clinicId, "ai.enabled": true, "ai.activeUntil": { $gt: now.toISOString() }, "ai.credits": { $gte: cost } } as never,
    { $inc: { "ai.credits": -cost } } as never,
    mongoOptions(),
  );
  if (result.modifiedCount > 0) await warnIfLow(clinicId);
  return result.modifiedCount > 0;
}

/** Tells the owner once when AI credits run low, and once when they run out; a top-up resets both. */
async function warnIfLow(clinicId: string) {
  try {
    const row = await collection<ClinicAiDoc>("clinics").findOne({ _id: clinicId } as never, mongoOptions());
    const left = row?.ai?.credits ?? 0;
    const level = left <= 0 ? "empty" : left <= AI_LOW_CREDITS ? "low" : null;
    if (!level) return;
    const { claimAiAlert } = await import("../../repositories/ai-credit.repository.ts");
    if (!(await claimAiAlert(clinicId, level))) return;
    const { pushClinicInbox } = await import("../../services/clinic/inbox-notify.service.ts");
    await pushClinicInbox({
      clinicId,
      type: "plan",
      title: level === "empty" ? "AI credits used up" : "AI credits running low",
      body: level === "empty" ? "The AI assistant has stopped. Patients get the usual WhatsApp menu. Buy credits to switch it back on." : `${left} AI credits left. Buy a pack so the AI assistant keeps working.`,
      href: "/app/settings#ai",
    });
  } catch (error) {
    console.error(`[ai] low-credit alert failed: ${error instanceof Error ? error.message : "unknown"}`);
  }
}

export async function refundAiCredits(clinicId: string, feature: AiFeature) {
  await collection<ClinicAiDoc>("clinics").updateOne({ _id: clinicId } as never, { $inc: { "ai.credits": AI_COSTS[feature] } } as never, mongoOptions());
}

type UsageDoc = {
  _id: string;
  clinicId: string;
  feature: AiFeature;
  credits: number;
  at: string;
  outcome: string;
  inputTokens: number;
  outputTokens: number;
  model: string | null;
  costUsd: number;
};

/**
 * Pricing guard: what one credit is sold for (AI_CREDIT_VALUE_INR, default ₹0.25), the dollar rate
 * (AI_USD_INR, default 90) and the least markup kept on Anthropic's cost (AI_MIN_MARGIN, default 2x).
 */
const envNumber = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
export function creditsForCost(costUsd: number) {
  return Math.ceil((costUsd * envNumber("AI_USD_INR", 90) * envNumber("AI_MIN_MARGIN", 2)) / envNumber("AI_CREDIT_VALUE_INR", 0.25));
}

/**
 * One line per AI call, for the owner's usage view and the server's monthly spend. No patient text is
 * stored. A call that cost more than its fixed price (a long PDF) takes the difference from the
 * clinic's credits, down to zero at most, so every call keeps the markup.
 */
export async function recordAiUsage(input: {
  clinicId: string;
  feature: AiFeature;
  outcome: string;
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  costUsd?: number;
  refunded?: boolean;
}) {
  const costUsd = input.costUsd ?? 0;
  await transaction(async () => {
    let credits = input.refunded ? 0 : AI_COSTS[input.feature];
    const extra = input.refunded ? 0 : Math.max(0, creditsForCost(costUsd) - AI_COSTS[input.feature]);
    if (extra > 0) {
      const before = await collection<ClinicAiDoc>("clinics").findOneAndUpdate(
        { _id: input.clinicId } as never,
        [{ $set: { "ai.credits": { $max: [0, { $subtract: ["$ai.credits", extra] }] } } }] as never,
        { ...mongoOptions(), returnDocument: "before" },
      );
      credits += Math.min(extra, Math.max(0, before?.ai?.credits ?? 0));
    }
    await collection<UsageDoc>("ai_usage").insertOne(
      {
        _id: crypto.randomUUID(),
        clinicId: input.clinicId,
        feature: input.feature,
        credits,
        at: new Date().toISOString(),
        outcome: input.outcome.slice(0, 40),
        inputTokens: input.inputTokens ?? 0,
        outputTokens: input.outputTokens ?? 0,
        model: input.model ?? null,
        costUsd,
      },
      mongoOptions(),
    );
  });
  if (!input.refunded && creditsForCost(costUsd) > AI_COSTS[input.feature]) await warnIfLow(input.clinicId);
  budget.spentUsd += costUsd;
}

export async function aiUsageSince(clinicId: string, sinceIso: string) {
  const rows = await collection<UsageDoc>("ai_usage").find({ clinicId, at: { $gte: sinceIso } }, mongoOptions()).toArray();
  const byFeature: Record<string, { calls: number; credits: number }> = {};
  const byOutcome: Record<string, number> = {};
  for (const row of rows) {
    const slot = (byFeature[row.feature] ??= { calls: 0, credits: 0 });
    slot.calls += 1;
    slot.credits += row.credits;
    byOutcome[row.outcome] = (byOutcome[row.outcome] ?? 0) + 1;
  }
  return { calls: rows.length, credits: rows.reduce((total, row) => total + row.credits, 0), byFeature, byOutcome };
}

/** Pages in a PDF, counted from its page objects; a cost guard, so a rough count is enough. */
export function pdfPageCount(data: Buffer) {
  return (data.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
}
/** Longest PDFs AI will read; past these the file is kept but not read. */
export const MAX_AI_PDF_PAGES = { reportRead: 12, registerScan: 4 } as const;
