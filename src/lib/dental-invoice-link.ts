import { createHmac } from "node:crypto";
import { safeEqual } from "./crypto.ts";

const LIFETIME_MS = 120 * 24 * 60 * 60 * 1000;

function sign(body: string, secret: string) {
  return createHmac("sha256", `dental-invoice:${secret}`).update(body).digest("base64url");
}

/** An unguessable, expiring link to a dental lab's invoice PDF, for the clinic's WhatsApp or email. */
export function signDentalInvoiceToken(invoiceId: string, secret: string, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ i: invoiceId, e: now + LIFETIME_MS })).toString("base64url");
  return `${body}.${sign(body, secret)}`;
}

export function readDentalInvoiceToken(token: string, secret: string, now = Date.now()): string | null {
  const [body, signature] = token.split(".");
  if (!body || !signature || !safeEqual(signature, sign(body, secret))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { i?: string; e?: number };
    return payload.i && payload.e && payload.e > now ? payload.i : null;
  } catch {
    return null;
  }
}
