import { randomUUID } from "node:crypto";
import type { StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById, listClinics } from "../../repositories/clinic.repository.ts";
import {
  addSupportReply,
  countOpenSupportTickets,
  findSupportTicket,
  listAllSupportTickets,
  updateSupportStatus,
  type SupportStatus,
} from "../../repositories/support.repository.ts";
import { requireSuperadmin } from "./admin-clinic.service.ts";

function withClinicName(
  ticket: {
    id: string;
    clinicId: string;
    subject: string;
    body: string;
    category: string;
    status: string;
    createdByName: string;
    createdAt: string;
    updatedAt: string;
    replies: Array<{ id: string; authorRole: "owner" | "receptionist" | "superadmin"; authorName: string; body: string; createdAt: string }>;
  },
  clinicName: string,
) {
  return {
    id: ticket.id,
    clinicId: ticket.clinicId,
    clinicName,
    subject: ticket.subject,
    body: ticket.body,
    category: ticket.category,
    status: ticket.status,
    createdByName: ticket.createdByName,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    replies: ticket.replies,
  };
}

export function createAdminSupportService() {
  return {
    async list(staff: StaffRecord) {
      requireSuperadmin(staff);
      const [tickets, clinics, openCount] = await Promise.all([
        listAllSupportTickets(),
        listClinics(),
        countOpenSupportTickets(),
      ]);
      const names = new Map(clinics.map((clinic) => [clinic.id, clinic.name]));
      return {
        tickets: tickets.map((ticket) => withClinicName(ticket, names.get(ticket.clinicId) ?? "Clinic")),
        openCount,
      };
    },
    async read(staff: StaffRecord, ticketId: string) {
      requireSuperadmin(staff);
      const ticket = await findSupportTicket(ticketId);
      if (!ticket) throw new AppError(404, "Ticket not found");
      const clinic = await findClinicById(ticket.clinicId);
      return { ticket: withClinicName(ticket, clinic?.name ?? "Clinic") };
    },
    async reply(staff: StaffRecord, ticketId: string, body: string) {
      requireSuperadmin(staff);
      const ticket = await findSupportTicket(ticketId);
      if (!ticket) throw new AppError(404, "Ticket not found");
      const next = await addSupportReply(
        ticket.id,
        {
          id: randomUUID(),
          authorRole: "superadmin",
          authorName: staff.name,
          body: body.trim(),
          createdAt: new Date().toISOString(),
        },
        "waiting",
      );
      if (!next) throw new AppError(404, "Ticket not found");
      const clinic = await findClinicById(next.clinicId);
      const { pushClinicInbox } = await import("../inbox.notify.ts");
      await pushClinicInbox({
        clinicId: next.clinicId,
        type: "support",
        title: "Support replied",
        body: next.subject,
        href: "/app/support",
      });
      return { ticket: withClinicName(next, clinic?.name ?? "Clinic") };
    },
    async setStatus(staff: StaffRecord, ticketId: string, status: SupportStatus) {
      requireSuperadmin(staff);
      const ticket = await findSupportTicket(ticketId);
      if (!ticket) throw new AppError(404, "Ticket not found");
      const next = await updateSupportStatus(ticket.id, status);
      if (!next) throw new AppError(404, "Ticket not found");
      const clinic = await findClinicById(next.clinicId);
      return { ticket: withClinicName(next, clinic?.name ?? "Clinic") };
    },
  };
}
