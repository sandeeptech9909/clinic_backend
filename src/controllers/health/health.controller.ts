import type { HealthResponse } from "../../schemas/health/health.schema.ts";
import type { HealthService } from "../../services/health/health.service.ts";

export function createHealthController(service: HealthService) {
  return {
    getHealth(): Promise<HealthResponse> {
      return service.getHealth();
    },
  };
}

export type HealthController = ReturnType<typeof createHealthController>;
