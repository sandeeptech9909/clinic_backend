import type { StaffRecord } from "../../domain.ts";
import type { SupportStatus } from "../../repositories/support.repository.ts";
import type { createAdminSupportService } from "../../services/admin/admin-support.service.ts";

type AdminSupportService = ReturnType<typeof createAdminSupportService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createAdminSupportController(support: AdminSupportService, actor: ActorFn) {
  return {
    list: async (header: string | undefined) => support.list(await actor(header)),
    read: async (header: string | undefined, ticketId: string) => support.read(await actor(header), ticketId),
    reply: async (header: string | undefined, ticketId: string, body: string) =>
      support.reply(await actor(header), ticketId, body),
    setStatus: async (header: string | undefined, ticketId: string, status: SupportStatus) =>
      support.setStatus(await actor(header), ticketId, status),
  };
}
