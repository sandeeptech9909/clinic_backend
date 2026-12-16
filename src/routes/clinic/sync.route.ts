import type { FastifyReply } from "fastify";
import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { PLATFORM_SCOPE, SYNC_TOPICS, releaseSyncWaiters, versionsAfter } from "../../lib/sync-cache.ts";
import { requireSuperadmin } from "../../services/admin/admin-clinic.service.ts";
import type { AppInstance } from "../types.ts";

const versionsSchema = z.object({
  ...Object.fromEntries(SYNC_TOPICS.map((topic) => [topic, z.number()])),
  epoch: z.number(),
  stamp: z.string(),
}) as unknown as z.ZodType<Record<(typeof SYNC_TOPICS)[number] | "epoch", number> & { stamp: string }>;

const querySchema = z.object({
  /** The `stamp` of the last answer: the reply then waits for a change. Without it, it comes at once. */
  since: z.string().max(200).optional(),
});

/** Long enough that a quiet desk asks about once a minute, short of the minute many networks cut at. */
export const SYNC_HOLD_MS = 50_000;

/** Stops holding when the tab is closed or moves on. */
function gone(reply: FastifyReply) {
  const controller = new AbortController();
  reply.raw.once("close", () => controller.abort());
  return controller.signal;
}

/**
 * A few numbers that move when a clinic's data changes. The desk keeps one of these requests open:
 * it is answered the moment something changes, and only the lists whose number moved are fetched.
 */
export function registerSyncRoutes(app: AppInstance, actor: (header: string | undefined) => Promise<StaffRecord>) {
  app.addHook("preClose", async () => releaseSyncWaiters());

  app.get("/sync", { schema: { querystring: querySchema, response: { 200: versionsSchema } } }, async (request, reply) => {
    const staff = await actor(request.headers.authorization);
    return versionsAfter(clinicOf(staff), request.query.since, { holdMs: SYNC_HOLD_MS, signal: gone(reply) });
  });

  // The admin console asks the same question for its inbox and support queue.
  app.get("/admin/sync", { schema: { querystring: querySchema, response: { 200: versionsSchema } } }, async (request, reply) => {
    requireSuperadmin(await actor(request.headers.authorization));
    return versionsAfter(PLATFORM_SCOPE, request.query.since, { holdMs: SYNC_HOLD_MS, signal: gone(reply) });
  });
}
