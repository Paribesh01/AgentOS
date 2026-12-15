import { createPool } from "@agentos/db";
import { BullDoorbell, Store, Worker, listenDoorbell } from "@agentos/engine";
import { logger } from "./logger.js";
import { toyWorkflow } from "./workflows/toy.js";

const pool = createPool(undefined, Number(process.env.DB_POOL_SIZE ?? 10));
const store = new Store(pool);
const useRedis = process.env.DISABLE_REDIS !== "1";
const doorbell = useRedis ? new BullDoorbell() : undefined;

const worker = new Worker({
  store,
  workflows: [toyWorkflow],
  logger,
  doorbell,
  leaseMs: Number(process.env.LEASE_MS ?? 30_000),
  heartbeatMs: Number(process.env.HEARTBEAT_MS ?? 10_000),
  // With Redis as the doorbell, polling is only the sweeper and can be slower.
  pollMs: Number(process.env.POLL_MS ?? (useRedis ? 3_000 : 1_000)),
  concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5),
});

const bell = useRedis ? listenDoorbell(() => worker.wake(), undefined, logger) : null;
worker.start();

async function shutdown(signal: string) {
  logger.info({ signal }, "shutting down");
  await bell?.close();
  await worker.stop();
  await doorbell?.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
