import { createHmac } from "node:crypto";
import { safeEqual } from "./crypto.ts";

const LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

function sign(body: string, secret: string) {
  // Its own key, so a prescription or session token can never open a report.
  return createHmac("sha256", `lab-report:${secret}`).update(body).digest("base64url");
}

/** An unguessable link that expires, so a patient opens their own report without a login. */
export function signLabReportToken(reportId: string, secret: string, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ r: reportId, e: now + LIFETIME_MS })).toString("base64url");
  return `${body}.${sign(body, secret)}`;
}

export function readLabReportToken(token: string, secret: string, now = Date.now()): string | null {
  const [body, signature] = token.split(".");
  if (!body || !signature || !safeEqual(signature, sign(body, secret))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { r?: string; e?: number };
    return payload.r && payload.e && payload.e > now ? payload.r : null;
  } catch {
    return null;
  }
}
