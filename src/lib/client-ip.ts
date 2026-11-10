import type { FastifyRequest } from "fastify";
import { isIP } from "node:net";
import { safeEqual } from "./crypto.ts";

/** Headers the clinic app's server adds when it forwards a browser request through /backend. */
export const FORWARDED_IP_HEADER = "x-clinicturn-client-ip";
export const PROXY_SECRET_HEADER = "x-clinicturn-proxy-secret";

/**
 * The visitor's IP for rate limits. The clinic app proxies every browser call, so without help all of
 * its users would share one IP; it vouches for the real one with a shared secret the browser never sees.
 * Anything else uses `request.ip`, which `TRUST_PROXY` (a hop count in production) keeps unspoofable.
 */
export function clientIp(request: FastifyRequest): string {
  const secret = process.env.PROXY_SHARED_SECRET?.trim();
  const claimed = request.headers[FORWARDED_IP_HEADER];
  const proof = request.headers[PROXY_SECRET_HEADER];
  if (secret && typeof claimed === "string" && typeof proof === "string" && safeEqual(proof, secret)) {
    const ip = claimed.trim();
    if (isIP(ip)) return ip;
  }
  return request.ip;
}
