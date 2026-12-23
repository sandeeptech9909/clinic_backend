import { Redis } from "ioredis";

/**
 * What changed, per clinic. Every write to a clinic's data bumps a topic's version (see the change
 * feed). The desk asks for these versions and refetches a list only when its version moved, and
 * cached reads carry the version in their key, so a write makes the old cached copy unreachable
 * at once: nothing has to be deleted by hand, and stale entries simply expire.
 */
export const SYNC_TOPICS = ["queue", "doctors", "messages", "inbox", "settings", "support"] as const;
export type SyncTopic = (typeof SYNC_TOPICS)[number];
export type SyncVersions = Record<SyncTopic, number> & { epoch: number };

let redis: Redis | null = null;
/**
 * Cached reads are safe only while the change feed is watching: without it a write from the bot or
 * the scheduler would not move a version. Off (read straight from the database) until it starts.
 */
let cacheLive = false;
/** Set while the server stops: no request may be held open any more. */
let stopping = false;

export function setCacheLive(live: boolean) {
  cacheLive = live;
}
const memoryVersions = new Map<string, Map<string, number>>();
const memoryCache = new Map<string, { value: string; expiresAt: number }>();
const MAX_MEMORY_ENTRIES = 5_000;
/** Bumped when the feed restarts: events may have been missed, so every client refetches once. */
const GLOBAL = "__global__";
/** ClinicTurn's own console (admin inbox, support queue) keeps its versions under this scope. */
export const PLATFORM_SCOPE = "__platform__";

export function configureSyncRedis(redisUrl: string | undefined) {
  stopping = false;
  if (redis) {
    void redis.quit().catch(() => undefined);
    redis = null;
  }
  if (!redisUrl?.trim()) return;
  redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 800, lazyConnect: true, enableOfflineQueue: false });
  redis.on("error", () => undefined);
}

export async function closeSyncRedis() {
  const client = redis;
  redis = null;
  await client?.quit().catch(() => undefined);
}

async function ready() {
  if (!redis) return null;
  try {
    if (redis.status !== "ready") await redis.connect().catch(() => undefined);
    return redis.status === "ready" ? redis : null;
  } catch {
    return null;
  }
}

/** Requests held open until something changes, by scope. */
const waiting = new Map<string, Set<() => void>>();

function wake(scope: string) {
  const scopes = scope === GLOBAL ? [...waiting.keys()] : [scope];
  for (const key of scopes) for (const done of [...(waiting.get(key) ?? [])]) done();
}

/** Answers every held request at once (the server is stopping). */
export function releaseSyncWaiters() {
  stopping = true;
  wake(GLOBAL);
}

/** Resolves on the next change in this scope, after `ms`, or when the caller goes away. */
function nextChange(scope: string, ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const row = waiting.get(scope) ?? new Set<() => void>();
    waiting.set(scope, row);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      row.delete(done);
      if (row.size === 0 && waiting.get(scope) === row) waiting.delete(scope);
      resolve();
    };
    const timer = setTimeout(done, ms);
    row.add(done);
    if (signal?.aborted) done();
    else signal?.addEventListener("abort", done, { once: true });
  });
}

export type SyncAnswer = SyncVersions & { stamp: string };

async function syncAnswer(scope: string): Promise<SyncAnswer> {
  const versions = await clinicVersions(scope);
  return { ...versions, stamp: [scope, versions.epoch, ...SYNC_TOPICS.map((topic) => versions[topic])].join(".") };
}

/** Another API instance's change is only in Redis, so a held request looks there this often. */
const RECHECK_MS = 5_000;
/** One save moves several versions a moment apart: wait for them, so the desk is told once. */
const SETTLE_MS = 150;

/**
 * The versions of a scope. With `since` (the `stamp` of the last answer) the answer waits until
 * something changed or `holdMs` passed, so an open desk hears of a change at once without asking
 * again and again.
 */
export async function versionsAfter(scope: string, since: string | undefined, options: { holdMs: number; signal?: AbortSignal }): Promise<SyncAnswer> {
  const end = Date.now() + options.holdMs;
  for (;;) {
    const left = end - Date.now();
    // Listen before reading, so a change between the two is not missed.
    const change = since && left > 0 ? nextChange(scope, Math.min(left, RECHECK_MS), options.signal) : null;
    const answer = await syncAnswer(scope);
    if (!change) return answer;
    if (answer.stamp !== since) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      return syncAnswer(scope);
    }
    await change;
    if (options.signal?.aborted || stopping) return answer;
  }
}

function bumpMemory(scope: string, topics: readonly string[]) {
  const row = memoryVersions.get(scope) ?? new Map<string, number>();
  for (const topic of topics) row.set(topic, (row.get(topic) ?? 0) + 1);
  memoryVersions.set(scope, row);
}

