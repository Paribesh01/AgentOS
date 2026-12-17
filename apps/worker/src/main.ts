import { reportRunFailure, shutdownTelemetry } from "./telemetry.js";
import { startWorker } from "@paribeshn/agentos-worker";
import { codeAgents, codeTools } from "./agents/research.js";
import { logger } from "./logger.js";
import { approvalDemoWorkflow } from "./workflows/approval-demo.js";
import { benchWorkflow } from "./workflows/bench.js";
import { toyWorkflow } from "./workflows/toy.js";

// The stock AgentOS worker: the same startWorker() users run in their own
// projects, with the demo agents, tools and workflows of this repo.
const worker = await startWorker({
  queues: (process.env.AGENTOS_QUEUES ?? "default")
    .split(",")
    .map((q) => q.trim())
    .filter(Boolean),
  // Code-defined agents are synced to the agents table; a changed definition becomes a new version.
  agents: process.env.AGENTOS_SEED_AGENTS !== "0" ? codeAgents : [],
  tools: codeTools,
  workflows: [toyWorkflow, approvalDemoWorkflow, benchWorkflow],
  redisUrl: process.env.DISABLE_REDIS === "1" ? false : undefined,
  logger,
  dbPoolSize: Number(process.env.DB_POOL_SIZE ?? 10),
  leaseMs: Number(process.env.LEASE_MS ?? 30_000),
  heartbeatMs: Number(process.env.HEARTBEAT_MS ?? 10_000),
  pollMs: process.env.POLL_MS ? Number(process.env.POLL_MS) : undefined,
  concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5),
  onRunFailed: reportRunFailure,
  notify: process.env.AGENTOS_NOTIFY_MODE === "inline" ? "inline" : "batched",
  handleSignals: false,
  // Every stock worker has this repo's code tools, so "default" is fine for its demo agents.
  warnDefaultQueue: false,
});

async function shutdown(signal: string) {
  logger.info({ signal }, "shutting down");
  await worker.stop();
  await shutdownTelemetry();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
