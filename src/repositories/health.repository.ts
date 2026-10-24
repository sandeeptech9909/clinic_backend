import { Redis } from "ioredis";
import { z } from "zod/v4";
import { pingDatabase } from "../db/database.ts";

export const healthResponseSchema = z.object({
  ok: z.boolean(),
  service: z.literal("clinic-queue-api"),
  checkedAt: z.iso.datetime(),
  databaseConfigured: z.boolean(),
  queueConfigured: z.boolean(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

export async function readHealth(redisUrl: string): Promise<HealthResponse> {
  let databaseConfigured = false;
  try {
    databaseConfigured = await pingDatabase();
  } catch {
    databaseConfigured = false;
  }

  return {
    // The API is only healthy while its database answers. Redis down degrades sending, not serving.
    ok: databaseConfigured,
    service: "clinic-queue-api",
    checkedAt: new Date().toISOString(),
    databaseConfigured,
    queueConfigured: await pingRedis(redisUrl),
  };
}

async function pingRedis(redisUrl: string) {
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
