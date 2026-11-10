import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { createAdminCreditsController } from "../../controllers/admin/admin-credits.controller.ts";
import { creditSummarySchema } from "../../schemas/credits/credits.schema.ts";

type AdminCreditsController = ReturnType<typeof createAdminCreditsController>;

export function registerAdminCreditsRoutes(app: AppInstance, controller: AdminCreditsController) {
  app.get(
    "/admin/clinics/:clinicId/credits",
    { schema: { params: z.object({ clinicId: z.string().uuid() }), response: { 200: creditSummarySchema } } },
    async (request) => controller.summary(request.headers.authorization, request.params.clinicId),
  );

  app.post(
    "/admin/clinics/:clinicId/credits",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({
          credits: z.number().int().min(-1_000_000).max(1_000_000),
          note: z.string().trim().max(200).nullable().optional(),
        }),
        response: { 200: creditSummarySchema },
      },
    },
    async (request) => controller.grant(request.headers.authorization, request.params.clinicId, request.body),
  );
}
