import Anthropic from "@anthropic-ai/sdk";
import { pauseAiProvider } from "./access.ts";

/**
 * The one place the server talks to Claude.
 *
 * Two models, picked per job to keep the cost low:
 * - text (WhatsApp front desk, inbox sorting): AI_MODEL_TEXT, default Claude Haiku 5.5, the fast,
 *   low-cost model for short classification jobs;
 * - printed lab reports: AI_MODEL_REPORT, default Claude Haiku 5.5 as well;
 * - handwriting (paper register pages): AI_MODEL_VISION, default Claude Haiku 5.5 too, so a
 *   1,000-patient register costs a few rupees to run. If handwriting comes out poorly, set it to
 *   claude-sonnet-5-5; the credit meter then charges clinics more for each page by itself.
 * Tests replace the call with setTestModel, so they never reach the network.
 */
export const AI_TEXT_MODEL = () => process.env.AI_MODEL_TEXT?.trim() || "claude-haiku-5-5";
export const AI_VISION_MODEL = () => process.env.AI_MODEL_VISION?.trim() || "claude-haiku-5-5";
/** Printed lab reports are clean text and tables, so the low-cost model reads them. */
export const AI_REPORT_MODEL = () => process.env.AI_MODEL_REPORT?.trim() || "claude-haiku-5-5";

/** USD per million tokens [input, output]. Unknown models are priced as Opus so the meter never undercharges. */
const PRICES: Array<[RegExp, number, number]> = [
  [/haiku-5/, 0.1, 0.5],
  [/sonnet-5/, 2, 10],
  [/opus-5-5/, 4, 20],
  [/opus/, 5, 25],
  [/fable|mythos/, 10, 50],
];
export function aiCostUsd(model: string, inputTokens: number, outputTokens: number) {
  const [, input, output] = PRICES.find(([pattern]) => pattern.test(model)) ?? [/./, 10, 50];
  return (inputTokens * input + outputTokens * output) / 1_000_000;
}

/** The user turn: plain text, or text with a document or image (a lab report, a register page). */
export type JsonCall = {
  system: string;
  user: string | Anthropic.Beta.BetaContentBlockParam[];
  schema: Record<string, unknown>;
  maxTokens?: number;
  /** "report" for printed lab reports; otherwise a call with a file uses the handwriting model. */
  job?: "report";
};
export type JsonResult = { data: unknown; inputTokens: number; outputTokens: number; model: string; costUsd: number };

let testModel: ((call: JsonCall) => Promise<unknown>) | null = null;
export function setTestModel(fn: ((call: JsonCall) => Promise<unknown>) | null) {
  testModel = fn;
}

let client: Anthropic | null = null;
function getClient() {
  // Credentials come from ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) in the server's environment.
  client ??= new Anthropic({ timeout: 60_000, maxRetries: 1 });
  return client;
}

const hasFile = (call: JsonCall) => Array.isArray(call.user) && call.user.some((block) => block.type === "image" || block.type === "document");

/**
 * Account-level failures pause every AI feature for every clinic, so a dead key or an empty
 * Anthropic balance does not turn each WhatsApp message into a failed, slow call. Busy or
 * overloaded answers pause briefly; anything else is a one-off and only that call fails.
 */
export function noteProviderError(error: unknown) {
  if (!(error instanceof Anthropic.APIError)) return;
  const message = String(error.message ?? "");
  if (error.status === 401 || error.status === 403) return pauseAiProvider("Anthropic rejected the API key", 30 * 60_000);
  if (error.status === 402 || /credit balance|billing/i.test(message)) return pauseAiProvider("Anthropic account is out of credit", 30 * 60_000);
  if (error.status === 404) return pauseAiProvider("The AI model in AI_MODEL_TEXT / AI_MODEL_VISION is not available to this account", 30 * 60_000);
  if (error.status === 429 || error.status === 529) return pauseAiProvider("Anthropic is busy or the rate limit was reached", 2 * 60_000);
}

/**
 * One short request that must come back as JSON matching `schema`. Low effort: these are small
 * classification and extraction jobs, and the patient is often waiting on WhatsApp.
 */
export async function claudeJson(call: JsonCall): Promise<JsonResult> {
  const model = call.job === "report" ? AI_REPORT_MODEL() : hasFile(call) ? AI_VISION_MODEL() : AI_TEXT_MODEL();
  // Server-side fallbacks retry a policy decline on another model; Haiku has none, so it is sent only for the larger models.
  const fallback = /opus|fable|mythos/.test(model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {};
  try {
    if (testModel) return { data: await testModel(call), inputTokens: 0, outputTokens: 0, model, costUsd: 0 };
    const response = await getClient().beta.messages.create({
      ...fallback,
      model,
      max_tokens: call.maxTokens ?? 1024,
      system: call.system,
      messages: [{ role: "user", content: call.user }],
      output_config: { effort: "low", format: { type: "json_schema", schema: call.schema } },
    });
    if (response.stop_reason === "refusal") throw new Error("ai_refused");
    const text = response.content.find((block) => block.type === "text");
    if (!text || text.type !== "text") throw new Error("ai_empty");
    const inputTokens = response.usage.input_tokens + (response.usage.cache_creation_input_tokens ?? 0) + (response.usage.cache_read_input_tokens ?? 0);
    const outputTokens = response.usage.output_tokens;
    return { data: JSON.parse(text.text), inputTokens, outputTokens, model: response.model ?? model, costUsd: aiCostUsd(response.model ?? model, inputTokens, outputTokens) };
  } catch (error) {
    noteProviderError(error);
    throw error;
  }
}
