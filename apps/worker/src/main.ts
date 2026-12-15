import { reportRunFailure, shutdownTelemetry } from "./telemetry.js";
import { DEFAULT_PROJECT_ID, createPool } from "@agentos/db";
import { BullDoorbell, Store, Worker, listenDoorbell } from "@agentos/engine";
import { McpManager, builtinTools, createAgentWorkflow, providersFromEnv, upsertAgent } from "@agentos/runtime";
import { toAgentSpec, type ToolDefinition } from "@paribeshn/agentos";
import { codeAgents, codeTools } from "./agents/research.js";
import { logger } from "./logger.js";
import { approvalDemoWorkflow } from "./workflows/approval-demo.js";
import { benchWorkflow } from "./workflows/bench.js";
import { toyWorkflow } from "./workflows/toy.js";

const pool = createPool(undefined, Number(process.env.DB_POOL_SIZE ?? 10));
const store = new Store(pool, { notify: process.env.AGENTOS_NOTIFY_MODE === "inline" ? "inline" : "batched" });
const useRedis = process.env.DISABLE_REDIS !== "1";
const doorbell = useRedis ? new BullDoorbell() : undefined;
const mcp = new McpManager(pool, logger);

const tools = new Map<string, ToolDefinition>();
for (const t of [...builtinTools({ store }), ...codeTools]) tools.set(t.name, t);

const agentWorkflow = createAgentWorkflow({ pool, providers: providersFromEnv(), tools, mcp });

// Code-defined agents are synced to the agents table; a changed definition becomes a new version.
if (process.env.AGENTOS_SEED_AGENTS !== "0") {
  await store.ensureProject(DEFAULT_PROJECT_ID);
  for (const def of codeAgents) {
    const { agent, created } = await upsertAgent(pool, DEFAULT_PROJECT_ID, toAgentSpec(def));
    logger.info({ agent: agent.name, version: agent.version, created }, "agent definition synced");
  }
}

const worker = new Worker({
  store,
  workflows: [toyWorkflow, approvalDemoWorkflow, benchWorkflow, agentWorkflow],
  logger,
  doorbell,
  leaseMs: Number(process.env.LEASE_MS ?? 30_000),
  heartbeatMs: Number(process.env.HEARTBEAT_MS ?? 10_000),
  // With Redis as the doorbell, polling is only the sweeper and can be slower.
  pollMs: Number(process.env.POLL_MS ?? (useRedis ? 3_000 : 1_000)),
  concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5),
  onRunFailed: reportRunFailure,
});

const bell = useRedis ? listenDoorbell(() => worker.wake(), undefined, logger) : null;
worker.start();

async function shutdown(signal: string) {
  logger.info({ signal }, "shutting down");
  await bell?.close();
  await worker.stop();
  await mcp.close();
  await doorbell?.close();
  await pool.end();
  await shutdownTelemetry();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
