import { claimAlert } from "../../repositories/system-alert.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { sendSystemAlertEmail } from "../email/mail.service.ts";
import type { InboxType } from "../../repositories/inbox.repository.ts";

import { opsEmail } from "../../lib/ops-email.ts";
const HOUR_MS = 60 * 60 * 1000;

/** Email superadmins about an admin-inbox issue at most once an hour per title key. */
export async function notifyAdminsInboxEmail(input: {
  type: InboxType;
  title: string;
  body: string;
  href: string;
  clinicId?: string | null;
}) {
  const key = `inbox_mail:${input.type}:${input.title.slice(0, 80)}:${input.clinicId ?? "platform"}`;
  const now = new Date();
  const cutoff = new Date(now.getTime() - HOUR_MS).toISOString();
  if (!(await claimAlert(key, cutoff, now.toISOString()))) return;

  const clinic = input.clinicId ? await findClinicById(input.clinicId) : null;
  const adminBase = (process.env.ADMIN_APP_URL || "http://localhost:3003").replace(/\/$/, "");
  const inboxUrl = `${adminBase}/inbox`;
  const related = input.href.startsWith("http")
    ? input.href
    : `${adminBase}${input.href.startsWith("/") ? input.href : `/${input.href}`}`;
  const detail = [
    input.body,
    clinic ? `Clinic: ${clinic.name}` : null,
    `Open inbox: ${inboxUrl}`,
    related !== inboxUrl ? `Related: ${related}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");

  const directory = await listDirectory();
  const recipients = new Set<string>([opsEmail()]);
  for (const admin of directory) {
    if (admin.role === "superadmin" && admin.email) recipients.add(admin.email.trim().toLowerCase());
  }
  await Promise.all(
    [...recipients].map((to) =>
      sendSystemAlertEmail({
        to,
        subject: input.title,
        detail,
      }),
    ),
  );
}
