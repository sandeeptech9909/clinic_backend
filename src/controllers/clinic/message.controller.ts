import type { StaffRecord } from "../../domain.ts";
import type { createQueueService } from "../../services/clinic/queue.service.ts";

type QueueService = ReturnType<typeof createQueueService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createMessageController(queue: QueueService, actor: ActorFn) {
  return {
    messages: async (header: string | undefined) => queue.messages(await actor(header)),
    reveal: async (header: string | undefined, thread: string) => queue.revealChatPhone(await actor(header), thread),
    reply: async (header: string | undefined, body: { thread: string; text: string }) => queue.replyInChat(await actor(header), body),
  };
}