/** Marks topics of a clinic as changed. Never throws: a missed bump only delays a refresh. */
export async function bumpClinic(clinicId: string, topics: readonly SyncTopic[]) {
  if (!clinicId || topics.length === 0) return;
  bumpMemory(clinicId, topics);
  const client = await ready();
  if (!client) return wake(clinicId);
  try {
    const pipeline = client.pipeline();
    for (const topic of topics) pipeline.hincrby(`sync:${clinicId}`, topic, 1);
    pipeline.pexpire(`sync:${clinicId}`, 7 * 24 * 60 * 60 * 1000);
    await pipeline.exec();
  } catch {
    // Memory still moved, so this instance's readers see the change.
  }
  wake(clinicId);
}

/** Every clinic refetches everything once (used after the change feed reconnects). */
export async function bumpEveryone() {
  bumpMemory(GLOBAL, ["epoch"]);
  const client = await ready();
  await client?.hincrby(`sync:${GLOBAL}`, "epoch", 1).catch(() => undefined);
  wake(GLOBAL);
}

export async function clinicVersions(clinicId: string): Promise<SyncVersions> {
  const fromMemory = (scope: string) => Object.fromEntries(memoryVersions.get(scope) ?? []);
  let own: Record<string, string | number> = fromMemory(clinicId);
  let global: Record<string, string | number> = fromMemory(GLOBAL);
  const client = await ready();
  if (client) {
    try {
      const [shared, sharedGlobal] = await Promise.all([client.hgetall(`sync:${clinicId}`), client.hgetall(`sync:${GLOBAL}`)]);
      // Redis is the shared truth across API instances; memory covers a Redis blip.
      own = { ...own, ...Object.fromEntries(Object.entries(shared).map(([key, value]) => [key, Math.max(Number(value), Number(own[key] ?? 0))])) };
      global = { ...global, ...sharedGlobal };
    } catch {
      // Memory versions answer.
    }
  }
  const versions = Object.fromEntries(SYNC_TOPICS.map((topic) => [topic, Number(own[topic] ?? 0)])) as Record<SyncTopic, number>;
  return { ...versions, epoch: Number(global.epoch ?? 0) };
}

/**
 * A read served from cache while its topics are unchanged. The key includes the topic versions,
 * so the first read after a write always goes to the database.
 */
export async function cachedRead<T>(
  clinicId: string,
  topics: readonly SyncTopic[],
  key: string,
  ttlMs: number,
  load: () => Promise<T>,
): Promise<T> {
  if (!cacheLive) return load();
  const versions = await clinicVersions(clinicId);
  const stamp = [versions.epoch, ...topics.map((topic) => versions[topic])].join(".");
  const cacheKey = `cache:${clinicId}:${key}:${stamp}`;
  const now = Date.now();
  const client = await ready();
  if (client) {
    try {
      const hit = await client.get(cacheKey);
      if (hit !== null) return JSON.parse(hit) as T;
    } catch {
      // Fall through to the database.
    }
  } else {
    const hit = memoryCache.get(cacheKey);
    if (hit && hit.expiresAt > now) return JSON.parse(hit.value) as T;
  }
  const value = await load();
  const serialized = JSON.stringify(value);
  if (client) {
    await client.set(cacheKey, serialized, "PX", ttlMs).catch(() => undefined);
  } else {
    if (memoryCache.size >= MAX_MEMORY_ENTRIES) {
      for (const [entryKey, entry] of memoryCache) if (entry.expiresAt <= now) memoryCache.delete(entryKey);
      if (memoryCache.size >= MAX_MEMORY_ENTRIES) memoryCache.clear();
    }
    memoryCache.set(cacheKey, { value: serialized, expiresAt: now + ttlMs });
  }
  return value;
}

/**
 * A clinic deleted for good leaves nothing here: its versions and cached lists (which hold patient
 * names) go at once instead of waiting to expire. Never throws: the entries still expire.
 */
export async function forgetClinic(clinicId: string) {
  if (!clinicId) return;
  const prefix = `cache:${clinicId}:`;
  memoryVersions.delete(clinicId);
  for (const key of memoryCache.keys()) if (key.startsWith(prefix)) memoryCache.delete(key);
  const client = await ready();
  if (!client) return;
  try {
    await client.unlink(`sync:${clinicId}`);
    // SCAN walks in small steps, so other requests are not held up as KEYS would.
    let cursor = "0";
    do {
      const [next, keys] = await client.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 500);
      if (keys.length > 0) await client.unlink(...keys);
      cursor = next;
    } while (cursor !== "0");
  } catch {
    // Redis blip: what is left expires on its own.
  }
}

/** Tests start clean. */
export function resetSyncMemory() {
  memoryVersions.clear();
  memoryCache.clear();
}
