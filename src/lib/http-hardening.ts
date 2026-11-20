import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { clientIp } from "./client-ip.ts";
import { assertRateLimit } from "./rate-limit.ts";

const gzipAsync = promisify(gzip);

/** Smaller than this, compressing costs more than it saves. */
const COMPRESS_FROM_BYTES = 1024;

/** Callers that are not people: Meta and Razorpay send bursts and sign every request instead. */
const UNLIMITED_PREFIXES = [
  "/whatsapp/webhook",
  "/billing/razorpay/webhook",
  "/billing/clinic-razorpay/webhook",
  "/health",
  "/uploads/",
  "/cron/",
];

/** Requests a single address may make in a minute across the API. A busy desk makes well under 200. */
export const REQUESTS_PER_MINUTE = 600;

/**
 * Two cross-cutting guards for every route:
 *  - a per-address ceiling, so a leaked token or a stuck script cannot hammer the API (the login,
 *    booking, and reveal routes keep their own, much tighter limits);
 *  - gzip for JSON bodies, which shrinks lists like the message log several times over.
 */
export function registerHttpHardening(app: FastifyInstance) {
  app.addHook("onRequest", async (request) => {
    const path = request.url.split("?")[0] ?? request.url;
    if (request.method === "OPTIONS" || UNLIMITED_PREFIXES.some((prefix) => path.startsWith(prefix))) return;
    await assertRateLimit(`api:ip:${clientIp(request)}`, REQUESTS_PER_MINUTE, 60_000);
  });

  app.addHook("onSend", async (request, reply, payload) => {
    if (typeof payload !== "string" || Buffer.byteLength(payload) < COMPRESS_FROM_BYTES) return payload;
    if (reply.hasHeader("Content-Encoding")) return payload;
    const type = String(reply.getHeader("Content-Type") ?? "");
    if (!type.includes("json")) return payload;
    const accepts = String(request.headers["accept-encoding"] ?? "");
    if (!/\bgzip\b/.test(accepts)) return payload;
    reply.header("Content-Encoding", "gzip");
    reply.header("Vary", "Accept-Encoding");
    reply.removeHeader("Content-Length");
    return gzipAsync(payload);
  });
}
