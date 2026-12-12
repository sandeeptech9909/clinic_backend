import { z } from "zod/v4";

const LOCAL_SESSION_SECRET = "local-session-secret";
const LOCAL_CRON_SECRET = "local-cron-secret";
const LOCAL_VERIFY_TOKEN = "local-whatsapp-verify";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]),
  PORT: z.number().int().positive(),
  WEB_ORIGINS: z.array(z.url()).min(1),
  APP_BASE_URL: z.url(),
  CLINIC_APP_URL: z.url(),
  ADMIN_APP_URL: z.url(),
  API_PUBLIC_URL: z.url(),
  SESSION_SECRET: z.string().min(8),
  CRON_SECRET: z.string().min(8),
  CRON_INTERVAL_MINUTES: z.number().int().min(0).max(1440),
  MONGODB_URI: z.string().min(1),
  REDIS_URL: z.string().min(1),
  /** false, true (trust every hop; avoid in production), or how many proxies sit in front of the API. */
  TRUST_PROXY: z.union([z.boolean(), z.number().int().min(1).max(10)]),
  /** Shared with the clinic app's server so it can pass the real visitor IP through its /backend proxy. */
  PROXY_SHARED_SECRET: z.string().min(24).optional(),
  PUBLIC_QUEUE_EXPOSE_NAMES: z.boolean(),
  BOOTSTRAP_ADMIN_EMAIL: z.email().optional(),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().min(12).optional(),
  /**
   * One-shot: on API boot, set this as the password for BOOTSTRAP_ADMIN_EMAIL (or the first
   * superadmin). Remove it from .env after the next successful restart.
   */
  ADMIN_SET_PASSWORD: z.string().min(12).optional(),
  /**
   * One-shot: mark existing unpaid trial clinics / labs / dental labs as needing ClinicTurn admin
   * approval (same as new registration). Remove after a successful restart.
   */
  BACKFILL_REQUIRES_ADMIN_APPROVAL: z.boolean().default(false),
  WHATSAPP_TOKEN: z.string().min(1).optional(),
  WHATSAPP_PHONE_NUMBER_ID: z.string().min(1).optional(),
  WHATSAPP_VERIFY_TOKEN: z.string().min(1).optional(),
  WHATSAPP_APP_SECRET: z.string().min(1).optional(),
  WHATSAPP_SHARED_PHONE: z.string().min(1).optional(),
  /** Shared Messaging Account / WABA id for ClinicTurn template submit + sync. */
  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().min(1).optional(),
  R2_ACCOUNT_ID: z.string().min(1).optional(),
  R2_ACCESS_KEY_ID: z.string().min(1).optional(),
  R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  R2_BUCKET_NAME: z.string().min(1).optional(),
  R2_PUBLIC_URL: z.string().min(1).optional(),
  RAZORPAY_KEY_ID: z.string().min(1).optional(),
  RAZORPAY_KEY_SECRET: z.string().min(1).optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().min(1).optional(),
});

export type Env = z.infer<typeof envSchema>;

function blankToUndefined(value: string | undefined) {
  if (value === undefined || value.trim() === "") return undefined;
  return value;
}

/** "1".."10" counts proxy hops; "true"/"false" as before. A hop count stops clients spoofing X-Forwarded-For. */
function trustProxy(value: string | undefined): boolean | number {
  const trimmed = value?.trim() ?? "";
  if (/^\d+$/.test(trimmed)) return Math.max(1, Math.min(10, Number(trimmed)));
  return flag(trimmed);
}

function flag(value: string | undefined) {
  return value === "1" || value?.toLowerCase() === "true";
}

