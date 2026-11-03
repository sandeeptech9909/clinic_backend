import { countFailedSince } from "../../repositories/message.repository.ts";
import { pingRedis } from "../../repositories/health.repository.ts";
import { claimAlert, saveCronHeartbeat } from "../../repositories/system-alert.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { sendSystemAlertEmail } from "../email/mail.service.ts";

const OPS_EMAIL = "info@buildbysandeep.dev";
const FAILED_MESSAGES_THRESHOLD = 5;
const HOUR_MS = 60 * 60 * 1000;

/** Tells the platform team once an hour at most, however many runs see the same problem. */
async function raiseAlert(key: string, subject: string, detail: string, now: Date) {
  const cutoff = new Date(now.getTime() - HOUR_MS).toISOString();
  if (!(await claimAlert(key, cutoff, now.toISOString()))) return;
  const directory = await listDirectory();
  const recipients = new Set<string>([OPS_EMAIL]);
  for (const admin of directory) {
    if (admin.role === "superadmin" && admin.email) recipients.add(admin.email.trim().toLowerCase());
  }
  await Promise.all([...recipients].map((to) => sendSystemAlertEmail({ to, subject, detail })));
  const { pushPlatformAlert } = await import("../inbox.notify.ts");
  await pushPlatformAlert({ title: subject, body: detail });
}

export async function checkSystemHealth(options: { redisUrl?: string }, now = new Date()) {
  const failed = await countFailedSince(new Date(now.getTime() - HOUR_MS).toISOString());
  if (failed >= FAILED_MESSAGES_THRESHOLD) {
    await raiseAlert(
      "whatsapp_failures",
      `${failed} WhatsApp messages failed in the last hour`,
      `${failed} outbound WhatsApp messages failed in the last hour. Check the Meta token, the template approvals, and the phone number's quality rating.`,
      now,
    );
  }
  if (options.redisUrl && !(await pingRedis(options.redisUrl))) {
    await raiseAlert(
      "redis_down",
      "The WhatsApp queue cannot reach Redis",
      "Redis is not answering. Messages are being sent directly without queue retries, and the desk may feel slower until it is back.",
      now,
    );
  }
}

export function recordCronHeartbeat(now = new Date()) {
  return saveCronHeartbeat(now.toISOString());
}
