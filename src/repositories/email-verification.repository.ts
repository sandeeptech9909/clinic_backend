import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { collection, mongoOptions } from "../db/database.ts";

const VERIFY_TTL_MS = 15 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;

type VerifyDoc = {
  _id: string;
  staffId: string;
  tokenHash: string;
  codeHash: string;
  expiresAt: string;
  usedAt: string | null;
  delivered?: boolean;
  attempts?: number;
};

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** An owner invited by the platform team gets longer than a self-serve signup to open the link. */
export const INVITE_TTL_MS = 72 * 60 * 60 * 1000;

export async function issueEmailVerification(staffId: string, ttlMs = VERIFY_TTL_MS): Promise<{ token: string; code: string }> {
  const token = randomBytes(32).toString("base64url");
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const now = new Date();
  await collection<VerifyDoc>("email_verifications").updateMany(
    { staffId, usedAt: null },
    { $set: { usedAt: now.toISOString() } },
    mongoOptions(),
  );
  await collection<VerifyDoc>("email_verifications").insertOne(
    {
      _id: crypto.randomUUID(),
      staffId,
      tokenHash: hashToken(token),
      codeHash: hashToken(`${staffId}:${code}`),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
      usedAt: null,
      delivered: false,
      attempts: 0,
    },
    mongoOptions(),
  );
  return { token, code };
}

export async function hasPendingEmailVerification(staffId: string): Promise<boolean> {
  const row = await collection<VerifyDoc>("email_verifications").findOne({ staffId, usedAt: null }, mongoOptions());
  return Boolean(row);
}

/** Login stays open until a verification mail has actually been delivered. */
export async function hasDeliveredPendingVerification(staffId: string): Promise<boolean> {
  const row = await collection<VerifyDoc>("email_verifications").findOne(
    { staffId, usedAt: null, delivered: true },
    mongoOptions(),
  );
  return Boolean(row);
}

export async function markVerificationDelivered(staffId: string) {
  await collection<VerifyDoc>("email_verifications").updateMany(
    { staffId, usedAt: null },
    { $set: { delivered: true } },
    mongoOptions(),
  );
}

export async function consumeEmailVerification(token: string): Promise<string | undefined> {
  const tokenHash = hashToken(token);
  const now = new Date().toISOString();
  const row = await collection<VerifyDoc>("email_verifications").findOne({ tokenHash, usedAt: null }, mongoOptions());
  if (!row) {
    timingSafeEqual(Buffer.from(tokenHash), Buffer.from(tokenHash));
    return undefined;
  }
  if (row.expiresAt < now) return undefined;
  const result = await collection<VerifyDoc>("email_verifications").updateOne(
    { _id: row._id, usedAt: null, expiresAt: { $gte: now } },
    { $set: { usedAt: now } },
    mongoOptions(),
  );
  if (result.modifiedCount !== 1) return undefined;
  return row.staffId;
}

export async function consumeEmailCode(staffId: string, code: string): Promise<"ok" | "wrong" | "expired" | "locked"> {
  const now = new Date().toISOString();
  const row = await collection<VerifyDoc>("email_verifications").findOne({ staffId, usedAt: null }, mongoOptions());
  const codeHash = hashToken(`${staffId}:${code}`);
  if (!row || !row.codeHash) {
    hashesMatch(codeHash, codeHash);
    return "wrong";
  }
  if (row.expiresAt < now) return "expired";
  if ((row.attempts ?? 0) >= MAX_CODE_ATTEMPTS) return "locked";
  if (!hashesMatch(row.codeHash, codeHash)) {
    await collection<VerifyDoc>("email_verifications").updateOne(
      { _id: row._id, usedAt: null },
      { $inc: { attempts: 1 } },
      mongoOptions(),
    );
    return (row.attempts ?? 0) + 1 >= MAX_CODE_ATTEMPTS ? "locked" : "wrong";
  }
  const result = await collection<VerifyDoc>("email_verifications").updateOne(
    { _id: row._id, usedAt: null, expiresAt: { $gte: now } },
    { $set: { usedAt: now } },
    mongoOptions(),
  );
  return result.modifiedCount === 1 ? "ok" : "wrong";
}

function hashesMatch(leftHex: string, rightHex: string) {
  const left = Buffer.from(leftHex);
  const right = Buffer.from(rightHex);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
