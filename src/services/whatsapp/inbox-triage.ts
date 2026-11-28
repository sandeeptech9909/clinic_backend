import { collection, mongoOptions } from "../../db/database.ts";
import { aiStatus, recordAiUsage, refundAiCredits, spendAiCredits } from "../../lib/ai/access.ts";
import { claudeJson } from "../../lib/ai/claude.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";

/**
 * The WhatsApp inbox sorted for the desk: each message a person has to read gets a label, whether
 * it is urgent, and a one-line summary of a long message. Part of the AI add-on; without it the
 * inbox is shown as before. The AI only labels; it never answers the patient.
 */
export const TRIAGE_CATEGORIES = ["urgent", "appointment", "report", "billing", "medical", "complaint", "thanks", "other"] as const;
export type TriageCategory = (typeof TRIAGE_CATEGORIES)[number];
export type Triage = { category: TriageCategory; urgent: boolean; summary: string | null; by: "ai" | "bot" };

/** At most this many inbox messages per patient per day are sent to the AI. */
export const TRIAGE_PER_PATIENT_PER_DAY = 10;

const SYSTEM = `You help the front desk of a small clinic in India read WhatsApp messages from patients. Messages may be in English, Hindi, Gujarati, Marathi or Hinglish.
Label the message:
- category: urgent (a possible emergency now: chest pain, breathing trouble, heavy bleeding, unconscious, seizure, severe injury, poisoning, suicide), appointment (booking, time, cancel, delay), report (a lab or test report, scan, or result being shared or asked about), billing (fees, payment, refund, receipt), medical (symptoms, medicines or a health question, not an emergency), complaint (unhappy with the clinic or service), thanks (thanks or a greeting only), other.
- urgent: true only for a possible emergency, or a patient who says they are getting worse fast.
- summary: one short English line (at most 15 words) saying what the patient wants, written for the desk. Never give medical advice in it.`;

const SCHEMA = {
  type: "object",
  properties: {
    category: { type: "string", enum: [...TRIAGE_CATEGORIES] },
    urgent: { type: "boolean" },
    summary: { type: "string" },
  },
  required: ["category", "urgent", "summary"],
  additionalProperties: false,
};

type MessageDoc = { _id: string; clinicId: string; to: string | null; direction: string; createdAt: string; triage?: Triage | null };
type CapDoc = { _id: string; count: number; expiresAt: Date };

/** The patient's latest message to this clinic, which the label belongs to. */
async function latestInbound(clinicId: string, phone: string) {
  return collection<MessageDoc>("messages").findOne({ clinicId, to: phone, direction: "in" }, { ...mongoOptions(), sort: { createdAt: -1 } });
}

/** A label the bot already knows (a health question or an emergency it answered): no AI, no credit. */
export async function labelLatestInbound(clinic: ClinicRecord, phone: string, category: TriageCategory, urgent: boolean) {
  if (!aiStatus(clinic.ai).ready) return;
  const row = await latestInbound(clinic.id, phone);
  if (!row || row.triage) return;
  await collection<MessageDoc>("messages").updateOne({ _id: row._id }, { $set: { triage: { category, urgent, summary: null, by: "bot" } } }, mongoOptions());
}

async function takeSlot(clinicId: string, phone: string, now: Date) {
  const id = `triage:${clinicId}:${phone}:${now.toISOString().slice(0, 10)}`;
  try {
    const row = await collection<CapDoc>("ai_front_desk").findOneAndUpdate(
      { _id: id, count: { $lt: TRIAGE_PER_PATIENT_PER_DAY } } as never,
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + 2 * 86_400_000) } } as never,
      { ...mongoOptions(), upsert: true, returnDocument: "after" },
    );
    return Boolean(row);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code: number }).code === 11000) return false;
    throw error;
  }
}

/**
 * Labels the patient's latest message for the desk. Runs only with the AI add-on ready and within
 * the patient's daily cap; a failed call returns its credit and leaves the message unlabelled.
 */
export async function triageLatestInbound(clinic: ClinicRecord, phone: string, text: string, now = new Date()) {
  const clean = text.trim().slice(0, 1000);
  if (clean.length < 2 || !aiStatus(clinic.ai, now).ready) return null;
  const row = await latestInbound(clinic.id, phone);
  if (!row || row.triage) return null;
  if (!(await takeSlot(clinic.id, phone, now))) return null;
  if (!(await spendAiCredits(clinic.id, "inboxTriage", now))) return null;
  try {
    const result = await claudeJson({ system: SYSTEM, user: clean, schema: SCHEMA, maxTokens: 400 });
    const data = result.data as { category?: string; urgent?: boolean; summary?: string };
    const category = TRIAGE_CATEGORIES.find((value) => value === data.category) ?? "other";
    const urgent = category === "urgent" || data.urgent === true;
    // A short message needs no summary; a long one gets the AI's one line.
    const summary = clean.length > 120 && typeof data.summary === "string" ? data.summary.trim().slice(0, 140) || null : null;
    const triage: Triage = { category, urgent, summary, by: "ai" };
    await collection<MessageDoc>("messages").updateOne({ _id: row._id }, { $set: { triage } }, mongoOptions());
    await recordAiUsage({ clinicId: clinic.id, feature: "inboxTriage", outcome: category, inputTokens: result.inputTokens, outputTokens: result.outputTokens, model: result.model, costUsd: result.costUsd });
    return triage;
  } catch {
    await refundAiCredits(clinic.id, "inboxTriage");
    await recordAiUsage({ clinicId: clinic.id, feature: "inboxTriage", outcome: "error", refunded: true });
    return null;
  }
}
