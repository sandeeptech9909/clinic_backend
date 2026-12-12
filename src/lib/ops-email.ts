import { listDirectory } from "../repositories/staff.repository.ts";

/** Platform team inbox for alerts and plan requests. Set OPS_ALERT_EMAIL; superadmins are added on top. */
export function opsEmail(): string {
  return (process.env.OPS_ALERT_EMAIL || "info@buildbysandeep.dev").trim().toLowerCase();
}

/** Everyone who should hear about signups and plan requests: OPS_ALERT_EMAIL plus every superadmin. */
export async function opsRecipients(): Promise<string[]> {
  const recipients = new Set<string>([opsEmail()]);
  for (const admin of await listDirectory()) {
    if (admin.role === "superadmin" && admin.email) recipients.add(admin.email.trim().toLowerCase());
  }
  return [...recipients];
}
