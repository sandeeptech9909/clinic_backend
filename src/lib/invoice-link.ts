import { createHmac } from "node:crypto";
import { safeEqual } from "./crypto.ts";

const LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

function sign(body: string, secret: string) {
  return createHmac("sha256", `invoice:${secret}`).update(body).digest("base64url");
}

/** Unguessable, expiring link so a patient can open their receipt without logging in. */
export function signInvoiceToken(appointmentId: string, secret: string, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ a: appointmentId, e: now + LIFETIME_MS })).toString("base64url");
  return `${body}.${sign(body, secret)}`;
}

export function readInvoiceToken(token: string, secret: string, now = Date.now()): string | null {
  const [body, signature] = token.split(".");
  if (!body || !signature || !safeEqual(signature, sign(body, secret))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { a?: string; e?: number };
    return payload.a && payload.e && payload.e > now ? payload.a : null;
  } catch {
    return null;
  }
}
