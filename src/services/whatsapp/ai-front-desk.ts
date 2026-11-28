import { collection, mongoOptions } from "../../db/database.ts";
import { aiStatus, recordAiUsage, refundAiCredits, spendAiCredits } from "../../lib/ai/access.ts";
import { claudeJson } from "../../lib/ai/claude.ts";
import type { BotLanguage } from "../../lib/bot-i18n.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";

/**
 * The WhatsApp front desk's AI step: it only works out what a free-text message wants. It never
 * writes the answer; the bot replies with its own fixed messages and the clinic's own data, so the
 * patient gets no medical advice and no long chat, and the AI bill stays small.
 */
export const FRONT_DESK_INTENTS = ["book", "status", "cancel", "change", "timings", "fees", "location", "medical", "emergency", "greeting", "other"] as const;
export type FrontDeskIntent = (typeof FRONT_DESK_INTENTS)[number];

/** AI looks at no more than this many messages per patient per day; after that the bot stays quiet. */
export const AI_MESSAGES_PER_PATIENT_PER_DAY = 6;

const SYSTEM = `You sort WhatsApp messages that patients send to a small clinic in India. Messages may be in English, Hindi, Gujarati, Marathi, Hinglish or another Indian language, typed in any script.
Pick the one intent the message is mainly about:
- book: wants an appointment, a token, or to see the doctor
- status: asks about their booked visit, token number, turn, or waiting time
- cancel: wants to cancel a booked visit
- change: wants to move a booked visit to another day or time
- timings: asks when the clinic or doctor is open
- fees: asks about consultation fees or charges
- location: asks for the address, directions or map
- medical: describes symptoms, asks about a disease, medicine, dose, test result or what to do for a health problem
- emergency: a possible emergency now, such as chest pain, trouble breathing, heavy bleeding, unconscious, seizure, severe injury, suicide or poisoning
- greeting: only a greeting or thanks with no request
- other: anything else, including chit-chat, jokes, spam, politics, unrelated questions
Reply with the intent only.`;

const SCHEMA = {
  type: "object",
  properties: { intent: { type: "string", enum: [...FRONT_DESK_INTENTS] } },
  required: ["intent"],
  additionalProperties: false,
};

type LimitDoc = { _id: string; clinicId: string; count: number; sent: Record<string, string>; expiresAt: Date };

const dayKey = (clinic: ClinicRecord, phone: string, now: Date) => `${clinic.id}:${phone}:${now.toISOString().slice(0, 10)}`;

/** Counts one AI look at this patient's message today; false once the daily cap is reached. */
async function takeDailySlot(clinic: ClinicRecord, phone: string, now: Date) {
  const id = dayKey(clinic, phone, now);
  const result = await collection<LimitDoc>("ai_front_desk").findOneAndUpdate(
    { _id: id, count: { $lt: AI_MESSAGES_PER_PATIENT_PER_DAY } } as never,
    { $inc: { count: 1 }, $setOnInsert: { clinicId: clinic.id, sent: {}, expiresAt: new Date(now.getTime() + 2 * 86_400_000) } } as never,
    { ...mongoOptions(), upsert: true, returnDocument: "after" },
  ).catch((error: unknown) => {
    // A full day's count makes the upsert collide with the existing row: that is the cap.
    if (error && typeof error === "object" && "code" in error && (error as { code: number }).code === 11000) return null;
    throw error;
  });
  return Boolean(result);
}

/**
 * The same kind of reply (the "please book" note, the greeting menu) goes to a patient at most once
 * a day, so a patient who keeps writing does not get the same message again and again.
 */
export async function firstTimeToday(clinic: ClinicRecord, phone: string, kind: string, now = new Date()) {
  const result = await collection<LimitDoc>("ai_front_desk").updateOne(
    { _id: dayKey(clinic, phone, now), [`sent.${kind}`]: { $exists: false } } as never,
    { $set: { [`sent.${kind}`]: now.toISOString() } } as never,
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}

/**
 * What the message wants; "capped" once this patient's daily cap is used up; or null when AI is not
 * used (the add-on is off, ended or out of credits, or the call failed and its credits came back).
 */
export async function classifyPatientMessage(clinic: ClinicRecord, phone: string, text: string, now = new Date()): Promise<FrontDeskIntent | "capped" | null> {
  const clean = text.trim().slice(0, 600);
  if (clean.length < 2 || !aiStatus(clinic.ai, now).ready) return null;
  // Past today's cap the bot goes quiet for this patient instead of answering every message.
  if (!(await takeDailySlot(clinic, phone, now))) return "capped";
  if (!(await spendAiCredits(clinic.id, "frontDesk", now))) return null;
  try {
    const result = await claudeJson({ system: SYSTEM, user: clean, schema: SCHEMA, maxTokens: 256 });
    const intent = (result.data as { intent?: string }).intent;
    const known = FRONT_DESK_INTENTS.find((value) => value === intent) ?? "other";
    await recordAiUsage({ clinicId: clinic.id, feature: "frontDesk", outcome: known, inputTokens: result.inputTokens, outputTokens: result.outputTokens, model: result.model, costUsd: result.costUsd });
    return known;
  } catch {
    await refundAiCredits(clinic.id, "frontDesk");
    await recordAiUsage({ clinicId: clinic.id, feature: "frontDesk", outcome: "error", refunded: true });
    return null;
  }
}

/** The fixed answers. AI chooses which; it never writes them. */
export function frontDeskText(lang: BotLanguage) {
  if (lang === "hi") {
    return {
      medical: "Hum WhatsApp par dawai ya ilaaj ki salah nahi dete. Doctor aapko dekh kar sahi salah denge, isliye appointment book kar lijiye.",
      emergency: (phone: string) =>
        `⚠️ Agar yeh emergency hai to abhi 108 par call karein ya sabse paas ke hospital jaayein.${phone ? `\nClinic ka number: ${phone}` : ""}`,
    };
  }
  return {
    medical: "We do not give medical advice on WhatsApp. The doctor will advise you properly after seeing you, so please book an appointment.",
    emergency: (phone: string) => `⚠️ If this is an emergency, call 108 now or go to the nearest hospital.${phone ? `\nClinic phone: ${phone}` : ""}`,
  };
}
