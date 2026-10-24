import { buildApp } from "./app.ts";
import { loadEnv } from "./config/env.ts";

const env = loadEnv();
const app = await buildApp(env);

try {
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}

// Let in-flight requests and the WhatsApp worker finish before the process exits.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  });
}
