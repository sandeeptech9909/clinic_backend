/**
 * How many MongoDB round trips each desk API call makes, and how long it takes locally.
 * In production every round trip also pays the network delay to the database, so this count is
 * what makes a call slow there. Uses a throwaway database like the end-to-end server.
 *
 *   node src/infra/bench-api.ts
 */
import { randomBytes } from "node:crypto";
import { Collection, FindCursor, AggregationCursor } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { RedisMemoryServer } from "redis-memory-server";

// Count every operation that goes to the database.
let calls = 0;
const ops = ["findOne", "insertOne", "insertMany", "updateOne", "updateMany", "deleteOne", "deleteMany", "countDocuments", "estimatedDocumentCount", "distinct", "findOneAndUpdate", "findOneAndDelete", "bulkWrite", "replaceOne"] as const;
for (const name of ops) {
  const proto = Collection.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = proto[name]!;
  proto[name] = function (this: unknown, ...args: unknown[]) {
    calls += 1;
    return original.apply(this, args);
  };
}
for (const Cursor of [FindCursor, AggregationCursor]) {
  const proto = Cursor.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = proto.toArray!;
  proto.toArray = function (this: unknown, ...args: unknown[]) {
    calls += 1;
    return original.apply(this, args);
  };
}

const port = 3199;
const mongo = await MongoMemoryReplSet.create({ replSet: { name: "bench", count: 1, dbName: "clinic_queue", storageEngine: "wiredTiger" } });
const redis = await RedisMemoryServer.create({ autoStart: true });
Object.assign(process.env, {
  NODE_ENV: "development",
  BIND_ADDRESS: "127.0.0.1",
  PORT: String(port),
  MONGODB_URI: mongo.getUri("clinic_queue"),
  REDIS_URL: `redis://${await redis.getHost()}:${await redis.getPort()}`,
  SESSION_SECRET: randomBytes(32).toString("hex"),
  CRON_SECRET: randomBytes(16).toString("hex"),
  CRON_INTERVAL_MINUTES: "0",
  WEB_ORIGIN: "http://localhost:3107",
  APP_BASE_URL: "http://localhost:3000",
  CLINIC_APP_URL: "http://localhost:3107",
  API_PUBLIC_URL: `http://localhost:${port}`,
  TRUST_PROXY: "false",
});
for (const key of Object.keys(process.env)) {
  if (/^(WHATSAPP_|RAZORPAY_|RESEND_|SMTP_|R2_|BOOTSTRAP_ADMIN_|PROXY_SHARED_SECRET)/.test(key)) delete process.env[key];
}
await import("../server.ts");
const API = `http://localhost:${port}`;
for (let i = 0; i < 50; i += 1) {
  try {
    if ((await fetch(`${API}/health`)).ok) break;
  } catch {
    /* not up yet */
  }
  await new Promise((done) => setTimeout(done, 200));
}

async function token(email: string, password: string) {
  const response = await fetch(`${API}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  return ((await response.json()) as { token: string }).token;
}
const roles = {
  owner: await token("owner@cityclinic.test", "owner12345"),
  desk: await token("desk@cityclinic.test", "desk12345"),
  doctor: await token("doctor@cityclinic.test", "doctor12345"),
};
const auth = (role: keyof typeof roles) => ({ authorization: `Bearer ${roles[role]}` });
const doctors = (await (await fetch(`${API}/doctors`, { headers: auth("desk") })).json()) as { doctors?: Array<{ id: string }> } | Array<{ id: string }>;
const doctorId = (Array.isArray(doctors) ? doctors : doctors.doctors ?? [])[0]!.id;
const patients = (await (await fetch(`${API}/patients/page`, { headers: auth("desk") })).json()) as { items: Array<{ id: string }> };
const patientId = patients.items[0]!.id;
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

const paths: Array<[keyof typeof roles, string]> = [
  ["desk", "/auth/me"],
  ["desk", "/sync"],
  ["desk", `/queue?doctorId=${doctorId}&date=${today}`],
  ["desk", "/dashboard/overview"],
  ["desk", "/appointments"],
  ["desk", "/doctors"],
  ["desk", "/patients/page"],
  ["desk", `/patients/${patientId}`],
  ["doctor", `/patients/${patientId}/history`],
  ["desk", "/messages"],
  ["desk", "/inbox"],
  ["owner", `/reports/summary?from=${today}&to=${today}`],
  ["owner", "/dashboard/day-close"],
  ["owner", "/staff"],
  ["owner", "/clinic/credits"],
  ["doctor", `/queue?doctorId=${doctorId}&date=${today}`],
  ["doctor", "/rx-templates"],
];
const rows: Array<{ path: string; role: string; status: number; dbCalls: number; ms: number; kb: number; enc: string }> = [];
for (const [role, path] of paths) {
  // Second call: warm caches, which is what a busy desk sees most of the time.
  await fetch(`${API}${path}`, { headers: auth(role) });
  await new Promise((done) => setTimeout(done, 20));
  calls = 0;
  const started = performance.now();
  const response = await fetch(`${API}${path}`, { headers: { ...auth(role), "accept-encoding": "br, gzip" } });
  const body = await response.arrayBuffer();
  rows.push({ path: path.split("?")[0]!.slice(0, 30), role, status: response.status, dbCalls: calls, ms: Math.round(performance.now() - started), kb: Math.round(body.byteLength / 102.4) / 10, enc: response.headers.get("content-encoding") ?? "-" });
}
console.table(rows);
await redis.stop().catch(() => undefined);
await mongo.stop().catch(() => undefined);
process.exit(rows.every((row) => row.status === 200) ? 0 : 1);
