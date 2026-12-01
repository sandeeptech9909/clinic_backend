import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const prefix = "ct-sealed-v1:";
const testKey = randomBytes(32);
type Field = "razorpayKeySecret" | "razorpayWebhookSecret";

function localKey() {
  const dir = fileURLToPath(new URL("../../data/", import.meta.url));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "merchant-encryption.key");
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // Publish a fully written key. Parallel development processes keep the same winning file.
  const temp = join(dir, "merchant-key-" + randomBytes(12).toString("hex"));
  writeFileSync(temp, randomBytes(32).toString("base64"), { flag: "wx", mode: 0o600 });
  try {
    linkSync(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally { unlinkSync(temp); }
  return readFileSync(path, "utf8");
}

function keys() {
  const configured = process.env.MERCHANT_ENCRYPTION_KEY;
  if (configured && configured.length < 32) throw new Error("MERCHANT_ENCRYPTION_KEY requires at least 32 characters");
  const candidates = [configured, process.env.SESSION_SECRET, process.env.MERCHANT_PREVIOUS_ENCRYPTION_KEY]
    .filter((value): value is string => Boolean(value && value.length >= 32));
  if (!candidates.length) {
    if (process.env.NODE_ENV === "production") throw new Error("Missing merchant encryption key");
    if (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === "test") return [testKey];
    candidates.push(localKey());
  }
  return [...new Set(candidates)].map(value => Buffer.from(hkdfSync("sha256", value, "", "ClinicTurn merchant credentials v1", 32)));
}

export function sealMerchantSecret(id: string, field: Field, value: string | null) {
  if (!value) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys()[0], iv);
  cipher.setAAD(Buffer.from(JSON.stringify([id, field])));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return prefix + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function readMerchantSecret(id: string, field: Field, value?: string | null) {
  if (!value?.startsWith(prefix)) return value?.trim() || null;
  const data = Buffer.from(value.slice(prefix.length), "base64url");
  for (const key of keys()) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      decipher.setAAD(Buffer.from(JSON.stringify([id, field])));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
    } catch { /* Try the previous key during a rotation. */ }
  }
  throw new Error("Merchant credential could not be decrypted");
}
