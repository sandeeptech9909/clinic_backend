import { countFailedSince, listFailedSince } from "../../repositories/message.repository.ts";
import { pingRedis } from "../../repositories/health.repository.ts";
import { claimAlert, saveCronHeartbeat } from "../../repositories/system-alert.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { sendSystemAlertEmail } from "../email/mail.service.ts";

import { opsEmail } from "../../lib/ops-email.ts";
const FAILED_MESSAGES_THRESHOLD = 5;
const HOUR_MS = 60 * 60 * 1000;

function adminInboxUrl() {
  return `${(process.env.ADMIN_APP_URL || "http://localhost:3003").replace(/\/$/, "")}/inbox`;
}

/** Tells the platform team once an hour at most, however many runs see the same problem. */
async function raiseAlert(
  key: string,
  subject: string,
  detail: string,
  now: Date,
  type: "whatsapp_failed" | "system" = "system",
) {
  const cutoff = new Date(now.getTime() - HOUR_MS).toISOString();
  if (!(await claimAlert(key, cutoff, now.toISOString()))) return;
  const directory = await listDirectory();
  const recipients = new Set<string>([opsEmail()]);
  for (const admin of directory) {
    if (admin.role === "superadmin" && admin.email) recipients.add(admin.email.trim().toLowerCase());
  }
  const inboxUrl = adminInboxUrl();
  const mailDetail = `${detail}\n\nOpen admin inbox: ${inboxUrl}`;
  await Promise.all([...recipients].map((to) => sendSystemAlertEmail({ to, subject, detail: mailDetail })));
  const { pushPlatformAlert } = await import("../inbox.notify.ts");
  await pushPlatformAlert({ title: subject, body: detail, type, href: "/inbox" });
}

async function whatsappFailureDetail(sinceIso: string, failed: number) {
  const rows = await listFailedSince(sinceIso, 10);
  const clinicNames = new Map<string, string>();
  for (const row of rows) {
    if (clinicNames.has(row.clinicId)) continue;
    const clinic = await findClinicById(row.clinicId);
    clinicNames.set(row.clinicId, clinic?.name ?? row.clinicId.slice(0, 8));
  }
  const lines = [
    `${failed} outbound WhatsApp messages failed in the last hour.`,
    "Check the Meta token, template approvals (live vs pro), prepaid balance, and the phone number quality rating.",
    "",
    "Recent failures:",
  ];
  if (rows.length === 0) {
    lines.push("No failure rows were available to list.");
  } else {
    for (const row of rows) {
      const clinic = clinicNames.get(row.clinicId) ?? "Clinic";
      const template = row.template ?? "free-text";
      const error = (row.error ?? "Send failed").replace(/\s+/g, " ").trim().slice(0, 120);
      lines.push(`• ${clinic} · ${template} · ${error}`);
    }
  }
  return lines.join("\n");
}

export async function checkSystemHealth(options: { redisUrl?: string }, now = new Date()) {
  const sinceIso = new Date(now.getTime() - HOUR_MS).toISOString();
  const failed = await countFailedSince(sinceIso);
  if (failed >= FAILED_MESSAGES_THRESHOLD) {
    const detail = await whatsappFailureDetail(sinceIso, failed);
    await raiseAlert("whatsapp_failures", `${failed} WhatsApp messages failed in the last hour`, detail, now, "whatsapp_failed");
  }
  if (options.redisUrl && !(await pingRedis(options.redisUrl))) {
    await raiseAlert(
      "redis_down",
      "The WhatsApp queue cannot reach Redis",
      "Redis is not answering. Messages are being sent directly without queue retries, and the desk may feel slower until it is back.",
      now,
      "system",
    );
  }
}

/**
 * Meta signed a webhook and the signature did not match WHATSAPP_APP_SECRET. Every patient message
 * is being dropped, so the bot goes silent: tell the platform team at once (hourly at most).
 */
export async function alertWebhookSignatureMismatch(now = new Date()) {
  console.error("WhatsApp webhook signature does not match WHATSAPP_APP_SECRET: patient messages are being rejected. Copy the App Secret from Meta → App settings → Basic.");
  try {
    await raiseAlert(
      "whatsapp_webhook_signature",
      "Patient WhatsApp messages are being rejected",
      "Meta's webhook signature does not match WHATSAPP_APP_SECRET, so every patient message (and every button tap) is refused and the bot does not reply.\n\nFix: Meta for Developers → the ClinicTurn app → App settings → Basic → App secret. Put that value in WHATSAPP_APP_SECRET on the API server and restart it.",
      now,
      "whatsapp_failed",
    );
  } catch {
    // Alerting is best-effort; the 401 to Meta still stands.
  }
}

export function recordCronHeartbeat(now = new Date()) {
  return saveCronHeartbeat(now.toISOString());
}
