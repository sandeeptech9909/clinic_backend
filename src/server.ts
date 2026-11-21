import { buildApp } from "./app.ts";
import { loadEnv } from "./config/env.ts";
import { currentPricing } from "./services/pricing/pricing.service.ts";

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
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
  process.stdout.write(`ClinicTurn API listening on ${env.PORT}\n`);

  // Let in-flight requests and the WhatsApp worker finish before the process exits.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      app
        .close()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    });
  }
} catch (error) {
  reportStartupFailure(error);
}
