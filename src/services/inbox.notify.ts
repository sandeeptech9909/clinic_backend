import { randomUUID } from "node:crypto";
import { PLAN_LIMITS } from "../domain.ts";
import { findClinicById } from "../repositories/clinic.repository.ts";
import { insertInboxItem, type InboxType } from "../repositories/inbox.repository.ts";

function clean(text: string) {
  return text.replace(/\+\d{8,15}/g, "").replace(/\s+/g, " ").trim();
}

export async function pushClinicInbox(input: {
  clinicId: string;
  type: InboxType;
  title: string;
  body: string;
  href: string;
}): Promise<void> {
  try {
    const clinic = await findClinicById(input.clinicId);
    if (!clinic || !PLAN_LIMITS[clinic.plan || "starter"].allowStaffInbox) return;
    await insertInboxItem({
      id: randomUUID(),
      audience: "clinic",
      clinicId: input.clinicId,
      type: input.type,
      title: clean(input.title).slice(0, 140),
      body: clean(input.body).slice(0, 240),
      href: input.href,
    });
  } catch {
    // Inbox is best-effort and must not block booking or queue updates.
  }
}

export async function pushAdminInbox(input: {
  clinicId: string;
  type: InboxType;
  title: string;
  body: string;
  href: string;
}): Promise<void> {
  try {
    await insertInboxItem({
      id: randomUUID(),
      audience: "admin",
      clinicId: input.clinicId,
      type: input.type,
      title: clean(input.title).slice(0, 140),
      body: clean(input.body).slice(0, 240),
      href: input.href,
    });
  } catch {
    // Inbox is best-effort.
  }
}
