import { createHmac, timingSafeEqual } from "node:crypto";

/** Constant-time string comparison that tolerates different lengths. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Verify an HMAC-SHA256 hex signature of the raw request body, as Razorpay sends it. */
export function verifyHexSignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header) return false;
  return safeEqual(header, createHmac("sha256", secret).update(rawBody).digest("hex"));
}

/** Verify a Meta `X-Hub-Signature-256` header (`sha256=<hex>`) against the raw request body. */
export function verifyMetaSignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return safeEqual(header.slice("sha256=".length), expected);
}
