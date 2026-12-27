import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { UnrecoverableError } from "bullmq";
import { Redis } from "ioredis";
import { RedisMemoryServer } from "redis-memory-server";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { assertRateLimit, closeRateLimitRedis, configureRateLimitRedis } from "../lib/rate-limit.ts";
import { bumpClinic, cachedRead, closeSyncRedis, configureSyncRedis, setCacheLive } from "../lib/sync-cache.ts";
import { createWhatsAppQueue, startWhatsAppWorker } from "../queue/whatsapp.queue.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { findPendingFollowUpRecalls } from "../repositories/appointment.repository.ts";
import { softDeletePatient } from "../repositories/patient.repository.ts";
import { applyClinicAccessHold, hardDeleteClinic, softDeleteDoctor } from "../repositories/clinic-lifecycle.repository.ts";
import { setMessageJobRemover } from "../repositories/stop-work.repository.ts";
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

  test("closing or deleting an account stops its waiting messages and takes their jobs out of Redis", async () => {
    const queue = createWhatsAppQueue(url);
    setMessageJobRemover((ids) => queue.remove(ids));
    const put = async (id: string, clinicId: string) => {
      await collection("messages").insertOne({ _id: id, clinicId, appointmentId: null, direction: "out", status: "queued", template: "x", attempts: 0, createdAt: new Date().toISOString() } as never);
      await queue.enqueue(id);
    };
    const job = (id: string) => redis.exists(`bull:whatsapp:${id}`);
    try {
      for (const id of ["shut", "gone", "open"]) await collection("clinics").insertOne({ _id: id, name: id, slug: `stop-${id}`, status: "active" } as never);
      await put("w-shut", "shut");
      await put("w-gone", "gone");
      await put("w-open", "open");
      await collection("mail_outbox").insertOne({ _id: "mail-shut", clinicId: "shut", status: "failed", retryable: true, retryAttempts: 0, nextRetryAt: new Date().toISOString() } as never);

      await applyClinicAccessHold("shut", "suspended" as never, "active");
      await hardDeleteClinic("gone");

      const row = await collection<{ status: string; error: string }>("messages").findOne({ _id: "w-shut" } as never);
      assert.equal(row?.status, "failed");
      assert.match(row!.error, /suspended/);
      assert.equal((await collection<{ nextRetryAt: string | null }>("mail_outbox").findOne({ _id: "mail-shut" } as never))?.nextRetryAt, null);
      assert.equal(await collection("messages").countDocuments({ clinicId: "gone" } as never), 0);
      assert.deepEqual([await job("w-shut"), await job("w-gone"), await job("w-open")], [0, 0, 1]);
    } finally {
      setMessageJobRemover(null);
      await queue.close();
    }
  });

  test("deleting one patient or doctor clears only their messages; family on the same number, other doctors and clinics keep theirs", async () => {
    const queue = createWhatsAppQueue(url);
    setMessageJobRemover((ids) => queue.remove(ids));
    const phone = "+919800012345";
    const put = async (id: string, clinicId: string, appointmentId: string | null, name: string) => {
      await collection("messages").insertOne({ _id: id, clinicId, appointmentId, to: phone, direction: "out", status: "queued", template: "x", templateParams: [name], attempts: 0, createdAt: new Date().toISOString() } as never);
      await queue.enqueue(id);
    };
    const left = async (id: string) => {
      const row = await collection<{ status: string; to: string | null }>("messages").findOne({ _id: id } as never);
      return [row?.status, Boolean(row?.to), await redis.exists(`bull:whatsapp:${id}`)];
    };
    const kept = ["queued", true, 1];
    const followUp = { followUpDate: "2026-12-28", followUpStatus: "pending" };
    try {
      await collection("clinics").insertOne({ _id: "fam", name: "fam", slug: "fam", status: "active" } as never);
      for (const id of ["dr-a", "dr-b"]) await collection("doctors").insertOne({ _id: id, clinicId: "fam", name: id, isActive: true, deletedAt: null } as never);
      for (const [id, name] of [["p-asha", "Asha"], ["p-ravi", "Ravi"]]) await collection("patients").insertOne({ _id: id, clinicId: "fam", name, nameKey: name, phoneE164: phone, deletedAt: null } as never);
      for (const [id, patientId, doctorId] of [["v-asha", "p-asha", "dr-a"], ["v-ravi", "p-ravi", "dr-b"]])
        await collection("appointments").insertOne({ _id: id, clinicId: "fam", patientId, doctorId, visitDate: "2026-12-20", tokenNo: id === "v-asha" ? 1 : 2, status: "done", deletedAt: null, ...followUp } as never);
      await put("m-asha", "fam", "v-asha", "Asha");
      await put("m-asha-recall", "fam", null, "Asha");
      await put("m-ravi", "fam", "v-ravi", "Ravi");
      await put("m-ravi-recall", "fam", null, "Ravi");
      await put("m-other-clinic", "some-other", null, "Asha");

      await softDeletePatient("fam", "p-asha", new Date().toISOString());
      for (const id of ["m-asha", "m-asha-recall"]) assert.deepEqual(await left(id), ["failed", false, 0], id);
      for (const id of ["m-ravi", "m-ravi-recall", "m-other-clinic"]) assert.deepEqual(await left(id), kept, id);
      // The reminders still to come: none for the deleted patient, the family member's is there.
      const due = await findPendingFollowUpRecalls("fam", "2026-12-29", "2026-12-21");
      assert.deepEqual(due.map((row) => row.id), ["v-ravi"]);

      await put("m-asha-2", "fam", "v-asha", "x");
      await softDeleteDoctor("fam", "dr-a");
      assert.deepEqual(await left("m-asha-2"), ["failed", true, 0]);
      assert.deepEqual(await left("m-ravi"), kept, "the other doctor's patient");
      await softDeleteDoctor("fam", "dr-b");
      assert.equal((await left("m-ravi"))[0], "failed");
      assert.deepEqual(await left("m-ravi-recall"), kept, "a recall that is not about a visit with the doctor");
      assert.deepEqual(await left("m-other-clinic"), kept);
    } finally {
      setMessageJobRemover(null);
      await queue.close();
    }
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
