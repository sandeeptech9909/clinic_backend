import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { createClinicTemplatesController } from "../../controllers/clinic/templates.controller.ts";
import {
  submitMissingResponseSchema,
  submitOneResponseSchema,
  templatesListResponseSchema,
} from "../../schemas/whatsapp/templates.schema.ts";

type ClinicTemplatesController = ReturnType<typeof createClinicTemplatesController>;

export function registerClinicTemplatesRoutes(app: AppInstance, controller: ClinicTemplatesController) {
  app.get(
    "/clinic/whatsapp/templates",
    {
      schema: { response: { 200: templatesListResponseSchema } },
    },
    async (request) => controller.list(request.headers.authorization),
  );

  app.post(
    "/clinic/whatsapp/templates/submit",
    {
      schema: {
        body: z.object({ name: z.string().trim().min(2).max(64) }),
        response: { 200: submitOneResponseSchema },
      },
    },
    async (request) => controller.submitOne(request.headers.authorization, request.body),
  );

  app.post(
    "/clinic/whatsapp/templates/submit-missing",
    {
      schema: {
        body: z.object({
          names: z.array(z.string().trim().min(2).max(64)).max(30).optional(),
          mustHaveOnly: z.boolean().optional(),
        }),
        response: { 200: submitMissingResponseSchema },
      },
    },
    async (request) => controller.submitMissing(request.headers.authorization, request.body),
  );
}
