import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import type { AdminLabService } from "../../services/admin/admin-lab.service.ts";
import type { AppInstance } from "../types.ts";

/** Admin → Pathology labs: one lab's samples, reports and tests. Its plan and people come from /admin/clinics. */
export function registerAdminLabRoutes(app: AppInstance, service: AdminLabService, actor: (header: string | undefined) => Promise<StaffRecord>) {
  app.get("/admin/labs/:labId/overview", { schema: { params: z.object({ labId: z.string().min(1).max(64) }) } }, async (request) =>
    service.overview(await actor(request.headers.authorization), request.params.labId),
  );
}
