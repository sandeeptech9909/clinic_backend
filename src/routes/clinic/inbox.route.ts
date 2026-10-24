import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import {
  inboxItemResponseSchema,
  inboxListResponseSchema,
  inboxReadAllResponseSchema,
} from "../../schemas/inbox.schema.ts";
import type { createInboxController } from "../../controllers/clinic/inbox.controller.ts";

type InboxController = ReturnType<typeof createInboxController>;

export function registerInboxRoutes(app: AppInstance, controller: InboxController) {
  app.get(
    "/inbox",
    { schema: { response: { 200: inboxListResponseSchema } } },
    async (request) => controller.list(request.headers.authorization),
  );

  app.post(
    "/inbox/read-all",
    { schema: { response: { 200: inboxReadAllResponseSchema } } },
    async (request) => controller.markAllRead(request.headers.authorization),
  );

  app.post(
    "/inbox/:itemId/read",
    {
      schema: {
        params: z.object({ itemId: z.string().min(8).max(80) }),
        response: { 200: inboxItemResponseSchema },
      },
    },
    async (request) => controller.markRead(request.headers.authorization, request.params.itemId),
  );
}
