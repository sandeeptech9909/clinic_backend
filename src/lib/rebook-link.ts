import { createHmac } from "node:crypto";
import { safeEqual } from "./crypto.ts";

/**
 * A signed, expiring key in a "book your new day" link: which clinic, which WhatsApp number, and
 * which patient on it. The booking page then shows that number's family by name (the number
 * itself stays masked) instead of asking for every detail again.
 */
const LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

export type RebookKey = { clinicId: string; phone: string; patientId: string | null };

function secret() {
  return process.env.SESSION_SECRET?.trim() || "";
}

function sign(body: string, key: string) {
  // Its own key, so a session, prescription or report token can never pass for this one.
  return createHmac("sha256", `rebook:${key}`).update(body).digest("base64url");
}

export function signRebookToken(input: RebookKey, now = Date.now()): string | null {
  const key = secret();
  if (!key) return null;
  const body = Buffer.from(JSON.stringify({ c: input.clinicId, ph: input.phone, p: input.patientId, e: now + LIFETIME_MS })).toString("base64url");
  return `${body}.${sign(body, key)}`;
}

export function readRebookToken(token: string | null | undefined, now = Date.now()): RebookKey | null {
  const key = secret();
  const [body, signature] = (token ?? "").split(".");
  if (!key || !body || !signature || !safeEqual(signature, sign(body, key))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { c?: string; ph?: string; p?: string | null; e?: number };
    if (!payload.c || !payload.ph || !payload.e || payload.e <= now) return null;
    return { clinicId: payload.c, phone: payload.ph, patientId: payload.p ?? null };
  } catch {
    return null;
  }
}

/** The key in a "change date or time" link: one visit, and the number it was sent to. */
export type VisitChangeKey = { clinicId: string; appointmentId: string; phone: string };

function signChange(body: string, key: string) {
  return createHmac("sha256", `visit-change:${key}`).update(body).digest("base64url");
}

export function signVisitChangeToken(input: VisitChangeKey, now = Date.now()): string | null {
  const key = secret();
  if (!key) return null;
  const body = Buffer.from(JSON.stringify({ c: input.clinicId, a: input.appointmentId, ph: input.phone, e: now + LIFETIME_MS })).toString("base64url");
  return `${body}.${signChange(body, key)}`;
}

export function readVisitChangeToken(token: string | null | undefined, now = Date.now()): VisitChangeKey | null {
  const key = secret();
  const [body, signature] = (token ?? "").split(".");
  if (!key || !body || !signature || !safeEqual(signature, signChange(body, key))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { c?: string; a?: string; ph?: string; e?: number };
    if (!payload.c || !payload.a || !payload.ph || !payload.e || payload.e <= now) return null;
    return { clinicId: payload.c, appointmentId: payload.a, phone: payload.ph };
  } catch {
    return null;
  }
}

const PROOF_MS = 30 * 60 * 1000;

/** Proof that a booking page checked a WhatsApp number with a code, for 30 minutes. */
export type PhoneProof = { clinicId: string; phone: string };

function signPhoneBody(body: string, key: string) {
  return createHmac("sha256", `phone-proof:${key}`).update(body).digest("base64url");
}

export function signPhoneProof(input: PhoneProof, now = Date.now()): string {
  const key = secret() || "local-only";
  const body = Buffer.from(JSON.stringify({ c: input.clinicId, ph: input.phone, e: now + PROOF_MS })).toString("base64url");
  return `${body}.${signPhoneBody(body, key)}`;
}

export function readPhoneProof(token: string | null | undefined, now = Date.now()): PhoneProof | null {
  const key = secret() || "local-only";
  const [body, signature] = (token ?? "").split(".");
  if (!body || !signature || !safeEqual(signature, signPhoneBody(body, key))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { c?: string; ph?: string; e?: number };
    if (!payload.c || !payload.ph || !payload.e || payload.e <= now) return null;
    return { clinicId: payload.c, phone: payload.ph };
  } catch {
    return null;
  }
}

/**
 * Proof that a booking page checked an email address with a code, for 30 minutes. The web
 * booking code goes by email, so it needs no WhatsApp template.
 */
export type EmailProof = { clinicId: string; email: string };

function signEmailBody(body: string, key: string) {
  return createHmac("sha256", `email-proof:${key}`).update(body).digest("base64url");
}

export function signEmailProof(input: EmailProof, now = Date.now()): string {
  const key = secret() || "local-only";
  const body = Buffer.from(JSON.stringify({ c: input.clinicId, em: input.email, e: now + PROOF_MS })).toString("base64url");
  return `${body}.${signEmailBody(body, key)}`;
}

export function readEmailProof(token: string | null | undefined, now = Date.now()): EmailProof | null {
  const key = secret() || "local-only";
  const [body, signature] = (token ?? "").split(".");
  if (!body || !signature || !safeEqual(signature, signEmailBody(body, key))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { c?: string; em?: string; e?: number };
    if (!payload.c || !payload.em || !payload.e || payload.e <= now) return null;
    return { clinicId: payload.c, email: payload.em };
  } catch {
    return null;
  }
}

/** One spelling of an email address, so the code and the booking compare the same text. */
export function normalizeEmail(input: string | null | undefined) {
  return (input ?? "").trim().toLowerCase();
}

const DESK_MS = 4 * 60 * 60 * 1000;

/**
 * The key a lab's "New booking" button puts in the booking page: reception is signed in and the
 * patient is in front of them (or on the phone), so no code is sent. Works for half a working day.
 */
export type DeskKey = { clinicId: string; staffId: string };

function signDeskBody(body: string, key: string) {
  return createHmac("sha256", `desk-booking:${key}`).update(body).digest("base64url");
}

export function signDeskToken(input: DeskKey, now = Date.now()): string | null {
  const key = secret();
  if (!key) return null;
  const body = Buffer.from(JSON.stringify({ c: input.clinicId, s: input.staffId, e: now + DESK_MS })).toString("base64url");
  return `${body}.${signDeskBody(body, key)}`;
}

export function readDeskToken(token: string | null | undefined, now = Date.now()): DeskKey | null {
  const key = secret();
  const [body, signature] = (token ?? "").split(".");
  if (!key || !body || !signature || !safeEqual(signature, signDeskBody(body, key))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as { c?: string; s?: string; e?: number };
    if (!payload.c || !payload.s || !payload.e || payload.e <= now) return null;
    return { clinicId: payload.c, staffId: payload.s };
  } catch {
    return null;
  }
}
