import { randomUUID } from "node:crypto";
import { PLAN_LIMITS, type StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import {
  addSupportReply,
  findSupportTicket,
  insertSupportTicket,
  listSupportTicketsForClinic,
  type SupportCategory,
  type SupportTicket,
} from "../../repositories/support.repository.ts";

function publicTicket(ticket: SupportTicket) {
  return {
    id: ticket.id,
    clinicId: ticket.clinicId,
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

async function requireDesk(staff: StaffRecord) {
  if (staff.role === "doctor") throw new AppError(403, "Reception or the owner can open support");
  return clinicOf(staff);
}

async function requireEnterprise(staff: StaffRecord) {
  const clinicId = await requireDesk(staff);
  const clinic = await findClinicById(clinicId);
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (!PLAN_LIMITS[clinic.plan || "starter"].allowPrioritySupport) {
    throw new AppError(403, "Priority support is included on the Enterprise plan.");
  }
  return { clinicId, clinic };
}

export function createSupportService() {
  return {
    async list(staff: StaffRecord) {
      const clinicId = await requireDesk(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!PLAN_LIMITS[clinic.plan || "starter"].allowPrioritySupport) {
        throw new AppError(403, "Priority support is included on the Enterprise plan.");
      }
      const tickets = await listSupportTicketsForClinic(clinicId);
      return {
        tickets: tickets.map(publicTicket),
        openCount: tickets.filter((row) => row.status !== "resolved").length,
      };
    },
    async create(staff: StaffRecord, input: { subject: string; body: string; category: SupportCategory }) {
      if (staff.role !== "owner") throw new AppError(403, "Only the owner can open a support ticket");
      const { clinicId, clinic } = await requireEnterprise(staff);
      await assertRateLimit(`support:clinic:${clinicId}`, 8, 10 * 60_000);
      const ticket = await insertSupportTicket({
        id: randomUUID(),
        clinicId,
        subject: input.subject.trim(),
        body: input.body.trim(),
        category: input.category,
        createdByStaffId: staff.id,
        createdByName: staff.name,
      });
      const { pushAdminInbox } = await import("../inbox.notify.ts");
      await pushAdminInbox({
        clinicId,
        type: "support",
        title: "New support ticket",
        body: `${clinic.name} · ${ticket.subject}`,
        href: `/support?ticketId=${ticket.id}`,
        emailAdmins: true,
      });
      return { ticket: publicTicket(ticket) };
    },
    async read(staff: StaffRecord, ticketId: string) {
      const { clinicId } = await requireEnterprise(staff);
      const ticket = await findSupportTicket(ticketId);
      if (!ticket || ticket.clinicId !== clinicId) throw new AppError(404, "Ticket not found");
      return { ticket: publicTicket(ticket) };
    },
    async reply(staff: StaffRecord, ticketId: string, body: string) {
      const { clinicId, clinic } = await requireEnterprise(staff);
      const ticket = await findSupportTicket(ticketId);
      if (!ticket || ticket.clinicId !== clinicId) throw new AppError(404, "Ticket not found");
      if (ticket.status === "resolved") throw new AppError(400, "This ticket is resolved. Open a new one if you still need help.");
      const authorRole = staff.role === "receptionist" ? "receptionist" : "owner";
      const next = await addSupportReply(
        ticket.id,
        {
          id: randomUUID(),
          authorRole,
          authorName: staff.name,
          body: body.trim(),
          createdAt: new Date().toISOString(),
        },
        "open",
      );
      if (!next) throw new AppError(404, "Ticket not found");
      const { pushAdminInbox } = await import("../inbox.notify.ts");
      await pushAdminInbox({
        clinicId,
        type: "support",
        title: "Clinic replied on support",
        body: `${clinic.name} · ${next.subject}`,
        href: `/support?ticketId=${next.id}`,
        emailAdmins: true,
      });
      return { ticket: publicTicket(next) };
    },
  };
}
