import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { createAdminTemplatesController } from "../../controllers/admin/admin-templates.controller.ts";
import {
  activateTemplateResponseSchema,
  submitMissingResponseSchema,
  submitOneResponseSchema,
  templatesListResponseSchema,
} from "../../schemas/whatsapp/templates.schema.ts";

type AdminTemplatesController = ReturnType<typeof createAdminTemplatesController>;

export function registerAdminTemplatesRoutes(app: AppInstance, controller: AdminTemplatesController) {
  const header = (authorization: string | undefined) => authorization;

  app.get(
    "/admin/whatsapp/templates",
    {
      schema: {
        querystring: z.object({
          scope: z.enum(["shared", "clinic"]).default("shared"),
          clinicId: z.string().uuid().optional(),
        }),
        response: { 200: templatesListResponseSchema },
      },
    },
    async (request) =>
      controller.list(header(request.headers.authorization), {
        scope: request.query.scope,
        clinicId: request.query.clinicId,
      }),
  );

  app.post(
    "/admin/whatsapp/templates/submit",
    {
      schema: {
        body: z.object({
          scope: z.enum(["shared", "clinic"]),
          clinicId: z.string().uuid().nullable().optional(),
          name: z.string().trim().min(2).max(64),
          version: z.enum(["live", "next"]).optional(),
        }),
        response: { 200: submitOneResponseSchema },
      },
    },
    async (request) => controller.submitOne(header(request.headers.authorization), request.body),
  );

  app.post(
    "/admin/whatsapp/templates/activate",
    {
      schema: {
        body: z.object({
          scope: z.enum(["shared", "clinic"]),
          clinicId: z.string().uuid().nullable().optional(),
          name: z.string().trim().min(2).max(64),
          version: z.enum(["live", "next"]),
        }),
        response: { 200: activateTemplateResponseSchema },
      },
    },
    async (request) => controller.activate(header(request.headers.authorization), request.body),
  );

  app.post(
    "/admin/whatsapp/templates/create",
    {
      schema: {
        body: z.object({
          scope: z.enum(["shared", "clinic"]),
          clinicId: z.string().uuid().nullable().optional(),
          name: z.string().trim().min(2).max(64),
          category: z.enum(["UTILITY", "MARKETING"]),
          body: z.string().trim().min(10).max(1024),
          examples: z.array(z.string().max(200)).max(20),
        }),
        response: { 200: submitOneResponseSchema },
      },
    },
    async (request) => controller.createCustom(header(request.headers.authorization), request.body),
  );

  app.post(
    "/admin/whatsapp/templates/submit-missing",
    {
      schema: {
        body: z.object({
          scope: z.enum(["shared", "clinic"]),
          clinicId: z.string().uuid().nullable().optional(),
          names: z.array(z.string().trim().min(2).max(64)).max(30).optional(),
          mustHaveOnly: z.boolean().optional(),
        }),
        response: { 200: submitMissingResponseSchema },
      },
    },
    async (request) => controller.submitMissing(header(request.headers.authorization), request.body),
  );

  app.post(
    "/admin/whatsapp/templates/delete",
    {
      schema: {
        body: z.object({
          scope: z.enum(["shared", "clinic"]),
          clinicId: z.string().uuid().nullable().optional(),
          name: z.string().trim().min(2).max(64),
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            name: z.string(),
            deleted: z.literal(true),
            list: templatesListResponseSchema,
          }),
        },
      },
    },
    async (request) => controller.deleteOne(header(request.headers.authorization), request.body),
  );
}
