import { loadEnv } from "../../config/env.ts";
import { listMessageTemplates } from "../../whatsapp/meta-templates.ts";

/**
 * Where the booking page's code goes: WhatsApp once Meta has approved booking_otp on the
 * ClinicTurn account, email until then. Checked on Meta at most every 10 minutes; the admin
 * templates page and a failed send update it straight away.
 */
export type CodeChannel = "whatsapp" | "email";

const CHECK_MS = 10 * 60 * 1000;
let known: { approved: boolean; at: number } | null = null;

/** The admin templates page read Meta, or a send found the template missing. */
export function setOtpTemplateApproved(approved: boolean, now = Date.now()) {
  known = { approved, at: now };
}

export function resetOtpChannelForTests() {
  known = null;
}

export async function bookingCodeChannel(now = Date.now()): Promise<CodeChannel> {
  if (known && now - known.at < CHECK_MS) return known.approved ? "whatsapp" : "email";
  const env = loadEnv();
  const token = env.WHATSAPP_TOKEN?.trim();
  const wabaId = env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim();
  // No live WhatsApp (local runs, tests): email.
  if (!token || !wabaId) return "email";
  try {
    const rows = await listMessageTemplates(wabaId, token);
    setOtpTemplateApproved(rows.some((row) => row.name === "booking_otp" && row.status === "APPROVED"), now);
  } catch {
    // Meta did not answer: keep the last answer for a minute, else email (it always works).
    known = { approved: known?.approved ?? false, at: now - CHECK_MS + 60_000 };
  }
  return known?.approved ? "whatsapp" : "email";
}
