import type { createQueueService } from "../../services/clinic/queue.service.ts";

type QueueService = ReturnType<typeof createQueueService>;

export function createPublicQueueController(queue: QueueService) {
  return {
    publicQueue: (clinicSlug: string, doctorId: string | undefined, token: number | undefined) =>
      queue.publicQueue(clinicSlug, doctorId, token),
    publicTv: (clinicSlug: string, doctorId: string | undefined) => queue.publicTv(clinicSlug, doctorId),
  };
}
