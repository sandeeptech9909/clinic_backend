import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { UnrecoverableError } from "bullmq";
import { Redis } from "ioredis";
import { RedisMemoryServer } from "redis-memory-server";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";
import { assertRateLimit, closeRateLimitRedis, configureRateLimitRedis } from "../lib/rate-limit.ts";
import { bumpClinic, cachedRead, closeSyncRedis, configureSyncRedis, setCacheLive } from "../lib/sync-cache.ts";
import { createWhatsAppQueue, startWhatsAppWorker } from "../queue/whatsapp.queue.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { hardDeleteClinic } from "../repositories/clinic-lifecycle.repository.ts";
import { redisMemory } from "../repositories/health.repository.ts";
import { redisFilling } from "../services/cron/system-alerts.ts";

describe("Redis does not fill up", () => {
  let server: RedisMemoryServer;
  let url = "";
  let redis: Redis;

  before(async () => {
    server = await RedisMemoryServer.create({ autoStart: true });
    url = `redis://${await server.getHost()}:${await server.getPort()}`;
    redis = new Redis(url);
    configureSyncRedis(url);
    configureRateLimitRedis(url);
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    setCacheLive(true);
  });
  after(async () => {
    setCacheLive(false);
    await closeSyncRedis();
    await closeRateLimitRedis();
    redis.disconnect();
    await server.stop();
    await closeDatabase();
  });

  test("a sent message and a failed one both leave no job behind, and the event log stays short", async () => {
    const done = new Set<string>();
    const queue = createWhatsAppQueue(url);
    const worker = startWhatsAppWorker(url, async (id) => {
      done.add(id);
      if (id === "m-0") throw new UnrecoverableError("never");
    });
    const total = 1_500;
    try {
      for (let start = 0; start < total; start += 100) {
        await Promise.all(Array.from({ length: 100 }, (_, index) => queue.enqueue(`m-${start + index}`)));
      }
      const jobs = async () => (await redis.keys("bull:whatsapp:m-*")).length;
      const end = Date.now() + 20_000;
      while ((done.size < total || (await jobs()) > 0) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(done.size, total);
      assert.equal(await jobs(), 0);
      assert.equal(await redis.zcard("bull:whatsapp:completed"), 0);
      assert.equal(await redis.zcard("bull:whatsapp:failed"), 0);
      // Redis trims a stream in blocks, so it may run a little over 500.
      assert.ok((await redis.xlen("bull:whatsapp:events")) <= 700);
    } finally {
      await worker.close();
      await queue.close();
    }
  });

  test("cached lists, versions and rate limits all expire on their own", async () => {
    await assertRateLimit("cleanup", 5, 60_000);
    await bumpClinic("some-clinic", ["queue"]);
    await cachedRead("some-clinic", ["queue"], "list", 60_000, async () => ["Asha"]);
    const keys = (await redis.keys("*")).filter((key) => !key.startsWith("bull:"));
    assert.ok(keys.length >= 3);
    for (const key of keys) assert.ok((await redis.pttl(key)) > 0, `${key} never expires`);
  });

  test("a clinic deleted for good is gone from Redis at once; other clinics stay", async () => {
    const clinicId = (await findClinicBySlug("city-clinic"))!.id;
    await bumpClinic(clinicId, ["queue"]);
    for (let index = 0; index < 1_200; index += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, n) => cachedRead(clinicId, ["queue"], `day-${index + n}`, 60_000, async () => ["Asha Patel"])));
    }
    assert.equal((await redis.keys(`*${clinicId}*`)).length, 1_201);
    await hardDeleteClinic(clinicId);
    assert.deepEqual(await redis.keys(`*${clinicId}*`), []);
    assert.equal((await redis.keys("*some-clinic*")).length, 2);
  });

  test("the team is warned before Redis is full, with or without a limit", async () => {
    const mb = 1024 * 1024;
    await redis.config("SET", "maxmemory", String(256 * mb));
    const memory = (await redisMemory(url))!;
    assert.equal(memory.limit, 256 * mb);
    assert.ok(memory.used > 0);
    assert.equal(redisFilling(memory), false);
    assert.equal(redisFilling({ used: 200 * mb, limit: 256 * mb }), true);
    assert.equal(redisFilling({ used: 200 * mb, limit: 0 }), true);
    assert.equal(redisFilling({ used: 5 * mb, limit: 0 }), false);
    assert.equal(await redisMemory("redis://127.0.0.1:1"), null);
  });
});
