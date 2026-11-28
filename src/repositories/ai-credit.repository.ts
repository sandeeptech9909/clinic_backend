import { collection, mongoOptions } from "../db/database.ts";

/**
 * AI credits in and out of a clinic's balance, other than use: bought online, added or taken back by
 * ClinicTurn, the subscription date changed. Each change is one line, so the owner and the admin
 * can see where the balance came from.
 */
export type AiLedgerEntry = {
  id: string;
  clinicId: string;
  kind: "purchase" | "grant" | "deduct" | "validity";
  credits: number;
  amountInr: number | null;
  activeUntil: string | null;
  note: string | null;
  by: string;
  createdAt: string;
};
type LedgerDoc = Omit<AiLedgerEntry, "id"> & { _id: string };
type ClinicAiDoc = { _id: string; ai?: { enabled?: boolean; activeUntil?: string | null; credits?: number }; aiAlert?: "low" | "empty" | null };

/**
 * Changes the balance and the subscription end in one atomic write. A deduction never takes the
 * balance below zero; `validDays` only ever moves the end date later (from today or the current
 * end, whichever is later); `activeUntil` sets it exactly (admin). Topping up clears the low-credit
 * alert so the next dip warns again.
 */
export async function changeAiBalance(input: {
  clinicId: string;
  kind: AiLedgerEntry["kind"];
  credits: number;
  validDays?: number;
  activeUntil?: string | null;
  enable?: boolean;
  amountInr?: number | null;
  note?: string | null;
  by: string;
}) {
  const now = new Date();
  const set: Record<string, unknown> = {
    "ai.credits": { $max: [0, { $add: [{ $ifNull: ["$ai.credits", 0] }, Math.round(input.credits)] }] },
  };
  if (input.activeUntil !== undefined) {
    set["ai.activeUntil"] = input.activeUntil;
    if (input.activeUntil === null) set["ai.enabled"] = false;
  } else if (input.validDays) {
    const fromToday = new Date(now.getTime() + input.validDays * 86_400_000).toISOString();
    const fromEnd = { $dateToString: { date: { $add: [{ $toDate: "$ai.activeUntil" }, input.validDays * 86_400_000] }, format: "%Y-%m-%dT%H:%M:%S.%LZ" } };
    // A live subscription is extended from its end; an ended or missing one starts from today.
    set["ai.activeUntil"] = { $cond: [{ $gt: [{ $ifNull: ["$ai.activeUntil", ""] }, now.toISOString()] }, fromEnd, fromToday] };
  }
  if (input.enable) set["ai.enabled"] = true;
  if (input.credits > 0) set.aiAlert = null;
  const after = await collection<ClinicAiDoc>("clinics").findOneAndUpdate({ _id: input.clinicId } as never, [{ $set: set }] as never, {
    ...mongoOptions(),
    returnDocument: "after",
  });
  if (!after) return null;
  await collection<LedgerDoc>("ai_credit_ledger").insertOne(
    {
      _id: crypto.randomUUID(),
      clinicId: input.clinicId,
      kind: input.kind,
      credits: Math.round(input.credits),
      amountInr: input.amountInr ?? null,
      activeUntil: after.ai?.activeUntil ?? null,
      note: input.note?.trim().slice(0, 200) || null,
      by: input.by.slice(0, 80),
      createdAt: now.toISOString(),
    },
    mongoOptions(),
  );
  return after.ai ?? null;
}

export async function listAiLedger(clinicId: string, limit = 15): Promise<AiLedgerEntry[]> {
  const rows = await collection<LedgerDoc>("ai_credit_ledger").find({ clinicId }, mongoOptions()).sort({ createdAt: -1 }).limit(limit).toArray();
  return rows.map(({ _id, ...row }) => ({ id: _id, ...row }));
}

/** Marks the low or empty alert as sent; true only for the caller that set it, so it goes once. */
export async function claimAiAlert(clinicId: string, level: "low" | "empty") {
  const result = await collection<ClinicAiDoc>("clinics").updateOne({ _id: clinicId, aiAlert: { $ne: level } } as never, { $set: { aiAlert: level } } as never, mongoOptions());
  return result.modifiedCount > 0;
}
