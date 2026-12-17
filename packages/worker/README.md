# @paribeshn/agentos-worker

Run [AgentOS](https://github.com/Paribesh01/AgentOS) agents **with your own tools** in your own process.

AgentOS runs AI agents that survive crashes, pause for human approval, and record every step. The
stock AgentOS worker (the Docker image) can only use the built-in tools and MCP servers, because a
tool's code can't be sent over HTTP. This package is the same worker as a library: you start it in
your project, pass it your agents and tools, and it runs them durably against your AgentOS database.

```bash
npm install @paribeshn/agentos-worker @paribeshn/agentos
```

## What you need

- A running AgentOS (API, dashboard, Postgres, Redis); the quickest way is the
  [Docker setup](https://github.com/Paribesh01/AgentOS#run-it-with-docker).
- Network access from your worker to its **Postgres** (and Redis, for instant wake-ups). With the
  published compose file, add the expose override:
  `docker compose -f docker-compose.yml -f docker-compose.expose.yml up -d`.
- At least one model key in the worker's environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
  `GROQ_API_KEY`, `GEMINI_API_KEY`, ...).

## Run an agent with your own tool

```ts
// worker.ts
import { startWorker } from "@paribeshn/agentos-worker";
import { builtin, defineAgent, defineTool, z } from "@paribeshn/agentos";

const createTicket = defineTool({
  name: "create_ticket",
  description: "Create a ticket in our helpdesk",
  input: z.object({ title: z.string(), body: z.string() }),
  // Runs at least once; pass the key to APIs that support idempotency so it takes effect once.
  run: async ({ title, body }, ctx) => helpdesk.createTicket({ title, body, idempotencyKey: ctx.idempotencyKey }),
});

export const supportBot = defineAgent({
  name: "support-bot",
  queue: "support", // only workers listening to "support" run it
  model: "claude-sonnet-5-5",
  system: "You are a support agent. Search the docs, then create a ticket if needed.",
  tools: [builtin("web_search"), createTicket],
  approval: { require: ["create_ticket"] }, // a human approves in the dashboard first
});

await startWorker({
  databaseUrl: process.env.DATABASE_URL, // your AgentOS Postgres
  redisUrl: process.env.REDIS_URL, // optional; without it the worker polls Postgres
  queues: ["support"],
  agents: [supportBot], // synced to AgentOS on start; a changed definition is a new version
  tools: [createTicket],
});
```

Then start runs from anywhere (your API, a Slack handler, a cron job) with the SDK:

```ts
import { AgentOS } from "@paribeshn/agentos";

const client = new AgentOS({ baseUrl: "http://localhost:4000", apiKey: process.env.AGENTOS_API_KEY });
const agent = await client.agents.upsert(supportBot); // same definition: returns the existing version
const run = await client.runs.start(agent.id, { prompt: "I can't log in" }, { idempotencyKey: "msg-123" });
for await (const ev of client.runs.stream(run.id)) console.log(ev.type);
```

Runs show up in the dashboard with every step, LLM call, cost and approval.

## Queues

Every agent and run has a queue (default `"default"`). A worker only claims runs on the queues it
listens to. The stock AgentOS workers listen to `"default"`, so:

- **Agents that use only built-in and MCP tools** can stay on `"default"`.
- **Agents that use your own tools** need their own queue, so a stock worker never picks up a run it
  has no code for. `startWorker` warns if you forget.

Run as many copies of your worker as you like. If one crashes mid-run, another worker on the same
queue takes the run over after the lease expires (30s) and continues from the last finished step.

## Your own durable workflows

Not everything needs an LLM. Write a workflow with steps, and each finished step is saved and never
run again after a crash:

```ts
import { defineWorkflow, startWorker } from "@paribeshn/agentos-worker";

const onboarding = defineWorkflow("onboarding", async (ctx, input: { userId: string }) => {
  const account = await ctx.step("create-account", () => billing.createAccount(input.userId));
  await ctx.sleep("wait-a-day", 24 * 60 * 60 * 1000); // no process waits; the run is parked in Postgres
  await ctx.step("welcome-email", () => email.send(account.email, "Welcome!"));
  return { accountId: account.id };
});

await startWorker({ queues: ["jobs"], workflows: [onboarding] });

// elsewhere:
await client.runs.startWorkflow("onboarding", { userId: "u_1" }, { queue: "jobs" });
```

## Options

| Option | Default | |
| --- | --- | --- |
| `databaseUrl` | `DATABASE_URL` | Postgres of your AgentOS install |
| `redisUrl` | `REDIS_URL` | Instant wake-ups. `false`: poll Postgres only |
| `queues` | `["default"]` | Queues to claim runs from |
| `agents` | `[]` | Agent definitions to sync on start |
| `tools` | `[]` | Your `defineTool` tools |
| `workflows` | `[]` | Your `defineWorkflow` workflows |
| `builtinTools` | `true` | Include `http_request`, `web_search`, `send_email`, `postgres_query` |
| `providers` | from env keys | LLM providers by name |
| `concurrency` | `5` | Runs executed at once |
| `leaseMs` / `heartbeatMs` | `30000` / `10000` | Crash detection |
| `logger` | console | Any pino-compatible logger |
| `onRunFailed` | | Called when a run fails for good (e.g. report to Sentry) |
| `handleSignals` | `true` | Stop gracefully on SIGINT/SIGTERM |

`startWorker` returns `{ id, queues, agents, activeCount, stop() }`. `stop()` stops claiming, lets
in-flight runs reach a step boundary, and closes connections.

## License

MIT
