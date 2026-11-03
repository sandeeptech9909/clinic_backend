import { createHmac } from "node:crypto";
import { safeEqual } from "./crypto.ts";

const LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

function sign(body: string, secret: string) {
  // Separate from session tokens, so one can never stand in for the other.
  return createHmac("sha256", `rx:${secret}`).update(body).digest("base64url");
}

/** An unguessable, expiring link that lets a patient open their own prescription without a login. */
export function signRxToken(appointmentId: string, secret: string, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ a: appointmentId, e: now + LIFETIME_MS })).toString("base64url");
  return `${body}.${sign(body, secret)}`;
}

export function readRxToken(token: string, secret: string, now = Date.now()): string | null {
  const [body, signature] = token.split(".");
  if (!body || !signature || !safeEqual(signature, sign(body, secret))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { a?: string; e?: number };
    return payload.a && payload.e && payload.e > now ? payload.a : null;
  } catch {
    return null;
  }
}

/** Longest course on a prescription, in days. Null when no line says how long. */
export function longestCourseDays(durations: string[]): number | null {
  let longest: number | null = null;
  for (const duration of durations) {
    const match = duration.toLowerCase().match(/(\d{1,3})\s*(day|din|दिन|દિવસ|week|hafte|hafta|हफ्त|सप्ताह|અઠવાડિ|month|mahin|महीन|મહિન)/);
    if (!match) continue;
    const unit = match[2] ?? "";
    const perUnit = /week|haft|हफ्त|सप्ताह|અઠવાડિ/.test(unit) ? 7 : /month|mahin|महीन|મહિન/.test(unit) ? 30 : 1;
    const days = Number(match[1]) * perUnit;
    if (longest === null || days > longest) longest = days;
  }
  return longest;
}
