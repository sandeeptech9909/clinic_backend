import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { after, before, describe, it, mock } from "node:test";
import { RedisMemoryServer } from "redis-memory-server";
import { S3Client } from "@aws-sdk/client-s3";
import { buildApp } from "../app.ts";
import { loadEnv, type Env } from "../config/env.ts";
import { closeDatabase, openDatabase } from "../db/database.ts";
import { createStorageService } from "../services/storage/r2-storage.service.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PRIVATE = "https://abc123.r2.cloudflarestorage.com/clinic-turn";
let redisUrl = "";
const env = (publicUrl?: string) =>
  ({
    ...loadEnv(),
    MONGODB_URI: undefined,
    REDIS_URL: redisUrl,
    CRON_INTERVAL_MINUTES: 0,
    NODE_ENV: "test",
    API_PUBLIC_URL: "https://api.example.com",
    R2_ACCOUNT_ID: "abc123",
    R2_ACCESS_KEY_ID: "id",
    R2_SECRET_ACCESS_KEY: "secret",
    R2_BUCKET_NAME: "clinic-turn",
    R2_PUBLIC_URL: publicUrl,
  }) as unknown as Env;

describe("clinic images in a private bucket", () => {
  const bucket = new Map<string, Buffer>();
  const asked: string[] = [];
  let app: Awaited<ReturnType<typeof buildApp>>;
  let redis: RedisMemoryServer;

  before(async () => {
    mock.method(S3Client.prototype, "send", async (command: { constructor: { name: string }; input: { Key: string; Body?: Buffer } }) => {
      const { Key, Body } = command.input;
      if (command.constructor.name === "PutObjectCommand") {
        bucket.set(Key, Body!);
        return {};
      }
      asked.push(Key);
      const file = bucket.get(Key);
      if (!file) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return { Body: Readable.from([file]), ContentLength: file.length };
    });
    await openDatabase({ ephemeral: true });
    redis = await RedisMemoryServer.create({ autoStart: true });
    redisUrl = `redis://${await redis.getHost()}:${await redis.getPort()}`;
    app = await buildApp(env(PRIVATE));
    await app.ready();
  });
  after(async () => {
    await app.close();
    await redis.stop();
    await closeDatabase();
    mock.restoreAll();
    // The app's queue and cache clients can keep this file's process alive after the tests passed:
    // end it once the reporter has the results (same as route-auth.test.ts).
    setTimeout(() => process.exit(process.exitCode ?? 0), 1000);
  });

  it("an uploaded logo opens at the link that is saved, without a login", async () => {
    const { url } = await createStorageService(env(PRIVATE)).uploadClinicImage("clinic-1", "logo", PNG, "image/png");
    assert.match(url, /^https:\/\/api\.example\.com\/uploads\/clinics\/clinic-1\/logo-\d+\.png$/);
    const response = await app.inject({ url: new URL(url).pathname });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-type"], "image/png");
    assert.equal(response.headers["cross-origin-resource-policy"], "cross-origin");
    assert.deepEqual(response.rawPayload, PNG);
  });

  it("a doctor's photo opens too, and a missing one is a plain 404", async () => {
    const { url } = await createStorageService(env()).uploadDoctorPhoto("clinic-1", "doc-1", PNG, "image/png");
    assert.equal((await app.inject({ url: new URL(url).pathname })).statusCode, 200);
    assert.equal((await app.inject({ url: "/uploads/clinics/clinic-1/logo-1.png" })).statusCode, 404);
  });

  it("nothing but a clinic's images is ever read from the bucket", async () => {
    bucket.set("backups/db.png", PNG);
    asked.length = 0;
    for (const path of ["backups/db.png", "clinics/clinic-1/report.pdf", "clinics/clinic-1/..%2F..%2Fbackups%2Fdb.png", "clinics/a/b/c/d.png"]) {
      assert.equal((await app.inject({ url: `/uploads/${path}` })).statusCode, 404, path);
    }
    assert.deepEqual(asked, []);
  });

  it("a real public address is still used as it is", async () => {
    const { url } = await createStorageService(env("https://img.example.com/")).uploadClinicImage("clinic-1", "banner", PNG, "image/png");
    assert.match(url, /^https:\/\/img\.example\.com\/clinics\/clinic-1\/banner-/);
  });
});
