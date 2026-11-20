import type { createQueueService } from "../../services/clinic/queue.service.ts";

type QueueService = ReturnType<typeof createQueueService>;

export function createPublicQueueController(queue: QueueService, rxSecret: string) {
  return {
    publicQueue: (clinicSlug: string, doctorId: string | undefined, token: number | undefined) =>
      queue.publicQueue(clinicSlug, doctorId, token),
    prescriptionPdf: (token: string) => queue.prescriptionPdf(token, rxSecret),
    invoicePdf: async (token: string) => {
      const result = await queue.publicInvoicePdf(token, rxSecret);
      return result?.pdf ?? null;
    },
    publicTv: (clinicSlug: string, doctorId: string | undefined) => queue.publicTv(clinicSlug, doctorId),
  };
}
