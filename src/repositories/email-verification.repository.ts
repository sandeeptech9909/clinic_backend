import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { collection, mongoOptions } from "../db/database.ts";

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;

type VerifyDoc = {
  _id: string;
  staffId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
};

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function issueEmailVerification(staffId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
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
      expiresAt: new Date(now.getTime() + VERIFY_TTL_MS).toISOString(),
      usedAt: null,
    },
    mongoOptions(),
  );
  return token;
}

export async function hasPendingEmailVerification(staffId: string): Promise<boolean> {
  const row = await collection<VerifyDoc>("email_verifications").findOne({ staffId, usedAt: null }, mongoOptions());
  return Boolean(row);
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
