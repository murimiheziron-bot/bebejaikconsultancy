import { loadConfig } from "./config/env.js";
import { buildApp } from "./app.js";
import { createDb } from "./lib/db.js";
import { startJobs } from "./jobs/scheduler.js";

async function main() {
  const config = loadConfig(); // fails fast, listing every invalid/missing variable
  const db = createDb(config.DATABASE_URL);
  const { app, container } = await buildApp({ config, db });

  const stopJobs = config.JOBS_ENABLED ? startJobs(container) : () => undefined;
  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    stopJobs();
    await app.close();
    await db.$disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ port: config.PORT, host: config.HOST });
  app.log.info(
    { env: config.NODE_ENV, gatewayMode: config.gatewayLivemode ? "LIVE" : "test", paymentsEnabled: config.ZAMVI_PAYMENTS_ENABLED, email: container.email.name, captcha: Boolean(config.TURNSTILE_SECRET_KEY) },
    "bebejaik backend started",
  );
  if (config.isProd && !config.TURNSTILE_SECRET_KEY) app.log.warn("TURNSTILE_SECRET_KEY is not set: public forms are not bot-protected");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
