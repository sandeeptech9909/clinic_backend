import { buildApp } from "./app.ts";
import { loadEnv } from "./config/env.ts";
import { currentPricing } from "./services/pricing/pricing.service.ts";
import { keepSeatsInUseOnce } from "./lib/seat-migration.ts";

// India product: host region (US/EU) must not leak into Date/toLocale* fallbacks.
// Per-clinic IANA zones still win wherever we pass timeZone explicitly.
if (!process.env.TZ) process.env.TZ = "Asia/Kolkata";

function reportStartupFailure(error: unknown) {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`ClinicTurn API failed to start\n${message}\n`);
  process.exit(1);
}

process.on("unhandledRejection", reportStartupFailure);
process.on("uncaughtException", reportStartupFailure);

try {
  process.stdout.write("ClinicTurn API starting\n");
  const env = loadEnv();
  const app = await buildApp(env);
  // Seat limits saved in Admin → Pricing, so background jobs see them before any sign-in.
  await currentPricing().catch(() => undefined);
  // New plans (Nov 2026) have fewer seats: owners already using more keep them as free seats.
  await keepSeatsInUseOnce("plans-2026-11-seats").catch((error) => {
    process.stderr.write(`keeping seats in use failed: ${error instanceof Error ? error.message : "unknown"}\n`);
  });
  await app.listen({ port: env.PORT, host: process.env.BIND_ADDRESS || "0.0.0.0" });
  process.stdout.write(`ClinicTurn API listening on ${env.PORT}\n`);

  // Let in-flight requests and the WhatsApp worker finish before the process exits.
  let closing = false;
  function shutdown(code: number) {
    if (closing) return;
    closing = true;
    // Never hang: if closing takes too long, exit anyway so the platform restarts the API.
    setTimeout(() => process.exit(code), 10_000).unref();
    app
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(code));
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => shutdown(0));

  // From here on a stray error is a runtime crash, not a startup failure: log it with its stack,
  // then close cleanly (the platform restarts the API) instead of cutting requests mid-way.
  process.off("unhandledRejection", reportStartupFailure);
  process.off("uncaughtException", reportStartupFailure);
  const reportRuntimeCrash = (kind: string) => (error: unknown) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`ClinicTurn API crashed (${kind})\n${message}\n`);
    shutdown(1);
  };
  process.on("unhandledRejection", reportRuntimeCrash("unhandled rejection"));
  process.on("uncaughtException", reportRuntimeCrash("uncaught exception"));
} catch (error) {
  reportStartupFailure(error);
}
