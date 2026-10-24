import type { StaffRecord } from "../../domain.ts";
import type { SupportCategory } from "../../repositories/support.repository.ts";
import type { createSupportService } from "../../services/clinic/support.service.ts";

type SupportService = ReturnType<typeof createSupportService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createSupportController(support: SupportService, actor: ActorFn) {
  return {
    list: async (header: string | undefined) => support.list(await actor(header)),
    create: async (
      header: string | undefined,
      body: { subject: string; body: string; category: SupportCategory },
    ) => support.create(await actor(header), body),
    read: async (header: string | undefined, ticketId: string) => support.read(await actor(header), ticketId),
    reply: async (header: string | undefined, ticketId: string, body: string) =>
      support.reply(await actor(header), ticketId, body),
  };
}
