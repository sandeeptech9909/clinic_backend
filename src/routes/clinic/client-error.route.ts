import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { clientIp } from "../../lib/client-ip.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { alertDevelopers } from "../../services/sync/developer-alerts.ts";
import type { AppInstance } from "../types.ts";

/**
 * The desk reports its own crashes and unexpected answers here, so a developer hears about them
 * in the admin inbox instead of the person at the desk seeing a technical message.
 */
export function registerClientErrorRoutes(app: AppInstance, actor: (header: string | undefined) => Promise<StaffRecord>) {
  app.post(
    "/client-errors",
    {
      schema: {
        body: z.object({
          kind: z.enum(["crash", "response", "hidden-message"]),
          where: z.string().trim().min(1).max(200),
          message: z.string().trim().min(1).max(500),
          detail: z.string().max(1500).optional(),
        }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => {
      await assertRateLimit(`client-errors:ip:${clientIp(request)}`, 30, 10 * 60_000);
      // Signed-in staff only: an open endpoint would let anyone write into the admin inbox.
      const staff = await actor(request.headers.authorization);
      const clinic = staff.clinicId ? await findClinicById(staff.clinicId) : undefined;
      await alertDevelopers({
        title: request.body.kind === "crash" ? "Desk crashed" : request.body.kind === "response" ? "Unexpected API answer" : "Technical error hidden from staff",
        where: `${clinic?.name ?? "Platform"} · ${staff.role} · ${request.body.where}`,
        message: request.body.message,
        detail: request.body.detail,
        clinicId: staff.clinicId,
      });
      return { ok: true as const };
    },
  );
}
