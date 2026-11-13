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
  MONGODB_URI: mongo.getUri("clinic_queue"),
  REDIS_URL: `redis://${await redis.getHost()}:${await redis.getPort()}`,
  SESSION_SECRET: randomBytes(32).toString("hex"),
  CRON_SECRET: randomBytes(16).toString("hex"),
  // Reminders would fire on their own clock and make runs differ.
  CRON_INTERVAL_MINUTES: "0",
  WEB_ORIGIN: deskOrigin,
  APP_BASE_URL: "http://localhost:3000",
  CLINIC_APP_URL: deskOrigin,
  API_PUBLIC_URL: `http://localhost:${port}`,
  TRUST_PROXY: "false",
});
// No real WhatsApp, payment, or mail credentials, even if the shell has them.
for (const key of Object.keys(process.env)) {
  if (/^(WHATSAPP_|RAZORPAY_|RESEND_|R2_|BOOTSTRAP_ADMIN_|PROXY_SHARED_SECRET)/.test(key)) delete process.env[key];
}

async function stop() {
  await redis.stop().catch(() => undefined);
  await mongo.stop().catch(() => undefined);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop().finally(() => process.exit(0)));

await import("../server.ts");
