/**
 * The API for end-to-end tests: a throwaway MongoDB replica set and Redis, the demo clinic seeded
 * fresh, the mock WhatsApp sender, and no `.env`. It never touches the development database.
 *
 *   node src/infra/e2e-server.ts        (Playwright in clinic_frontend starts this itself)
 */
import { randomBytes } from "node:crypto";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { RedisMemoryServer } from "redis-memory-server";

const port = Number(process.env.E2E_API_PORT ?? 3110);
const deskOrigin = process.env.E2E_DESK_ORIGIN ?? "http://localhost:3102";

const mongo = await MongoMemoryReplSet.create({
  replSet: { name: "e2e", count: 1, dbName: "clinic_queue", storageEngine: "wiredTiger" },
});
const redis = await RedisMemoryServer.create({ autoStart: true });

Object.assign(process.env, {
  NODE_ENV: "development",
  PORT: String(port),
  BIND_ADDRESS: "127.0.0.1",
  MONGODB_URI: mongo.getUri("clinic_queue"),
  REDIS_URL: `redis://${await redis.getHost()}:${await redis.getPort()}`,
  SESSION_SECRET: randomBytes(32).toString("hex"),
  CRON_SECRET: randomBytes(16).toString("hex"),
  // Reminders would fire on their own clock and make runs differ.
  CRON_INTERVAL_MINUTES: "0",
  // E2E_EXTRA_ORIGINS lets a second app (the public booking site) call this API in a run.
  WEB_ORIGIN: [deskOrigin, ...(process.env.E2E_EXTRA_ORIGINS ?? "").split(",").filter(Boolean)].join(","),
  APP_BASE_URL: process.env.E2E_PUBLIC_ORIGIN || "http://localhost:3000",
  CLINIC_APP_URL: deskOrigin,
  API_PUBLIC_URL: `http://localhost:${port}`,
  TRUST_PROXY: "false",
  // The signup flow stays tested, although it is closed in production.
  SELF_SIGNUP: "open",
});
// No real WhatsApp, payment, or mail credentials, even if the shell has them.
for (const key of Object.keys(process.env)) {
  if (/^(WHATSAPP_|RAZORPAY_|RESEND_|R2_|ANTHROPIC_|AWS_|SMTP_|BOOTSTRAP_ADMIN_|PROXY_SHARED_SECRET)/.test(key)) delete process.env[key];
}

async function stop() {
  await redis.stop().catch(() => undefined);
  await mongo.stop().catch(() => undefined);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop().finally(() => process.exit(0)));

await import("../server.ts");

// The seeded doctors work Monday to Saturday mornings. Tests must not depend on the day or hour
// they run, so in this throwaway database every doctor works every day, all day.
const { collection } = await import("../db/database.ts");
const { replaceSchedules } = await import("../repositories/doctor.repository.ts");
for (let attempt = 0; attempt < 50; attempt += 1) {
  const doctors = await collection<{ _id: string }>("doctors").find({}).toArray().catch(() => []);
  if (doctors.length > 0) {
    for (const doctor of doctors) {
      await replaceSchedules(
        doctor._id,
        [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 200 })),
      );
    }
    console.log(`[e2e] ${doctors.length} doctors open every day, all day`);
    break;
  }
  await new Promise((done) => setTimeout(done, 200));
}
