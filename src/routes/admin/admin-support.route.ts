import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import {
  supportReplyBodySchema,
  supportStatusSchema,
  supportTicketResponseSchema,
  supportTicketsResponseSchema,
} from "../../schemas/clinic/support.schema.ts";
import type { createAdminSupportController } from "../../controllers/admin/admin-support.controller.ts";

type AdminSupportController = ReturnType<typeof createAdminSupportController>;

export function registerAdminSupportRoutes(app: AppInstance, controller: AdminSupportController) {
  app.get(
    "/admin/support/tickets",
    { schema: { response: { 200: supportTicketsResponseSchema } } },
    async (request) => controller.list(request.headers.authorization),
  );

  app.get(
    "/admin/support/tickets/:ticketId",
    {
      schema: {
        params: z.object({ ticketId: z.string().min(8).max(80) }),
        response: { 200: supportTicketResponseSchema },
      },
    },
    async (request) => controller.read(request.headers.authorization, request.params.ticketId),
  );

  app.post(
    "/admin/support/tickets/:ticketId/replies",
    {
      schema: {
        params: z.object({ ticketId: z.string().min(8).max(80) }),
        body: supportReplyBodySchema,
        response: { 200: supportTicketResponseSchema },
      },
    },
    async (request) => controller.reply(request.headers.authorization, request.params.ticketId, request.body.body),
  );

  app.patch(
    "/admin/support/tickets/:ticketId",
    {
      schema: {
        params: z.object({ ticketId: z.string().min(8).max(80) }),
        body: z.object({ status: supportStatusSchema }),
        response: { 200: supportTicketResponseSchema },
      },
    },
    async (request) => controller.setStatus(request.headers.authorization, request.params.ticketId, request.body.status),
  );
}
