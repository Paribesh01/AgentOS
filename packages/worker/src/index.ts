import { DEFAULT_PROJECT_ID, createPool, type Pool } from "@agentos/db/pool";
import {
  BullDoorbell,
  DEFAULT_QUEUE,
  Store,
  Worker,
  consoleLogger,
  listenDoorbell,
  redisConnection,
  type Logger,
  type RunRow,
  type Workflow,
} from "@agentos/engine";
import {
  McpManager,
  builtinTools as createBuiltinTools,
  createAgentWorkflow,
  providersFromEnv,
  upsertAgent,
  type LLMProvider,
} from "@agentos/runtime";
import { toAgentSpec, type AgentDefinition, type ToolDefinition } from "@paribeshn/agentos";

// Write your own durable workflows with the same engine the agents use.
export {
  DEFAULT_QUEUE,
  defineWorkflow,
  FatalError,
  RetryableError,
  type Logger,
  type RetryPolicy,
  type RunRow,
  type StepContext,
  type StepOptions,
  type Workflow,
} from "@agentos/engine";
export type { LLMProvider } from "@agentos/runtime";

export interface StartWorkerOptions {
  /** Postgres of your AgentOS install. Default: DATABASE_URL. */
  databaseUrl?: string;
  /** Redis for instant wake-ups. Default: REDIS_URL. false: no Redis, poll Postgres only. */
  redisUrl?: string | false;
  /** Queues this worker claims runs from. Default ["default"]. */
  queues?: string[];
  /** Agents to sync to AgentOS on start (a changed definition becomes a new version). */
  agents?: AgentDefinition[];
  /** Your own tools (defineTool). Agents on this worker's queues can use them. */
  tools?: ToolDefinition[];
  /** Your own durable workflows (defineWorkflow). Start them with POST /runs { workflow, queue }. */
  workflows?: Workflow[];
  /** Include the built-in tools (http_request, web_search, send_email, postgres_query). Default true. */
  builtinTools?: boolean;
  /** LLM providers by name. Default: built from env keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, ...). */
  providers?: Map<string, LLMProvider> | Record<string, LLMProvider>;
  /** Project the agents are synced to. Default: the single-tenant default project. */
  projectId?: string;
  /** Max runs executed at once. Default 5. */
  concurrency?: number;
  /** Lease length; a crashed worker's runs are taken over after this. Default 30s. */
  leaseMs?: number;
  /** Heartbeat interval, well under leaseMs. Default 10s. */
  heartbeatMs?: number;
  /** Postgres poll interval (the fallback when no doorbell rings). Default 3s with Redis, 1s without. */
  pollMs?: number;
  /** Postgres connections for this worker. Default 10. */
  dbPoolSize?: number;
  /** pino-compatible logger. Default: console. */
  logger?: Logger;
  /** Called when a run fails for good (e.g. report to Sentry). */
  onRunFailed?: (run: RunRow, err: unknown) => void;
  /** Stop gracefully on SIGINT/SIGTERM and exit. Default true. */
  handleSignals?: boolean;
  /**
   * Warn when an agent that uses your own tools is on the "default" queue, where
   * stock AgentOS workers (without those tools) also claim runs. Default true.
   */
  warnDefaultQueue?: boolean;
  /** Live-update notifications: "batched" after commit (default) or "inline" in each transaction. */
  notify?: "batched" | "inline";
}

export interface AgentOSWorker {
  readonly id: string;
  readonly queues: string[];
  /** Synced agent versions, by name. */
  readonly agents: Record<string, { id: string; version: number; created: boolean }>;
  /** Number of runs executing right now. */
  readonly activeCount: number;
  /** Stop claiming, let in-flight runs reach a step boundary, close connections. */
  stop(): Promise<void>;
}

/**
 * Run AgentOS agents, tools and workflows in your own process. Runs are claimed
 * from Postgres (the same database as your AgentOS API) and survive crashes:
 * another worker on the same queue takes over after the lease expires.
 */
