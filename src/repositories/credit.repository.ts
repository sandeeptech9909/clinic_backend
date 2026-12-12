import { collection, mongoOptions, transaction } from "../db/database.ts";

/**
 * WhatsApp credits live on the clinic document so a charge is one atomic update.
 * `month` is the clinic's current calendar month (YYYY-MM); `used` resets when it changes.
 * `extra` is bought or granted credits, used only after the monthly allowance.
 */
export type CreditState = {
  month: string | null;
  used: number;
  extra: number;
  extraUsed: number;
  /** Messages not sent this month because no credit was left. */
  blocked: number;
  /** Months the low-credit and no-credit alerts already went out, so each fires once. */
  warnedLow: string | null;
  warnedEmpty: string | null;
};

export type CreditLedgerEntry = {
  id: string;
  clinicId: string;
  kind: "purchase" | "grant" | "adjust";
  credits: number;
  amountInr: number | null;
  note: string | null;
  by: string;
  createdAt: string;
};

type ClinicCreditsDoc = { _id: string; credits?: Partial<CreditState> };
type LedgerDoc = Omit<CreditLedgerEntry, "id"> & { _id: string };

const EMPTY: CreditState = { month: null, used: 0, extra: 0, extraUsed: 0, blocked: 0, warnedLow: null, warnedEmpty: null };

export async function readCredits(clinicId: string): Promise<CreditState> {
  const row = await collection<ClinicCreditsDoc>("clinics").findOne(
    { _id: clinicId },
    { ...mongoOptions(), projection: { credits: 1 } },
  );
  return { ...EMPTY, ...row?.credits };
}

/** The same state as seen in `month`: a new month starts with nothing used. */
export function creditsForMonth(state: CreditState, month: string): CreditState {
  if (state.month === month) return state;
  return { ...state, month, used: 0, extraUsed: 0, blocked: 0 };
}

/** Starts a new month on the stored row. Safe to race: only the first writer for a month matches. */
async function rollMonth(clinicId: string, month: string) {
  await collection<ClinicCreditsDoc>("clinics").updateOne(
    { _id: clinicId, "credits.month": { $ne: month } },
    { $set: { "credits.month": month, "credits.used": 0, "credits.extraUsed": 0, "credits.blocked": 0 } },
    mongoOptions(),
  );
}

/**
 * Takes one credit for a sent message: the monthly allowance first, then bought credits.
 * Returns where it came from, or "over" when nothing was left (the message had already gone out).
 */
export async function chargeCredit(
  clinicId: string,
  month: string,
  allowance: number,
  cost = 1,
): Promise<"plan" | "extra" | "over"> {
  const clinics = collection<ClinicCreditsDoc>("clinics");
  await rollMonth(clinicId, month);
  const plan = await clinics.updateOne(
    { _id: clinicId, "credits.month": month, "credits.used": { $lte: allowance - cost } },
    { $inc: { "credits.used": cost } },
    mongoOptions(),
  );
  if (plan.modifiedCount === 1) return "plan";
  const extra = await clinics.updateOne(
    { _id: clinicId, "credits.extra": { $gte: cost } },
    { $inc: { "credits.extra": -cost, "credits.extraUsed": cost } },
    mongoOptions(),
  );
  if (extra.modifiedCount === 1) return "extra";
  // Split across what is left (or overshoot), so the clinic's screen matches what was sent.
  await clinics.updateOne({ _id: clinicId }, { $inc: { "credits.used": cost } }, mongoOptions());
  return "over";
}

export async function recordBlocked(clinicId: string, month: string) {
  await rollMonth(clinicId, month);
  await collection<ClinicCreditsDoc>("clinics").updateOne(
    { _id: clinicId },
    { $inc: { "credits.blocked": 1 } },
    mongoOptions(),
  );
}

/** Marks an alert as sent for this month. True only for the caller that set it. */
export async function claimCreditAlert(clinicId: string, alert: "warnedLow" | "warnedEmpty", month: string) {
  const result = await collection<ClinicCreditsDoc>("clinics").updateOne(
    { _id: clinicId, [`credits.${alert}`]: { $ne: month } },
    { $set: { [`credits.${alert}`]: month } },
    mongoOptions(),
  );
  return result.modifiedCount === 1;
}

/** Adds (or, for a correction, removes) bought credits and writes the ledger line in one step. */
export async function addCredits(input: {
  clinicId: string;
  credits: number;
  kind: CreditLedgerEntry["kind"];
  amountInr?: number | null;
  note?: string | null;
  by: string;
}): Promise<boolean> {
  // Balance and ledger line together: a failed ledger write must not leave credits with no record.
  // Already inside a transaction (a caller's)? Join it instead of starting a second one.
  const work = () => addCreditsNow(input);
  return mongoOptions().session ? work() : transaction(work);
}

async function addCreditsNow(input: Parameters<typeof addCredits>[0]) {
  const clinics = collection<ClinicCreditsDoc>("clinics");
  // A negative correction may not take the balance below zero.
  const filter = input.credits < 0 ? { _id: input.clinicId, "credits.extra": { $gte: -input.credits } } : { _id: input.clinicId };
  const result = await clinics.updateOne(filter, { $inc: { "credits.extra": input.credits } }, mongoOptions());
  if (result.matchedCount === 0) return false;
  await collection<LedgerDoc>("credit_ledger").insertOne(
    {
      _id: crypto.randomUUID(),
      clinicId: input.clinicId,
      kind: input.kind,
      credits: input.credits,
      amountInr: input.amountInr ?? null,
      note: input.note ?? null,
      by: input.by,
      createdAt: new Date().toISOString(),
    },
    mongoOptions(),
  );
  return true;
}

export async function listCreditLedger(clinicId: string, limit = 20): Promise<CreditLedgerEntry[]> {
  const rows = await collection<LedgerDoc>("credit_ledger")
    .find({ clinicId }, mongoOptions())
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray();
  return rows.map(({ _id, ...row }) => ({ id: _id, ...row }));
}

/** Sent template messages this month, by template, for the usage breakdown. */
export async function countSentByTemplate(clinicId: string, sinceIso: string) {
  const rows = await collection<{ _id: string; clinicId: string; direction: string; template: string | null; status: string; createdAt: string }>(
    "messages",
  )
    .aggregate<{ _id: string; count: number }>(
      [
        {
          $match: {
            clinicId,
            direction: "out",
            template: { $type: "string" },
            status: { $in: ["sent", "delivered", "read"] },
            createdAt: { $gte: sinceIso },
          },
        },
        { $group: { _id: "$template", count: { $sum: 1 } } },
      ],
      mongoOptions(),
    )
    .toArray();
  return Object.fromEntries(rows.map((row) => [row._id, row.count])) as Record<string, number>;
}
