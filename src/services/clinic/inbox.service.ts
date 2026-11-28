import { hasPermission } from "../../lib/permissions.ts";
import { PLAN_LIMITS, type StaffRecord, planLimitsFor } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import {
  countUnreadInbox,
  findInboxItem,
  listInboxItems,
  markInboxRead,
  markInboxReadAll,
} from "../../repositories/inbox.repository.ts";

function publicItem(item: {
  id: string;
  clinicId: string | null;
  appointmentId?: string | null;
  type: "booking" | "arrival" | "whatsapp_failed" | "support" | "plan" | "leave" | "system";
  title: string;
  body: string;
  href: string;
  readAt: string | null;
  createdAt: string;
}) {
  return {
    id: item.id,
    type: item.type,
    title: item.title,
    body: item.body,
    href: item.href,
    clinicId: item.clinicId,
    appointmentId: item.appointmentId ?? null,
    readAt: item.readAt,
    createdAt: item.createdAt,
  };
}

async function requireDesk(staff: StaffRecord) {
  if (staff.role === "doctor") throw new AppError(403, "Reception or the owner can open the inbox");
  // A doctor's own alerts stay open to them; the clinic's inbox follows the owner's Messages switch.
  if (!hasPermission(staff, "messages")) throw new AppError(403, "The clinic owner has not given you access to this.");
  return clinicOf(staff);
}

async function doctorAlerts(staff: StaffRecord) {
  if (!staff.doctorId) throw new AppError(403, "This login is not linked to a doctor");
  const clinicId = clinicOf(staff);
  const filter = { audience: "doctor" as const, clinicId, doctorId: staff.doctorId };
  const [items, unreadCount] = await Promise.all([listInboxItems(filter), countUnreadInbox(filter)]);
  return { items, unreadCount, clinicId, doctorId: staff.doctorId };
}

export function createInboxService() {
  return {
    async list(staff: StaffRecord) {
      if (staff.role === "doctor") {
        const { items, unreadCount } = await doctorAlerts(staff);
        return { items: items.map(publicItem), unreadCount };
      }
      const clinicId = await requireDesk(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowStaffInbox) {
        throw new AppError(403, "Desk inbox is included on Pro and Enterprise plans.");
      }
      const [items, unreadCount] = await Promise.all([
        listInboxItems({ audience: "clinic", clinicId }),
        countUnreadInbox({ audience: "clinic", clinicId }),
      ]);
      return { items: items.map(publicItem), unreadCount };
    },
    async markRead(staff: StaffRecord, itemId: string) {
      if (staff.role === "doctor") {
        const { doctorId, clinicId } = await doctorAlerts(staff);
        const item = await findInboxItem(itemId);
        if (!item || item.audience !== "doctor" || item.clinicId !== clinicId || item.doctorId !== doctorId) {
          throw new AppError(404, "Notification not found");
        }
        const next = (await markInboxRead(item.id)) ?? item;
        return { item: publicItem(next) };
      }
      const clinicId = await requireDesk(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowStaffInbox) {
        throw new AppError(403, "Desk inbox is included on Pro and Enterprise plans.");
      }
      const item = await findInboxItem(itemId);
      if (!item || item.audience !== "clinic" || item.clinicId !== clinicId) {
        throw new AppError(404, "Notification not found");
      }
      const next = (await markInboxRead(item.id)) ?? item;
      return { item: publicItem(next) };
    },
    async markAllRead(staff: StaffRecord) {
      if (staff.role === "doctor") {
        const { clinicId, doctorId } = await doctorAlerts(staff);
        await markInboxReadAll({ audience: "doctor", clinicId, doctorId });
        return { ok: true as const, unreadCount: 0 };
      }
      const clinicId = await requireDesk(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowStaffInbox) {
        throw new AppError(403, "Desk inbox is included on Pro and Enterprise plans.");
      }
      await markInboxReadAll({ audience: "clinic", clinicId });
      return { ok: true as const, unreadCount: 0 };
    },
  };
}
