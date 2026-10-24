import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { collection, mongoOptions } from "../db/database.ts";

const RESET_TTL_MS = 60 * 60 * 1000;

type ResetDoc = {
  _id: string;
  staffId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
};

export function hashResetToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function issuePasswordReset(staffId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  await collection<ResetDoc>("password_resets").updateMany(
    { staffId, usedAt: null },
    { $set: { usedAt: now.toISOString() } },
    mongoOptions(),
  );
  await collection<ResetDoc>("password_resets").insertOne(
    {
      _id: crypto.randomUUID(),
      staffId,
      tokenHash: hashResetToken(token),
      expiresAt: new Date(now.getTime() + RESET_TTL_MS).toISOString(),
      usedAt: null,
    },
    mongoOptions(),
  );
  return token;
}

export async function consumePasswordReset(token: string): Promise<string | undefined> {
  const tokenHash = hashResetToken(token);
  const now = new Date().toISOString();
  const row = await collection<ResetDoc>("password_resets").findOne({ tokenHash, usedAt: null }, mongoOptions());
  if (!row) {
    timingSafeEqual(Buffer.from(tokenHash), Buffer.from(tokenHash));
    return undefined;
  }
  if (row.expiresAt < now) return undefined;
  const result = await collection<ResetDoc>("password_resets").updateOne(
    { _id: row._id, usedAt: null, expiresAt: { $gte: now } },
    { $set: { usedAt: now } },
    mongoOptions(),
  );
  if (result.modifiedCount !== 1) return undefined;
  return row.staffId;
}
