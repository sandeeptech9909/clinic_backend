import type { AppInstance } from "../types.ts";
import { deskReplyBodySchema, messagesResponseSchema } from "../../schemas/clinic/message.schema.ts";
import type { createMessageController } from "../../controllers/clinic/message.controller.ts";

type MessageController = ReturnType<typeof createMessageController>;

export function registerMessageRoutes(app: AppInstance, controller: MessageController) {
  app.get("/messages", { schema: { response: { 200: messagesResponseSchema } } }, async (request) =>
    controller.messages(request.headers.authorization),
  );
  app.post("/messages/reveal", { schema: { body: deskReplyBodySchema.pick({ thread: true }) } }, async (request) =>
    controller.reveal(request.headers.authorization, request.body.thread),
  );
  app.post("/messages/reply", { schema: { body: deskReplyBodySchema } }, async (request) =>
    controller.reply(request.headers.authorization, request.body),
  );
}
