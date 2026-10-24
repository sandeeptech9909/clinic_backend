import type { StaffRecord } from "../../domain.ts";
import type { createQueueService } from "../../services/clinic/queue.service.ts";

type QueueService = ReturnType<typeof createQueueService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createMessageController(queue: QueueService, actor: ActorFn) {
  return {
    messages: async (header: string | undefined) => queue.messages(await actor(header)),
  };
}
