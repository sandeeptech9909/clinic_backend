import { Redis } from "ioredis";
import { AppError } from "./errors.ts";

type Bucket = { count: number; reset: number };

const hits = new Map<string, Bucket>();
const MAX_TRACKED_KEYS = 50_000;
let nextSweepAt = 0;
let redis: Redis | null = null;

const INCR_WITH_TTL = `
local count = redis.call("INCR", KEYS[1])
if redis.call("PTTL", KEYS[1]) < 0 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
return count`;

/** Optional shared Redis so rate limits hold across API instances. Falls back to memory if Redis is down. */
export function configureRateLimitRedis(redisUrl: string | undefined) {
  if (redis) {
    void redis.quit().catch(() => undefined);
    redis = null;
  }
  if (!redisUrl?.trim()) return;
  redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 800,
    lazyConnect: true,
    enableOfflineQueue: false,
  });
  redis.on("error", () => undefined);
}

export async function closeRateLimitRedis() {
  if (!redis) return;
  const client = redis;
  redis = null;
  await client.quit().catch(() => undefined);
}

/** Drop expired buckets so the map cannot grow without bound. */
function sweep(now: number) {
  if (now < nextSweepAt && hits.size < MAX_TRACKED_KEYS) return;
  nextSweepAt = now + 60_000;
  for (const [key, bucket] of hits) {
    if (bucket.reset < now) hits.delete(key);
  }
  if (hits.size >= MAX_TRACKED_KEYS) {
    const overflow = hits.size - MAX_TRACKED_KEYS + 1_000;
    let removed = 0;
    for (const key of hits.keys()) {
      hits.delete(key);
      removed += 1;
      if (removed >= overflow) break;
    }
  }
}

function assertMemory(key: string, limit: number, windowMs: number) {
  const now = Date.now();
  sweep(now);
  const current = hits.get(key);
  if (!current || current.reset < now) {
    hits.set(key, { count: 1, reset: now + windowMs });
    return;
  }
  current.count += 1;
  if (current.count > limit) throw new AppError(429, "Too many requests");
}

export async function assertRateLimit(key: string, limit: number, windowMs: number) {
  if (redis) {
    try {
      if (redis.status !== "ready") await redis.connect().catch(() => undefined);
      if (redis.status === "ready") {
        const redisKey = `rl:${key}`;
        // One server-side script: a crash between INCR and PEXPIRE can never leave a counter
        // without a TTL (a permanent lockout). Works on every Redis version, unlike PEXPIRE NX.
        const count = Number(await redis.eval(INCR_WITH_TTL, 1, redisKey, String(windowMs)));
        if (count > limit) throw new AppError(429, "Too many requests");
        return;
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      // Redis blip — fall through to process memory.
    }
  }
  assertMemory(key, limit, windowMs);
}

/** Forget a key, for example after a successful sign-in. */
export async function resetRateLimit(key: string) {
  hits.delete(key);
  if (!redis) return;
  try {
    if (redis.status === "ready") await redis.del(`rl:${key}`);
  } catch {
    // ignore
  }
}

/** Test helper. */
export function clearRateLimits() {
  hits.clear();
  nextSweepAt = 0;
}
