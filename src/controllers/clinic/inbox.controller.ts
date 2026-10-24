import type { StaffRecord } from "../../domain.ts";
import type { createInboxService } from "../../services/clinic/inbox.service.ts";

type InboxService = ReturnType<typeof createInboxService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createInboxController(inbox: InboxService, actor: ActorFn) {
  return {
    list: async (header: string | undefined) => inbox.list(await actor(header)),
    markRead: async (header: string | undefined, itemId: string) =>
      inbox.markRead(await actor(header), itemId),
    markAllRead: async (header: string | undefined) => inbox.markAllRead(await actor(header)),
  };
}
