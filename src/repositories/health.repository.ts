import { Redis } from "ioredis";
import { pingDatabase } from "../db/database.ts";
import type { HealthResponse } from "../schemas/health/health.schema.ts";
import { findCronHeartbeat } from "./system-alert.repository.ts";

export async function readHealth(redisUrl: string): Promise<HealthResponse> {
  let databaseConfigured = false;
  try {
    databaseConfigured = await pingDatabase();
  } catch {
    databaseConfigured = false;
  }

  let lastCronRunAt: string | null = null;
  if (databaseConfigured) {
    try {
      lastCronRunAt = await findCronHeartbeat();
    } catch {
      lastCronRunAt = null;
    }
  }

  return {
    lastCronRunAt,
    // The API is only healthy while its database answers. Redis down degrades sending, not serving.
    ok: databaseConfigured,
    service: "clinic-queue-api",
    checkedAt: new Date().toISOString(),
    databaseConfigured,
    queueConfigured: await pingRedis(redisUrl),
  };
}

/** Bytes Redis holds and its limit (0 = no limit), or null when it does not answer. */
export async function redisMemory(redisUrl: string) {
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 800, lazyConnect: true });
  redis.on("error", () => undefined);
  try {
    await redis.connect();
    const info = await redis.info("memory");
    const read = (name: string) => Number(new RegExp(`^${name}:(\\d+)`, "m").exec(info)?.[1] ?? 0);
    return { used: read("used_memory"), limit: read("maxmemory") };
  } catch {
    return null;
  } finally {
    redis.disconnect();
  }
}

export async function pingRedis(redisUrl: string) {
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 800, lazyConnect: true });
  // Without a listener ioredis prints every connection error as an "unhandled error event".
  redis.on("error", () => undefined);
  try {
    await redis.connect();
    const reply = await redis.ping();
    return reply === "PONG";
  } catch {
    return false;
  } finally {
    redis.disconnect();
  }
}
