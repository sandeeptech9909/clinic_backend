import type { AppInstance } from "../types.ts";
import type { HealthController } from "../../controllers/health/health.controller.ts";
import { healthResponseSchema } from "../../repositories/health.repository.ts";

export function registerHealthRoutes(app: AppInstance, controller: HealthController) {
  app.get(
    "/health",
    {
      schema: {
        response: {
          200: healthResponseSchema,
          503: healthResponseSchema,
        },
      },
    },
    async (_request, reply) => {
      const health = await controller.getHealth();
      if (!health.ok) reply.status(503);
      return health;
    },
  );
}
