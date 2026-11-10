import type { FastifyRequest } from "fastify";

export const SESSION_COOKIE = "clinic-token";
/** Non-secret marker so the SPA can tell a session exists without reading the HttpOnly token. */
export const SESSION_MARKER = "clinic-auth";
const SESSION_SECONDS = 7 * 24 * 60 * 60;

export function sessionCookie(token: string, request: FastifyRequest) {
  const secure = request.protocol === "https" || process.env.NODE_ENV === "production" ? "; Secure" : "";
  const httpOnlyToken = `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; SameSite=Lax${secure}`;
  const marker = `${SESSION_MARKER}=1; Path=/; Max-Age=${SESSION_SECONDS}; SameSite=Lax${secure}`;
  return [httpOnlyToken, marker];
}

export function clearSessionCookies(request: FastifyRequest) {
  const secure = request.protocol === "https" || process.env.NODE_ENV === "production" ? "; Secure" : "";
  return [
    `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`,
    `${SESSION_MARKER}=; Path=/; Max-Age=0; SameSite=Lax${secure}`,
  ];
}

/** Prefer Authorization; otherwise promote the HttpOnly clinic-token cookie to a Bearer header. */
export function promoteSessionCookie(request: FastifyRequest) {
  if (request.headers.authorization) return;
  const cookie = request.headers.cookie;
  if (!cookie) return;
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  if (!match) return;
  try {
    request.headers.authorization = `Bearer ${decodeURIComponent(match[1])}`;
  } catch {
    request.headers.authorization = `Bearer ${match[1]}`;
  }
}
