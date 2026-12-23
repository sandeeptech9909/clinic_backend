import { createHmac, randomInt } from "node:crypto";
import { collection, isDuplicateKey, mongoOptions } from "../../db/database.ts";
import { safeEqual } from "../../lib/crypto.ts";
import { AppError } from "../../lib/errors.ts";

const CODE_MS = 10 * 60_000;
const RESEND_MS = 30_000;
const MAX_TRIES = 5;

type CodeDoc = { _id: string; codeHash: string; expiresAt: string; tries: number; sentAt: string };

const rows = () => collection<CodeDoc>("booking_otps");
const keyOf = (email: string) => `demo:${email}`;
const hash = (code: string, key: string) =>
  createHmac("sha256", `demo-code:${process.env.SESSION_SECRET ?? "local-only"}`).update(`${key}:${code}`).digest("base64url");

/** A fresh 6-digit code for this email; refused when one was sent seconds ago. Only the newest one works. */
export async function newDemoCode(email: string) {
  const key = keyOf(email);
  const code = String(randomInt(100000, 1000000));
  const now = Date.now();
  try {
    // One statement: two requests at once cannot both send. The loser finds no old row and hits the _id.
    await rows().updateOne(
      { _id: key, sentAt: { $lt: new Date(now - RESEND_MS).toISOString() } },
      { $set: { codeHash: hash(code, key), expiresAt: new Date(now + CODE_MS).toISOString(), tries: 0, sentAt: new Date(now).toISOString() } },
      { upsert: true, ...mongoOptions() },
    );
  } catch (error) {
    if (isDuplicateKey(error)) throw new AppError(429, "A code was just sent. Please wait a few seconds before asking again.");
    throw error;
  }
  return code;
}

/** Passes only for the right code. Each check uses up a try first, so many guesses at once still get five. */
export async function checkDemoCode(email: string, input: string) {
  const key = keyOf(email);
  const row = await rows().findOneAndUpdate(
    { _id: key, expiresAt: { $gt: new Date().toISOString() }, tries: { $lt: MAX_TRIES } },
    { $inc: { tries: 1 } },
    { returnDocument: "after", ...mongoOptions() },
  );
  if (!row) throw new AppError(400, "This code no longer works. Please ask for a new one.", "code_expired");
  if (!safeEqual(hash(input.replace(/\D/g, ""), key), row.codeHash)) {
    const left = MAX_TRIES - row.tries;
    throw new AppError(400, left > 0 ? `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong codes. Please ask for a new one.", "code_wrong");
  }
  await rows().updateOne({ _id: key }, { $set: { tries: 0 } }, mongoOptions());
}

/** After a booking the code is spent; the row stays for its last seconds so a new code is not mailed at once. */
export async function demoCodeUsed(email: string) {
  await rows().updateOne({ _id: keyOf(email) }, { $set: { expiresAt: new Date(0).toISOString() } }, mongoOptions());
}

export async function dropDemoCode(email: string) {
  await rows().deleteOne({ _id: keyOf(email) }, mongoOptions());
}
