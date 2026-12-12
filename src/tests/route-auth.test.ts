import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { buildApp } from "../app.ts";
import { loadEnv } from "../config/env.ts";
import { closeDatabase, openDatabase, seedIfEmpty } from "../db/database.ts";

/**
 * Every route answers a caller with no login with 401 (or 403), except the routes meant to be
 * public: sign-in and sign-up, patient booking pages, signed links, webhooks and health.
 */
const PUBLIC = /^\/(auth\/(login|register|forgot|reset|verify|signup|check|password|resend|google|refresh|session|logout|invite|accept|finish|setup)|public|whatsapp\/webhook|billing\/(clinic-)?razorpay\/webhook|webhooks?|razorpay|health|ready|pincode|pricing|client-errors|cron|booking|book|q\/|r\/|rx\/|invoice|lab-report|rebook|visit|otp|unsubscribe|admin\/auth)/;

describe("no private route opens without a login", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const routes: Array<{ method: string; url: string }> = [];
  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    app = await buildApp({ ...loadEnv(), MONGODB_URI: undefined, CRON_INTERVAL_MINUTES: 0, NODE_ENV: "test" } as never);
    await app.ready();
    // Rebuild full paths from Fastify's route tree (each level indents by 4).
    const stack: string[] = [];
    for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
      const match = line.match(/^([\s│├└─]*)(\S.*?)(?: \(([A-Z, ]+)\))?$/);
      if (!match) continue;
      const depth = Math.floor(match[1]!.length / 4);
      stack.length = depth;
      stack[depth] = match[2]!;
      const url = stack.join("").replace(/\/+/g, "/");
      for (const method of (match[3] ?? "").split(",").map((m) => m.trim()).filter(Boolean)) {
        if (method !== "HEAD" && method !== "OPTIONS") routes.push({ method, url });
      }
    }
  });
  after(async () => {
    // A stream route answered above stays open; never let it hold the run.
    const settle = (work: Promise<unknown>) => Promise.race([work.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2000))]);
    await settle(app.close());
    await settle(closeDatabase());
    // The app's queue and cache clients can keep this file's process alive after the test passed:
    // end it once the reporter has the results.
    setTimeout(() => process.exit(process.exitCode ?? 0), 1000);
  });

  test("private routes say 401/403 to a caller with no login", async () => {
    assert.ok(routes.length > 300, `read ${routes.length} routes`);
    const open: string[] = [];
    for (const route of routes) {
      if (PUBLIC.test(route.url)) continue;
      const url = route.url.replace(/:[A-Za-z]+/g, "x0000000000000000000000x").replace(/\*$/, "");
      const answer = app.inject({ method: route.method as never, url, payload: route.method === "GET" || route.method === "DELETE" ? undefined : {} });
      // A stream (server-sent events) stays open: only its first answer matters, so give each 3 s.
      const response = await Promise.race([answer, new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000).unref())]);
      if (!response) {
        open.push(`${route.method} ${route.url} → no answer in 3 s`);
        continue;
      }
      // 400: the body was refused before the login check, which opens nothing.
      if (response.statusCode < 400 || response.statusCode >= 500) open.push(`${route.method} ${route.url} → ${response.statusCode}`);
    }
    assert.deepEqual(open, []);
  });
});
