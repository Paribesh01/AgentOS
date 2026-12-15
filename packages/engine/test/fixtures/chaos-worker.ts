// A worker process for the chaos test. It is killed with SIGKILL at random.
import { createPool } from "@agentos/db";
import { Store, Worker, defineWorkflow } from "../../src/index.js";

const STEPS = Number(process.env.CHAOS_STEPS ?? 5);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const chaos = defineWorkflow("chaos", async (ctx) => {
  for (let i = 1; i <= STEPS; i++) {
    // The side effect and its idempotency key commit together.
    await ctx.once(`effect-${i}`, async (db, { idempotencyKey }) => {
      await sleep(20 + Math.random() * 80);
      await db.query(`INSERT INTO side_effects (run_id, seq, key) VALUES ($1, $2, $3)`, [ctx.runId, i, idempotencyKey]);
      return i;
    });
    // Work outside the transaction, so kills also land between steps.
    await ctx.step(`think-${i}`, () => sleep(10 + Math.random() * 40));
  }
  return "done";
});

const pool = createPool(process.env.DATABASE_URL, 10);
const quiet = { debug() {}, info() {}, warn() {}, error: (o: unknown) => console.error(JSON.stringify(o)) };
const worker = new Worker({
  store: new Store(pool),
  workflows: [chaos],
  workerId: `chaos-${process.pid}`,
  leaseMs: 1500,
  heartbeatMs: 400,
  pollMs: 50,
  concurrency: 10,
  logger: quiet,
});
worker.start();
process.send?.("ready");
