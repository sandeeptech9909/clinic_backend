import { returnLostProTrials } from "./services/clinic/plan-activation.ts";
import { alertDevelopers } from "./services/sync/developer-alerts.ts";
import { closeSyncRedis, configureSyncRedis } from "./lib/sync-cache.ts";
import { startChangeFeed } from "./services/sync/change-feed.ts";
import { registerWriteSync } from "./services/sync/write-sync.ts";
import { registerHttpHardening } from "./lib/http-hardening.ts";
import { randomUUID } from "node:crypto";
import cors from "@fastify/cors";
import { compressReply } from "./lib/compress-reply.ts";
import { PASSWORD_RULE_MESSAGES } from "./lib/validation.ts";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "@fastify/type-provider-zod";
import Fastify from "fastify";
import type { Env } from "./config/env.ts";
import { applyAdminSetPassword, backfillRequiresAdminApproval, openDatabase, seedIfEmpty } from "./db/database.ts";
import { AppError } from "./lib/errors.ts";
import { registerApiRoutes } from "./routes/api.route.ts";
import { createAuthService } from "./services/auth.service.ts";
import { createBookingService } from "./services/booking.service.ts";
import { createBotService } from "./services/bot.service.ts";
import { createCronService } from "./services/cron.service.ts";
import { createDoctorService } from "./services/doctor.service.ts";
import { createWhatsAppQueue, startWhatsAppWorker } from "./queue/whatsapp.queue.ts";
import { createHealthService } from "./services/health.service.ts";
import { createNotificationService } from "./services/notification.service.ts";
import { createQueueService } from "./services/queue.service.ts";
import { createWhatsAppProvider } from "./whatsapp/create-provider.ts";
import { createStorageService } from "./services/storage/r2-storage.service.ts";
import { setClinicFileRemover } from "./repositories/clinic-lifecycle.repository.ts";
import { setMessageJobRemover } from "./repositories/stop-work.repository.ts";
import { ensureLocalRedis, stopLocalRedis } from "./infra/ensure-infra.ts";
import { closeRateLimitRedis, configureRateLimitRedis } from "./lib/rate-limit.ts";
import { promoteSessionCookie } from "./lib/session-cookie.ts";
import { createReadStream, existsSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { contentTypeForExtension } from "./lib/image.ts";
import { signRxToken } from "./lib/rx-link.ts";
import { signInvoiceToken } from "./lib/invoice-link.ts";
import { configurePaymentReceiptNotify } from "./services/clinic/payment-receipt-notify.ts";
import { startInterval } from "./lib/scheduler.ts";
import { registerRawJsonBody } from "./lib/raw-body.ts";
import { isDuplicateKey } from "./db/database.ts";

/** Pick a short, safe validation message from Fastify/Zod issues (or null). */
function firstSafeValidationMessage(issues: unknown[]): string | null {
  for (const issue of issues) {
    if (!issue || typeof issue !== "object") continue;
    const message = "message" in issue && typeof issue.message === "string" ? issue.message.trim() : "";
    if (!message) continue;
    if (PASSWORD_RULE_MESSAGES.has(message)) return message;
    // Skip noisy/internal Zod paths; keep actionable field messages.
    if (message.length > 160) continue;
    if (/^(Required|Invalid input|Invalid type)/i.test(message) && message.length < 12) continue;
    return message;
  }
  // Fall back to a generic Required/Invalid if that is all we got.
  for (const issue of issues) {
    if (!issue || typeof issue !== "object") continue;
    const message = "message" in issue && typeof issue.message === "string" ? issue.message.trim() : "";
    if (message) return message.length > 160 ? "Invalid request" : message;
  }
  return null;
}

export async function buildApp(env: Env) {
  await openDatabase(env.MONGODB_URI ? { uri: env.MONGODB_URI } : {});
  await seedIfEmpty({
    // Demo clinic and demo logins exist for local development only.
    demo: env.NODE_ENV !== "production",
    demoDentalLab: env.NODE_ENV === "development",
    admin:
      env.BOOTSTRAP_ADMIN_EMAIL && env.BOOTSTRAP_ADMIN_PASSWORD
        ? { email: env.BOOTSTRAP_ADMIN_EMAIL, password: env.BOOTSTRAP_ADMIN_PASSWORD }
        : undefined,
  });

  // One-shot: set / reset the platform admin password from .env, then remove ADMIN_SET_PASSWORD.
  if (env.ADMIN_SET_PASSWORD) {
    await applyAdminSetPassword({
      email: env.BOOTSTRAP_ADMIN_EMAIL,
      password: env.ADMIN_SET_PASSWORD,
    });
  }

  // One-shot: existing production trial accounts also wait for Approve (then remove the env flag).
  if (env.BACKFILL_REQUIRES_ADMIN_APPROVAL) {
    await backfillRequiresAdminApproval().catch((error) =>
      console.error("[database] approval backfill failed:", error),
    );
  }

  // Once per clinic: give back free-trial days that an early Pro approval used to cut short.
  await returnLostProTrials().catch((error) => console.error("[PLAN] trial repair failed:", error));

  const app = Fastify({
    // Every log line and every response carries one id, so a desk error can be traced in the logs.
    // An incoming X-Request-Id is kept only if it looks like one of ours.
    genReqId: (request) => {
      const incoming = request.headers["x-request-id"];
      return typeof incoming === "string" && /^[A-Za-z0-9-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    },
    // Needed so rate limits see the real client IP behind a load balancer. Off unless configured,
    // because trusting X-Forwarded-For without a proxy lets clients spoof their address. A hop count
    // (TRUST_PROXY=1 behind one platform proxy) trusts only the address that proxy added.
    trustProxy:
      typeof env.TRUST_PROXY === "number"
        ? ((hops: number) => (_address: string, hop: number) => hop < hops)(env.TRUST_PROXY)
        : env.TRUST_PROXY,
    logger: {
      serializers: {
        req(request) {
          const path = request.url.split("?")[0] ?? request.url;
          return { method: request.method, url: path };
        },
      },
    },
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  registerRawJsonBody(app);
  registerHttpHardening(app);

  app.addHook("onSend", async (request, reply) => {
    reply.header("X-Request-Id", request.id);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (env.NODE_ENV === "production") {
      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    // API responses carry patient and staff data. Do not let shared caches keep them.
    if (!reply.hasHeader("Cache-Control")) reply.header("Cache-Control", "no-store");
  });

  // Compress JSON and text replies: lists of patients, visits and templates shrink 5-10x, which
  // matters on clinic Wi-Fi and phone data. Built-in zlib, so no extra dependency.
  app.addHook("onSend", async (request, reply, payload) => compressReply(request, reply, payload));

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.details ? { details: error.details } : {}),
      });
    }
    // A unique index rejected a concurrent duplicate (for example two bookings for the same slot).
    if (isDuplicateKey(error)) {
      return reply.status(409).send({ error: "That change conflicts with an existing record. Refresh and try again." });
    }
    if (typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === 413) {
      return reply.status(413).send({ error: "Request is too large" });
    }
    const statusCode =
      typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
        ? error.statusCode
        : 500;
    // Prefer a concrete validation message the person can fix (password rules, email, time format, etc.).
    const issues =
      typeof error === "object" && error !== null && "validation" in error && Array.isArray(error.validation)
        ? error.validation
        : [];
    const validationMessage = firstSafeValidationMessage(issues);
    if (statusCode < 500) return reply.status(statusCode).send({ error: validationMessage ?? "Invalid request" });
    // Server log only (never sent to the person): the stack says where it broke.
    request.log.error({
      statusCode,
      message: error instanceof Error ? error.message : "request failed",
      ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
    });
    // The person sees a plain sentence; the real reason goes to ClinicTurn's developers.
    void alertDevelopers({
      title: "API error",
      where: `${request.method} ${request.url.split("?")[0] ?? ""}`,
      message: error instanceof Error ? `${error.name}: ${error.message}` : "Unknown error",
      requestId: request.id,
    }).catch(() => undefined);
    return reply.status(500).send({ error: "Something went wrong on our side. Please try again.", requestId: request.id });
  });

  await app.register(cors, {
    origin: env.WEB_ORIGINS,
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization", "Cookie"],
    exposedHeaders: ["Set-Cookie", "X-Request-Id"],
    // Every call carries a sign-in header, so the browser asks permission first (an extra round
    // trip). Let it remember the answer for 2 hours (Chrome's ceiling) instead of every 5 seconds.
    maxAge: 7200,
  });

  // Clinic images: from the private R2 bucket, or from this disk when R2 is not set.
  const storage = createStorageService(env);
  const uploadsRoot = resolve(fileURLToPath(new URL("../data/uploads", import.meta.url)));
  app.get("/uploads/*", async (request, reply) => {
    const fileRelPath = (request.params as { "*": string })["*"];
    const fullPath = resolve(uploadsRoot, fileRelPath);
    // Resolve first, then require the result to stay inside the uploads folder.
    const inside = fullPath.startsWith(uploadsRoot + sep);
    const type = contentTypeForExtension(fullPath.split(".").pop() ?? "");
    if (!inside || !type) return reply.status(404).send({ error: "File not found" });
    const stored = await storage.openImage(fileRelPath);
    if (!stored && (!existsSync(fullPath) || !statSync(fullPath).isFile())) {
      return reply.status(404).send({ error: "File not found" });
    }
    reply.header("Content-Type", type);
    reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
    reply.header("Cross-Origin-Resource-Policy", "cross-origin");
    // A new upload gets a new name, so a browser may keep the old one.
    reply.header("Cache-Control", stored ? "public, max-age=31536000, immutable" : "public, max-age=86400");
    if (stored?.bytes !== undefined) reply.header("Content-Length", stored.bytes);
    return reply.send(stored ? stored.body : createReadStream(fullPath));
  });

  await ensureLocalRedis(env.REDIS_URL);
  configureRateLimitRedis(env.REDIS_URL);
  configureSyncRedis(env.REDIS_URL);
  app.addHook("onRequest", async (request) => {
    promoteSessionCookie(request);
  });
  const jobs = createWhatsAppQueue(env.REDIS_URL);
  const notifications = createNotificationService(createWhatsAppProvider(env), env.APP_BASE_URL, jobs);
  const worker = startWhatsAppWorker(env.REDIS_URL, (messageId) => notifications.sendOne(messageId));
  app.addHook("onClose", async () => {
    await worker.close();
    await jobs.close();
    await closeRateLimitRedis();
    await closeSyncRedis();
    await stopLocalRedis();
  });
  const booking = createBookingService(notifications);
  const doctors = createDoctorService(notifications);
  const queue = createQueueService(booking, notifications, {
    publicQueueExposeNames: env.PUBLIC_QUEUE_EXPOSE_NAMES,
    rxLink: (appointmentId) =>
      `${env.API_PUBLIC_URL.replace(/\/$/, "")}/public/rx?token=${signRxToken(appointmentId, env.SESSION_SECRET)}`,
    invoiceLink: (appointmentId) =>
      `${env.API_PUBLIC_URL.replace(/\/$/, "")}/public/invoice?t=${signInvoiceToken(appointmentId, env.SESSION_SECRET)}`,
  });
  configurePaymentReceiptNotify({
    notifications,
    sessionSecret: env.SESSION_SECRET,
    apiPublicUrl: env.API_PUBLIC_URL,
  });
  const bot = createBotService(booking, notifications);
  // A permanent clinic delete also removes its stored files (logo, banner, photos).
  setClinicFileRemover((clinicId) => storage.deleteClinicFiles(clinicId));
  // Closing or deleting an account also takes its waiting messages out of Redis.
  setMessageJobRemover((ids) => jobs.remove(ids));

  const cron = createCronService(notifications, { redisUrl: env.REDIS_URL, sessionSecret: env.SESSION_SECRET, apiPublicUrl: env.API_PUBLIC_URL });
  // Reminders only go out if something runs them. Repeat runs are safe: a reminder that is already
  // in the message log is not queued again, so several API instances or an external caller can overlap.
  if (env.NODE_ENV !== "test" && env.CRON_INTERVAL_MINUTES > 0) {
    const stop = startInterval(() => cron.run(), env.CRON_INTERVAL_MINUTES * 60_000, (message) =>
      app.log.error({ message }, "scheduled reminders failed"),
    );
    app.addHook("onClose", async () => stop());
  }

  const auth = createAuthService(env.SESSION_SECRET);
  // What changed, per clinic: writes from the desk mark it before replying; the feed sees the rest.
  registerWriteSync(app, (header) => auth.requireStaff(header));
  if (env.NODE_ENV !== "test") {
    const feed = startChangeFeed({ onError: () => app.log.warn("change feed reconnecting") });
    app.addHook("onClose", async () => feed.stop());
  }

  registerApiRoutes(app.withTypeProvider<ZodTypeProvider>(), {
    env,
    health: createHealthService(env.REDIS_URL),
    auth,
    doctors,
    booking,
    queue,
    bot,
    cron,
    notifications,
    storage,
  });

  return app;
}