export async function startWorker(opts: StartWorkerOptions = {}): Promise<AgentOSWorker> {
  const log = opts.logger ?? consoleLogger;
  const queues = [...new Set(opts.queues?.length ? opts.queues : [DEFAULT_QUEUE])];
  const projectId = opts.projectId ?? DEFAULT_PROJECT_ID;
  const agents = opts.agents ?? [];

  const tools = new Map<string, ToolDefinition>();
  for (const t of opts.tools ?? []) {
    if (tools.has(t.name)) throw new Error(`tool "${t.name}" is passed twice`);
    tools.set(t.name, t);
  }
  checkAgents(agents, tools, queues, log, opts.warnDefaultQueue !== false);
  const names = new Set<string>(["agent"]);
  for (const wf of opts.workflows ?? []) {
    if (names.has(wf.name)) throw new Error(`workflow "${wf.name}" is registered twice ("agent" is reserved)`);
    names.add(wf.name);
  }

  // pg.Pool connects lazily; close it if anything below fails so a failed start leaks nothing.
  const pool = createPool(opts.databaseUrl, opts.dbPoolSize ?? 10);
  const store = new Store(pool, { notify: opts.notify });
  const synced: AgentOSWorker["agents"] = {};
  try {
    if (opts.builtinTools !== false) {
      for (const t of createBuiltinTools({ store })) {
        if (tools.has(t.name)) throw new Error(`tool "${t.name}" has the same name as a built-in tool; rename it`);
        tools.set(t.name, t);
      }
    }
    await checkSchema(pool);
    if (agents.length) {
      await store.ensureProject(projectId);
      for (const def of agents) {
        const { agent, created } = await upsertAgent(pool, projectId, toAgentSpec(def));
        synced[agent.name] = { id: agent.id, version: agent.version, created };
        log.info({ agent: agent.name, version: agent.version, queue: agent.queue, created }, "agent synced");
      }
    }
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }

  const providers =
    opts.providers instanceof Map ? opts.providers : opts.providers ? new Map(Object.entries(opts.providers)) : providersFromEnv();
  const mcp = new McpManager(pool, log);
  const workflows = [createAgentWorkflow({ pool, providers, tools, mcp }), ...(opts.workflows ?? [])];

  const redisUrl = opts.redisUrl === false ? null : (opts.redisUrl ?? process.env.REDIS_URL ?? null);
  const connection = redisUrl ? redisConnection(redisUrl) : null;
  const doorbell = connection ? new BullDoorbell(connection) : undefined;

  const worker = new Worker({
    store,
    workflows,
    queues,
    logger: log,
    doorbell,
    leaseMs: opts.leaseMs,
    heartbeatMs: opts.heartbeatMs,
    pollMs: opts.pollMs ?? (connection ? 3_000 : 1_000),
    concurrency: opts.concurrency,
    onRunFailed: opts.onRunFailed,
  });
  const bell = connection ? listenDoorbell(() => worker.wake(), connection, log, queues) : null;
  worker.start();

  let stopping: Promise<void> | null = null;
  const stop = () =>
    (stopping ??= (async () => {
      await bell?.close().catch(() => {});
      await worker.stop();
      await store.flushNotifications().catch(() => {});
      await mcp.close().catch(() => {});
      await doorbell?.close().catch(() => {});
      await pool.end().catch(() => {});
      log.info({ workerId: worker.id }, "worker stopped");
    })());

  if (opts.handleSignals !== false) {
    const onSignal = (signal: NodeJS.Signals) => {
      log.info({ signal }, "shutting down");
      void stop().then(() => process.exit(0));
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  return {
    id: worker.id,
    queues,
    agents: synced,
    get activeCount() {
      return worker.activeCount;
    },
    stop,
  };
}

/** Catch setup mistakes at boot instead of as failed runs later. */
function checkAgents(
  agents: AgentDefinition[],
  tools: Map<string, ToolDefinition>,
  queues: string[],
  log: Logger,
  warnDefaultQueue: boolean,
): void {
  const seen = new Set<string>();
  for (const a of agents) {
    if (seen.has(a.name)) throw new Error(`agent "${a.name}" is passed twice`);
    seen.add(a.name);
    const queue = a.queue ?? DEFAULT_QUEUE;
    const codeTools = a.tools.filter((t) => t.kind === "tool").map((t) => t.name);
    const missing = codeTools.filter((n) => !tools.has(n));
    if (missing.length) {
      throw new Error(`agent "${a.name}" uses tools that are not passed to startWorker({ tools }): ${missing.join(", ")}`);
    }
    if (!queues.includes(queue)) {
      log.warn(
        { agent: a.name, queue, workerQueues: queues },
        "agent is synced but its queue is not one this worker listens to; another worker must run it",
      );
    }
    if (warnDefaultQueue && codeTools.length && queue === DEFAULT_QUEUE) {
      log.warn(
        { agent: a.name, tools: codeTools },
        'agent uses your own tools on the "default" queue; stock AgentOS workers also claim that queue and ' +
          "can't run those tools. Give the agent its own queue (defineAgent({ queue: \"...\" })).",
      );
    }
  }
}

async function checkSchema(pool: Pool): Promise<void> {
  try {
    await pool.query(`SELECT queue FROM runs LIMIT 0`);
    await pool.query(`SELECT queue FROM agents LIMIT 0`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `AgentOS database is not ready (${msg}). Point databaseUrl/DATABASE_URL at your AgentOS Postgres and run ` +
        `its migrations first (the agentos-migrate image, which docker compose runs on start).`,
    );
  }
}
