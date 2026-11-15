import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { PLATFORM_SCOPE, SYNC_TOPICS, clinicVersions } from "../../lib/sync-cache.ts";
import { requireSuperadmin } from "../../services/admin/admin-clinic.service.ts";
import type { AppInstance } from "../types.ts";

const versionsSchema = z.object({
  ...Object.fromEntries(SYNC_TOPICS.map((topic) => [topic, z.number()])),
  epoch: z.number(),
}) as unknown as z.ZodType<Record<(typeof SYNC_TOPICS)[number] | "epoch", number>>;

/**
 * A few numbers that move when a clinic's data changes. The desk asks for them often and
 * refetches a list only when its number moved, so lists are not downloaded again and again.
 */
export function registerSyncRoutes(app: AppInstance, actor: (header: string | undefined) => Promise<StaffRecord>) {
  app.get("/sync", { schema: { response: { 200: versionsSchema } } }, async (request) => {
    const staff = await actor(request.headers.authorization);
    return clinicVersions(clinicOf(staff));
  });

  // The admin console asks the same question for its inbox and support queue.
  app.get("/admin/sync", { schema: { response: { 200: versionsSchema } } }, async (request) => {
    requireSuperadmin(await actor(request.headers.authorization));
    return clinicVersions(PLATFORM_SCOPE);
  });
}
