import type { AppInstance } from "../types.ts";
import { okResponseSchema } from "../../schemas/common.schema.ts";
import type { createCronController } from "../../controllers/cron/cron.controller.ts";

type CronController = ReturnType<typeof createCronController>;

export function registerCronRoutes(app: AppInstance, controller: CronController) {
  app.post("/cron/reminders", { schema: { response: { 200: okResponseSchema } } }, async (request) =>
    controller.reminders(request.headers.authorization),
  );
}
