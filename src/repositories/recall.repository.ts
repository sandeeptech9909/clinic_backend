import { collection, mongoOptions } from "../db/database.ts";

/**
 * Every message that asks a patient to come back, kept so the owner can see what worked: who was
 * asked, why, and (worked out at report time) whether they came back and what the visit was worth.
 */
export const RECALL_KINDS = ["followup", "followup2", "noshow", "refill", "chronic", "care", "ask_back"] as const;
export type RecallKind = (typeof RECALL_KINDS)[number];

export type RecallLog = { _id: string; clinicId: string; patientId: string | null; phone: string; kind: RecallKind; visitId: string | null; sentAt: string };

export async function logRecall(input: { clinicId: string; patientId: string | null; phone: string; kind: RecallKind; visitId?: string | null; at?: Date }) {
  await collection<RecallLog>("recall_log").insertOne(
    {
      _id: crypto.randomUUID(),
      clinicId: input.clinicId,
      patientId: input.patientId,
      phone: input.phone,
      kind: input.kind,
      visitId: input.visitId ?? null,
      sentAt: (input.at ?? new Date()).toISOString(),
    },
    mongoOptions(),
  );
}

export async function listRecalls(clinicId: string, fromIso: string, toIso: string) {
  return collection<RecallLog>("recall_log").find({ clinicId, sentAt: { $gte: fromIso, $lte: toIso } }, mongoOptions()).sort({ sentAt: -1 }).limit(5000).toArray();
}

// --- Dose answers ("Taken" / "Missed dose" on the medicine reminder) ------------------------------

export type DoseAnswer = { _id: string; clinicId: string; visitId: string; patientId: string; phone: string; slot: string; taken: boolean; at: string };

export async function recordDoseAnswer(input: Omit<DoseAnswer, "_id" | "at">, at = new Date()) {
  // One answer per dose: a second tap on the same reminder replaces the first.
  await collection<DoseAnswer>("dose_answers").updateOne(
    { _id: `${input.visitId}:${input.slot}` },
    { $set: { ...input, at: at.toISOString() } },
    { ...mongoOptions(), upsert: true },
  );
}

export async function listDoseAnswers(clinicId: string, filter: { patientId?: string; since: string }) {
  return collection<DoseAnswer>("dose_answers")
    .find({ clinicId, ...(filter.patientId ? { patientId: filter.patientId } : {}), at: { $gte: filter.since } }, mongoOptions())
    .sort({ at: -1 })
    .limit(2000)
    .toArray();
}
