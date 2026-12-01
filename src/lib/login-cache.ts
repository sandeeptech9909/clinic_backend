import type { StaffRecord } from "../domain.ts";

/**
 * Passed sign-in checks, by token, reused for a few seconds. A busy desk asks many times a minute,
 * and each full check costs several database round trips (staff, clinic, seats). Anything that
 * changes who may sign in (password, removed login, clinic suspended, plan ended) clears it.
 */
export const LOGIN_CHECK_TTL_MS = 10_000;
const MAX = 5_000;
const checks = new Map<string, { staff: StaffRecord; at: number }>();

export function cachedLogin(token: string): StaffRecord | null {
  if (process.env.NODE_ENV === "production") return null;
  const entry = checks.get(token);
  if (!entry) return null;
  if (Date.now() - entry.at >= LOGIN_CHECK_TTL_MS) {
    checks.delete(token);
    return null;
  }
  return entry.staff;
}

export function rememberLogin(token: string, staff: StaffRecord) {
  if (process.env.NODE_ENV === "production") return;
  if (checks.size >= MAX) checks.clear();
  checks.set(token, { staff, at: Date.now() });
}

/** One login (password, removal, branch switch), or everyone (clinic status, plan, archive). */
export function forgetCachedLogins(staffId?: string) {
  if (!staffId) {
    checks.clear();
    return;
  }
  for (const [token, entry] of checks) if (entry.staff.id === staffId) checks.delete(token);
}
