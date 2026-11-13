import type { StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById, listClinics } from "../../repositories/clinic.repository.ts";
import {
  countUnreadInbox,
  findInboxItem,
  listInboxItems,
  markInboxRead,
  markInboxReadAll,
} from "../../repositories/inbox.repository.ts";
import { requireSuperadmin } from "./admin-clinic.service.ts";

function publicItem(
  item: {
    id: string;
    clinicId: string | null;
    type: "booking" | "arrival" | "whatsapp_failed" | "support" | "plan" | "leave" | "system";
    title: string;
    body: string;
    href: string;
    readAt: string | null;
    createdAt: string;
  },
  clinicName?: string,
) {
  return {
    id: item.id,
    type: item.type,
    title: item.title,
    body: item.body,
    href: item.href,
    clinicId: item.clinicId,
    clinicName,
    readAt: item.readAt,
    createdAt: item.createdAt,
  };
}

export function createAdminInboxService() {
  return {
    async list(staff: StaffRecord) {
      requireSuperadmin(staff);
      const [items, unreadCount, clinics] = await Promise.all([
        listInboxItems({ audience: "admin" }),
        countUnreadInbox({ audience: "admin" }),
        listClinics(),
      ]);
      const names = new Map(clinics.map((clinic) => [clinic.id, clinic.name]));
      return {
        items: items.map((item) =>
          publicItem(item, item.clinicId ? names.get(item.clinicId) ?? "Clinic" : undefined),
        ),
        unreadCount,
      };
    },
    async markRead(staff: StaffRecord, itemId: string) {
      requireSuperadmin(staff);
      const item = await findInboxItem(itemId);
      if (!item || item.audience !== "admin") throw new AppError(404, "Notification not found");
      const next = (await markInboxRead(item.id)) ?? item;
      const clinic = next.clinicId ? await findClinicById(next.clinicId) : undefined;
      return { item: publicItem(next, clinic?.name) };
    },
    async markAllRead(staff: StaffRecord) {
      requireSuperadmin(staff);
      await markInboxReadAll({ audience: "admin" });
      return { ok: true as const, unreadCount: 0 };
    },
  };
}
