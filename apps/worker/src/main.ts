import { createPool } from "@agentos/db";
import { Store, Worker } from "@agentos/engine";
import { logger } from "./logger.js";
import { toyWorkflow } from "./workflows/toy.js";

const pool = createPool();
const store = new Store(pool);

const worker = new Worker({
  store,
  workflows: [toyWorkflow],
  logger,
  leaseMs: Number(process.env.LEASE_MS ?? 30_000),
  heartbeatMs: Number(process.env.HEARTBEAT_MS ?? 10_000),
  concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5),
});

worker.start();

async function shutdown(signal: string) {
  logger.info({ signal }, "shutting down");
  await worker.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
