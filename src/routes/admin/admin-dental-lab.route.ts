import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import type { AdminDentalLabService } from "../../services/admin/admin-dental-lab.service.ts";
import type { AppInstance } from "../types.ts";

const labParams = z.object({ labId: z.string().min(1).max(64) });

/** Admin → Dental labs: the list, one lab, and free months. Creating a lab goes through POST /admin/clinics. */
export function registerAdminDentalLabRoutes(app: AppInstance, service: AdminDentalLabService, actor: (header: string | undefined) => Promise<StaffRecord>) {
  app.get("/admin/dental-labs", async (request) => service.labs(await actor(request.headers.authorization)));

  app.get("/admin/dental-labs/:labId", { schema: { params: labParams } }, async (request) =>
    service.lab(await actor(request.headers.authorization), request.params.labId),
  );

  app.post(
    "/admin/dental-labs/:labId/free-months",
    { schema: { params: labParams, body: z.object({ months: z.number().int().min(1).max(36), note: z.string().max(120).nullable().optional() }) } },
    async (request) => service.grantFreeMonths(await actor(request.headers.authorization), request.params.labId, request.body.months, request.body.note?.trim() || null),
  );

  app.post(
    "/admin/dental-labs/:labId/approve",
    { schema: { params: labParams } },
    async (request) => service.approveAccess(await actor(request.headers.authorization), request.params.labId),
  );
}
