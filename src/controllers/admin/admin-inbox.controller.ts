import type { StaffRecord } from "../../domain.ts";
import type { createAdminInboxService } from "../../services/admin/admin-inbox.service.ts";

type AdminInboxService = ReturnType<typeof createAdminInboxService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createAdminInboxController(inbox: AdminInboxService, actor: ActorFn) {
  return {
    list: async (header: string | undefined) => inbox.list(await actor(header)),
    markRead: async (header: string | undefined, itemId: string) =>
      inbox.markRead(await actor(header), itemId),
    markAllRead: async (header: string | undefined) => inbox.markAllRead(await actor(header)),
  };
}
