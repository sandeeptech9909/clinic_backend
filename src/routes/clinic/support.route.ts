import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import {
  createSupportBodySchema,
  supportReplyBodySchema,
  supportTicketResponseSchema,
  supportTicketsResponseSchema,
} from "../../schemas/clinic/support.schema.ts";
import type { createSupportController } from "../../controllers/clinic/support.controller.ts";

type SupportController = ReturnType<typeof createSupportController>;

export function registerSupportRoutes(app: AppInstance, controller: SupportController) {
  app.get(
    "/support/tickets",
    { schema: { response: { 200: supportTicketsResponseSchema } } },
    async (request) => controller.list(request.headers.authorization),
  );

  app.post(
    "/support/tickets",
    {
      schema: {
        body: createSupportBodySchema,
        response: { 200: supportTicketResponseSchema },
      },
    },
    async (request) => controller.create(request.headers.authorization, request.body),
  );

  app.get(
    "/support/tickets/:ticketId",
    {
      schema: {
        params: z.object({ ticketId: z.string().min(8).max(80) }),
        response: { 200: supportTicketResponseSchema },
      },
    },
    async (request) => controller.read(request.headers.authorization, request.params.ticketId),
  );

  app.post(
    "/support/tickets/:ticketId/replies",
    {
      schema: {
        params: z.object({ ticketId: z.string().min(8).max(80) }),
        body: supportReplyBodySchema,
        response: { 200: supportTicketResponseSchema },
      },
    },
    async (request) => controller.reply(request.headers.authorization, request.params.ticketId, request.body.body),
  );
}
