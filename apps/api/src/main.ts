import * as Sentry from "@sentry/node";
if (process.env.SENTRY_DSN) Sentry.init({ dsn: process.env.SENTRY_DSN, environment: process.env.NODE_ENV ?? "development" });
import { closeDeps, createDeps } from "./deps.js";
import { createApp } from "./app.js";

const deps = await createDeps();
const app = await createApp(deps);
const port = Number(process.env.API_PORT ?? 4000);
await app.listen(port);
console.log(`AgentOS API listening on http://localhost:${port}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await app.close();
    await closeDeps(deps);
    process.exit(0);
  });
}
