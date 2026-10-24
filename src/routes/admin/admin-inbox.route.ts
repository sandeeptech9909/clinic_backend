import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import {
  inboxItemResponseSchema,
  inboxListResponseSchema,
  inboxReadAllResponseSchema,
} from "../../schemas/inbox.schema.ts";
import type { createAdminInboxController } from "../../controllers/admin/admin-inbox.controller.ts";

type AdminInboxController = ReturnType<typeof createAdminInboxController>;

export function registerAdminInboxRoutes(app: AppInstance, controller: AdminInboxController) {
  app.get(
    "/admin/inbox",
    { schema: { response: { 200: inboxListResponseSchema } } },
    async (request) => controller.list(request.headers.authorization),
  );

  app.post(
    "/admin/inbox/read-all",
    { schema: { response: { 200: inboxReadAllResponseSchema } } },
    async (request) => controller.markAllRead(request.headers.authorization),
  );

  app.post(
    "/admin/inbox/:itemId/read",
    {
      schema: {
        params: z.object({ itemId: z.string().min(8).max(80) }),
        response: { 200: inboxItemResponseSchema },
      },
    },
    async (request) => controller.markRead(request.headers.authorization, request.params.itemId),
  );
}
