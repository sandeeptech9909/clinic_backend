import { AppError } from "./errors.ts";

type Bucket = { count: number; reset: number };

const hits = new Map<string, Bucket>();
const MAX_TRACKED_KEYS = 50_000;
let nextSweepAt = 0;

/** Drop expired buckets so the map cannot grow without bound. */
function sweep(now: number) {
  if (now < nextSweepAt && hits.size < MAX_TRACKED_KEYS) return;
  nextSweepAt = now + 60_000;
  for (const [key, bucket] of hits) {
    if (bucket.reset < now) hits.delete(key);
  }
  // Hard cap: if a flood of unique keys is still live, evict the oldest entries.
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

export function assertRateLimit(key: string, limit: number, windowMs: number) {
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

/** Forget a key, for example after a successful sign-in. */
export function resetRateLimit(key: string) {
  hits.delete(key);
}

/** Test helper. */
export function clearRateLimits() {
  hits.clear();
  nextSweepAt = 0;
}
