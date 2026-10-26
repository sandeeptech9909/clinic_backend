import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "./errors.ts";

type TokenPayload = {
  staffId: string;
  /** Matches `staff.tokenVersion`. Missing on tokens issued before versioning existed, treated as 0. */
  v?: number;
  /** Setup tokens can only choose a password. They cannot open the clinic desk. */
  purpose?: "setup";
  exp: number;
};

export function signToken(staffId: string, secret: string, tokenVersion = 0, now = Date.now()): string {
  const payload: TokenPayload = { staffId, v: tokenVersion, exp: now + 7 * 24 * 60 * 60 * 1000 };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${signature}`;
}

export function signSetupToken(staffId: string, secret: string, tokenVersion = 0, now = Date.now()): string {
  const payload: TokenPayload = { staffId, v: tokenVersion, purpose: "setup", exp: now + 30 * 60 * 1000 };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${signature}`;
}

export function readToken(token: string, secret: string): TokenPayload {
  const [body, signature] = token.split(".");
  if (!body || !signature) throw new AppError(401, "Sign in again");
  const expected = createHmac("sha256", secret).update(body).digest("base64url");
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) {
    throw new AppError(401, "Sign in again");
  }
  const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as TokenPayload;
  if (payload.exp < Date.now()) throw new AppError(401, "Sign in again");
  return payload;
}
