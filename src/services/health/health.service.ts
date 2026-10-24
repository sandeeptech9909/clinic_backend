import { createTtlCache } from "../../lib/ttl-cache.ts";
import { readHealth, type HealthResponse } from "../../repositories/health.repository.ts";

export function createHealthService(redisUrl: string) {
  // /health has no login. Cache the probe briefly so a flood of requests cannot open a Redis
  // connection and a database ping per request.
  const cache = createTtlCache<HealthResponse>(5_000, 1);
  return {
    getHealth(): Promise<HealthResponse> {
      return cache.get("health", () => readHealth(redisUrl));
    },
  };
}

export type HealthService = ReturnType<typeof createHealthService>;