function webOrigins(value: string | undefined) {
  const fallback = "http://localhost:3000,http://localhost:3002,http://localhost:3003";
  return (value && value.trim() ? value : fallback)
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

// Minutes between in-process reminder runs. 0 turns the scheduler off (use /cron/reminders instead).
function cronInterval(value: string | undefined) {
  if (value === undefined || value.trim() === "") return 5;
  const minutes = Number(value);
  return Number.isInteger(minutes) ? minutes : -1;
}

function nodeEnv(value: string | undefined): "development" | "test" | "production" {
  if (value === "production" || value === "test") return value;
  return "development";
}

function filled(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const quoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"));
  if (!quoted) return trimmed;
  const inner = trimmed.slice(1, -1).trim();
  return inner || undefined;
}

function firstFilled(source: NodeJS.ProcessEnv, names: string[]): string | undefined {
  for (const name of names) {
    const value = filled(source[name]);
    if (value) return value;
  }
  return undefined;
}

// A blank REDIS_URL is set, not missing, so ?? does not replace it. Railway also
// exposes the connection as separate host, port, and password variables.
export function resolveRedisUrl(source: NodeJS.ProcessEnv = process.env): string {
  const direct = firstFilled(source, ["REDIS_URL", "REDIS_PRIVATE_URL", "REDIS_PUBLIC_URL"]);
  if (direct) return direct;
  const host = firstFilled(source, ["REDISHOST", "REDIS_HOST"]);
  const port = firstFilled(source, ["REDISPORT", "REDIS_PORT"]);
  const password = firstFilled(source, ["REDISPASSWORD", "REDIS_PASSWORD"]);
  const user = firstFilled(source, ["REDISUSER", "REDIS_USER"]) ?? "default";
  if (host && port && password) {
    return `redis://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}`;
  }
  return "redis://127.0.0.1:6379";
}

/**
 * Refuse to boot in production with development defaults. Returns the problems found.
 */
export function productionProblems(env: Env): string[] {
  if (env.NODE_ENV !== "production") return [];
  const problems: string[] = [];
  if (env.SESSION_SECRET === LOCAL_SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    problems.push("SESSION_SECRET must be a random value of at least 32 characters");
  }
  if (env.CRON_SECRET === LOCAL_CRON_SECRET || env.CRON_SECRET.length < 16) {
    problems.push("CRON_SECRET must be a random value of at least 16 characters");
  }
  if (env.WHATSAPP_VERIFY_TOKEN === LOCAL_VERIFY_TOKEN) {
    problems.push("WHATSAPP_VERIFY_TOKEN must not use the local default");
  }
  if (env.WHATSAPP_TOKEN && !env.WHATSAPP_APP_SECRET) {
    problems.push("WHATSAPP_APP_SECRET is required so webhook signatures can be verified");
  }
  if (env.WEB_ORIGINS.some((origin) => origin.startsWith("http://localhost") || origin.startsWith("http://127."))) {
    problems.push("WEB_ORIGIN must list the deployed web app origins, not localhost");
  }
  if (env.RAZORPAY_KEY_ID && !(env.RAZORPAY_KEY_SECRET && env.RAZORPAY_WEBHOOK_SECRET)) {
    problems.push("RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET are required with RAZORPAY_KEY_ID, or paid plans never activate");
  }
  if (env.REDIS_URL.includes("127.0.0.1") || env.REDIS_URL.includes("localhost") || env.REDIS_URL.includes("REPLACE_")) {
    problems.push("REDIS_URL is empty or still a placeholder. Set the hosted Redis connection URL");
  }
  if (env.MONGODB_URI.includes("127.0.0.1") || env.MONGODB_URI.includes("localhost")) {
    problems.push("MONGODB_URI is missing. Set the Atlas connection string");
  }
  return problems;
}

export function loadEnv(): Env {
  const port = Number(process.env.PORT ?? 3010);
  const parsed = envSchema.safeParse({
    NODE_ENV: nodeEnv(process.env.NODE_ENV),
    PORT: port,
    WEB_ORIGINS: webOrigins(process.env.WEB_ORIGIN),
    APP_BASE_URL: process.env.APP_BASE_URL ?? "http://localhost:3000",
    CLINIC_APP_URL: blankToUndefined(process.env.CLINIC_APP_URL) ?? "http://localhost:3002",
    ADMIN_APP_URL: blankToUndefined(process.env.ADMIN_APP_URL) ?? "http://localhost:3003",
    API_PUBLIC_URL: blankToUndefined(process.env.API_PUBLIC_URL) ?? `http://localhost:${port}`,
    SESSION_SECRET: process.env.SESSION_SECRET ?? LOCAL_SESSION_SECRET,
    CRON_SECRET: process.env.CRON_SECRET ?? LOCAL_CRON_SECRET,
    CRON_INTERVAL_MINUTES: cronInterval(process.env.CRON_INTERVAL_MINUTES),
    MONGODB_URI: process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017/clinic_queue?replicaSet=testset",
    REDIS_URL: resolveRedisUrl(process.env),
    TRUST_PROXY: trustProxy(process.env.TRUST_PROXY),
    PROXY_SHARED_SECRET: blankToUndefined(process.env.PROXY_SHARED_SECRET),
    PUBLIC_QUEUE_EXPOSE_NAMES: flag(process.env.PUBLIC_QUEUE_EXPOSE_NAMES),
    BOOTSTRAP_ADMIN_EMAIL: blankToUndefined(process.env.BOOTSTRAP_ADMIN_EMAIL),
    BOOTSTRAP_ADMIN_PASSWORD: blankToUndefined(process.env.BOOTSTRAP_ADMIN_PASSWORD),
    ADMIN_SET_PASSWORD: blankToUndefined(process.env.ADMIN_SET_PASSWORD),
    BACKFILL_REQUIRES_ADMIN_APPROVAL: flag(process.env.BACKFILL_REQUIRES_ADMIN_APPROVAL),
    WHATSAPP_TOKEN: blankToUndefined(process.env.WHATSAPP_TOKEN),
    WHATSAPP_PHONE_NUMBER_ID: blankToUndefined(process.env.WHATSAPP_PHONE_NUMBER_ID),
    WHATSAPP_VERIFY_TOKEN: blankToUndefined(process.env.WHATSAPP_VERIFY_TOKEN),
    WHATSAPP_APP_SECRET: blankToUndefined(process.env.WHATSAPP_APP_SECRET),
    WHATSAPP_SHARED_PHONE: blankToUndefined(process.env.WHATSAPP_SHARED_PHONE),
    WHATSAPP_BUSINESS_ACCOUNT_ID: blankToUndefined(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID),
    R2_ACCOUNT_ID: blankToUndefined(process.env.R2_ACCOUNT_ID),
    R2_ACCESS_KEY_ID: blankToUndefined(process.env.R2_ACCESS_KEY_ID),
    R2_SECRET_ACCESS_KEY: blankToUndefined(process.env.R2_SECRET_ACCESS_KEY),
    // Deployed env files use R2_BUCKET and R2_PUBLIC_BASE_URL. Accept both spellings so uploads do
    // not silently fall back to the host's temporary disk.
    R2_BUCKET_NAME: firstFilled(process.env, ["R2_BUCKET_NAME", "R2_BUCKET"]),
    R2_PUBLIC_URL: firstFilled(process.env, ["R2_PUBLIC_URL", "R2_PUBLIC_BASE_URL"]),
    RAZORPAY_KEY_ID: blankToUndefined(process.env.RAZORPAY_KEY_ID),
    RAZORPAY_KEY_SECRET: blankToUndefined(process.env.RAZORPAY_KEY_SECRET),
    RAZORPAY_WEBHOOK_SECRET: blankToUndefined(process.env.RAZORPAY_WEBHOOK_SECRET),
  });

  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`Invalid environment: ${fields}`);
  }

  const problems = productionProblems(parsed.data);
  if (problems.length > 0) {
    throw new Error(`Unsafe production configuration:\n- ${problems.join("\n- ")}`);
  }

  return parsed.data;
}
