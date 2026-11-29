import { createTtlCache } from "../../lib/ttl-cache.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import type { BookingService, PublicSnapshot, QueueContext, QueueServiceOptions } from "./queue/shared.ts";
import { createQueueOps } from "./queue/queue-ops.ts";
import { createVisitOps } from "./queue/visit-ops.ts";
import { createBillingOps } from "./queue/billing-ops.ts";
import { createDayCloseOps } from "./queue/day-close-ops.ts";
import { createRxOps } from "./queue/rx-ops.ts";
import { createPatientOps } from "./queue/patient-ops.ts";
import { createChatOps } from "./queue/chat-ops.ts";
import { createPublicOps } from "./queue/public-ops.ts";
import { configureAfterVisitLinks } from "./after-visit.ts";

export type { QueueServiceOptions } from "./queue/shared.ts";

/**
 * The clinic desk's queue service. Each part lives in services/clinic/queue/: the live queue,
 * visits, billing, day close, prescriptions, patients, the chat inbox and the public pages. They share one
 * context, and methods keep calling each other through `this` (e.g. nextPatient -> setStatus).
 */
export function createQueueService(booking: BookingService, notifications: NotificationService, options: QueueServiceOptions = {}) {
  const ctx: QueueContext = { booking, notifications, options, publicSnapshots: createTtlCache<PublicSnapshot>(2_000) };
  // The after-visit message (and the cron that releases held ones) builds the same signed links.
  configureAfterVisitLinks({ rxLink: options.rxLink, invoiceLink: options.invoiceLink });
  return {
    ...createQueueOps(ctx),
    ...createVisitOps(ctx),
    ...createBillingOps(ctx),
    ...createDayCloseOps(ctx),
    ...createRxOps(ctx),
    ...createPatientOps(ctx),
    ...createChatOps(ctx),
    ...createPublicOps(ctx),
  };
}
