# AgentOS

A runtime for AI agents that survive crashes, pause for human approval, and show you every step.

Most agent demos are one long loop in one process. Restart the server and the run is gone. A tool call
times out, the agent retries, and the customer gets the same email twice. Nobody can see why the agent
did what it did.

AgentOS puts a durable execution engine under the agent loop:

- **Crash-safe runs.** Every step is saved to Postgres. `kill -9` a worker mid-run and another worker
  picks up after the last completed step, without calling the model or re-running a tool that finished.
- **Exactly-once side effects.** Each step has an idempotency key (`run_id:seq`) that is passed to
  tools, so a retry never sends an email or charges a card twice.
- **Human-in-the-loop.** Sensitive tools park the run until someone approves, edits or rejects the call.
  It can wait hours or days. No process is held open while it waits.
- **Full tracing.** Every LLM call and tool call is recorded with tokens, cost, latency, attempts and
  errors, shown as a live timeline, and exported as OpenTelemetry spans.
- **MCP support.** Agents use built-in tools, your own TypeScript tools, or any MCP server over stdio
  or HTTP.

**Tested numbers** ([method](loadtest/README.md)): 1,000 runs with worker processes `SIGKILL`ed at
random every 3 seconds. Every run completed, with **0 lost runs and 0 duplicate or missing side
effects**, at 1,700–2,500 runs/min on a laptop. The first bottleneck was Postgres `NOTIFY`, which
serialized every commit. Fixing it cut p95 step overhead from 100–124 ms to 32–70 ms.

## Architecture

```mermaid
flowchart LR
  SDK[SDK / dashboard] -->|REST + SSE| API[NestJS API]
  API -->|insert run| PG[(Postgres\nsource of truth)]
  API -->|"ring: run X may be ready"| R[(Redis / BullMQ\ndoorbell)]
  R --> W1[Worker]
  R --> W2[Worker]
  W1 <-->|"claim with lease\nFOR UPDATE SKIP LOCKED"| PG
  W2 <-->|"steps, events\n(fenced writes)"| PG
  W1 --> LLM[Claude / OpenAI / Groq / Gemini]
  W1 --> T[Tools + MCP servers]
  PG -->|LISTEN/NOTIFY| API
```

A run starts at the API, lives in Postgres, and moves forward one saved step at a time on whichever
worker holds its lease. Redis is only a doorbell: if it loses a wake-up, every worker's poll loop (the
sweeper) still finds the run in Postgres. If a worker dies, its lease expires and another worker replays
the run from its saved steps.

## How it works

### 1. Durable execution: replay, not re-run

The agent loop is ordinary code. Every side effect goes through `ctx.step(name, fn)`:

```ts
const answer = await ctx.step("llm:1", () => claude.complete(...));      // saved
const result = await ctx.step("tool:web_search", () => search(query));   // saved
```

Before running step #seq, the engine looks it up in the `steps` table. If it already completed, the
saved output is returned and `fn` is not called (replay). Otherwise `fn` runs, and its output and a
`step_completed` event are written in one transaction. After a crash, a new worker runs the code from
the top: completed steps return instantly from the database, and execution continues at the first
unfinished step.

That creates one rule: **code between steps must be deterministic.** Use `ctx.now()` and `ctx.uuid()`
(recorded as steps), never `Date.now()` or `Math.random()`. If replayed code asks for a different step
than history recorded, the engine fails the run with a `NonDeterminismError` instead of silently
corrupting it.

### 2. Claiming work safely: leases and fencing

```sql
UPDATE runs SET lease_owner = $1, lease_expires_at = now() + $2, status = 'running'
WHERE id = (
  SELECT id FROM runs
  WHERE (status IN ('queued','sleeping') AND (next_wake_at IS NULL OR next_wake_at <= now()))
     OR (status = 'waiting_approval' AND next_wake_at <= now())   -- approval timeouts
     OR (status = 'running' AND lease_expires_at < now())          -- dead worker's run
  ORDER BY created_at
  FOR UPDATE SKIP LOCKED
  LIMIT 1
) RETURNING *;
```

- Workers renew the lease every 10 s (heartbeat). A worker that loses its lease aborts at the next step.
- **Fencing:** every write locks the run row and checks `lease_owner = me` in the same transaction. A
  worker that stalled (GC pause, network partition) and lost its lease cannot overwrite the new owner's
  work.

### 3. At-least-once execution, exactly-once effects

The engine guarantees **at-least-once** execution of a step: a worker can die after a tool's side
effect but before the step is saved, so the step runs again. Idempotency keys turn that into
**exactly-once effects**:

- Every step gets the key `run_id:seq`, stable across retries and replays.
- Providers that support keys get it in a header (`send_email` → Resend `Idempotency-Key`;
  `http_request` sends it on non-GET calls).
- For effects you own, `ctx.once()` inserts the key into `processed_keys` **in the same transaction**
  as the effect, so a retry finds the key and returns the recorded result.

Retries use exponential backoff with jitter (`base·2^attempt + random`), per-attempt timeouts via
`AbortController`, and error classification: 429, 5xx, timeouts and network errors retry; other 4xx
and bad input fail the step at once. The attempt counter lives on the step row, so it survives crashes.

### 4. Human approval without holding a process

When the model asks for a tool the agent's policy marks sensitive, the engine writes an `approvals` row,
sets the run to `waiting_approval` and **releases the lease**, all in one transaction. A decision
(approve, approve with edited arguments, or reject with a reason) re-queues the run. Any worker replays
to the wait point and continues. A rejection goes back to the model as the tool result ("The user
rejected this action because …"), so the agent can change its plan. Approvals that expire fail the step.

### 5. Tracing

Each step writes its timing; each LLM call writes tokens, cost and latency to `llm_calls`. The
dashboard shows a waterfall of steps (LLM call, tool call, approval wait, retries) that updates live
over Server-Sent Events fed by `LISTEN/NOTIFY`. The engine also emits an OpenTelemetry span per run
and per step attempt (with GenAI attributes on LLM steps). Point `OTEL_EXPORTER_OTLP_ENDPOINT` at
Jaeger or Grafana Tempo to see them.

## Run it with Docker

AgentOS is self-hosted: you run the server, your apps talk to it with the SDK. No source code needed.

```bash
mkdir agentos && cd agentos
curl -fsSLO https://raw.githubusercontent.com/Paribesh01/AgentOS/main/deploy/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/Paribesh01/AgentOS/main/deploy/.env.example -o .env
# edit .env: set POSTGRES_PASSWORD, AGENTOS_API_KEY, ENCRYPTION_KEY, and ANTHROPIC_API_KEY
docker compose up -d
```

Dashboard on http://localhost:3100, API on http://localhost:4000. Then, in your app:

```bash
npm install @paribeshn/agentos
```

```ts
import { AgentOS, builtin, defineAgent } from "@paribeshn/agentos";

const client = new AgentOS({ baseUrl: "http://localhost:4000", apiKey: process.env.AGENTOS_API_KEY });
const agent = await client.agents.upsert(
  defineAgent({ name: "researcher", model: "claude-sonnet-5-5", tools: [builtin("web_search")] }),
);
const run = await client.runs.start(agent.id, { prompt: "What is durable execution?" });
for await (const ev of client.runs.stream(run.id)) console.log(ev.type);
```

Images: `ghcr.io/paribesh01/agentos-{api,worker,web,migrate}`, tagged by version and `latest`.

### Your own tools: run your own worker

The stock workers can use the built-in tools and MCP servers. A tool you write with `defineTool()` is
code, and code can't be sent over HTTP, so it runs in a worker you start in your own project with
[`@paribeshn/agentos-worker`](packages/worker/README.md). Queues route each run to a worker that has
its code:

```bash
# publish Postgres and Redis on localhost so your worker can reach them
docker compose -f docker-compose.yml -f docker-compose.expose.yml up -d
npm install @paribeshn/agentos-worker @paribeshn/agentos
```

```ts
import { startWorker } from "@paribeshn/agentos-worker";
import { defineAgent, defineTool, z } from "@paribeshn/agentos";

const createTicket = defineTool({
  name: "create_ticket",
  description: "Create a helpdesk ticket",
  input: z.object({ title: z.string() }),
  run: async ({ title }, ctx) => helpdesk.create({ title, idempotencyKey: ctx.idempotencyKey }),
});

const supportBot = defineAgent({
  name: "support-bot",
  queue: "support", // stock workers listen to "default" and never claim these runs
  model: "claude-sonnet-5-5",
  tools: [createTicket],
  approval: { require: ["create_ticket"] },
});

await startWorker({
  databaseUrl: "postgresql://agentos:<POSTGRES_PASSWORD>@localhost:5544/agentos",
  redisUrl: "redis://localhost:6380",
  queues: ["support"],
  agents: [supportBot],
  tools: [createTicket],
});
```

Start runs with the SDK as usual; they appear in the same dashboard. Your worker can also run
plain durable workflows (`defineWorkflow`, started with `client.runs.startWorkflow`). A full example
is in [examples/support-bot](examples/support-bot).

## Develop locally

Requirements: Node 20+, pnpm 10, Docker.

```bash
pnpm install
cp .env.example .env        # add ANTHROPIC_API_KEY to run agents
pnpm db:up                  # Postgres on :5544, Redis on :6380
pnpm db:migrate
pnpm build

# three terminals
pnpm --filter @agentos/api start       # http://localhost:4000
pnpm --filter @agentos/worker start    # syncs the example agents on boot
pnpm --filter @agentos/web start       # http://localhost:3100 (set AGENTOS_API_KEY in apps/web/.env.local)
```

Try it without an LLM key:

```bash
# 5 steps x 2 s. kill -9 the worker during step 3, start it again: steps 1-2 are not re-run.
curl -s localhost:4000/runs -H 'authorization: Bearer dev-key' -H 'content-type: application/json' \
  -d '{"workflow":"toy"}'

# Pauses before "sending" an email. Approve it in the dashboard, even after restarting every worker.
curl -s localhost:4000/runs -H 'authorization: Bearer dev-key' -H 'content-type: application/json' \
  -d '{"workflow":"approval-demo","input":{"to":"you@example.com"}}'
```

With `ANTHROPIC_API_KEY` set:

```bash
pnpm --filter @agentos/worker start:agent research-assistant "What is durable execution? Cite 3 sources."
```

Or run everything in containers: `docker compose --profile app up -d --build`.

## Define an agent

```ts
import { builtin, defineAgent, defineTool, mcp, z } from "@paribeshn/agentos";

const lookupOrder = defineTool({
  name: "lookup_order",
  description: "Look up an order by id",
  input: z.object({ orderId: z.string() }),
  run: async ({ orderId }, { idempotencyKey, signal }) => fetchOrder(orderId, { signal }),
});

export const researchAgent = defineAgent({
  name: "research-assistant",
  model: "claude-sonnet-5-5",
  tools: [builtin("web_search"), builtin("send_email"), mcp("github"), lookupOrder],
  approval: { require: ["send_email", "github.create_issue"] },
  maxSteps: 20,
});
```

Agents are versioned: every changed definition is a new row, and in-flight runs keep replaying
against the version they started with. The default model is `claude-opus-5-5`.

Custom tools like `lookup_order` need a worker that has their code: the worker in this repo, or your
own with `startWorker` (see above). Give such agents their own `queue`.

**Other model providers.** Set `provider` and use that provider's model id. Each provider is enabled
on the workers by its API key, and several can be active at once:

| `provider` | Worker env var |
| --- | --- |
| `"anthropic"` (default) | `ANTHROPIC_API_KEY` |
| `"openai"` | `OPENAI_API_KEY` |
| `"groq"` | `GROQ_API_KEY` |
| `"gemini"` | `GEMINI_API_KEY` |
| `"openai-compatible"` (Ollama, vLLM, Together, ...) | `OPENAI_COMPAT_BASE_URL` + `OPENAI_COMPAT_API_KEY` |

Claude prices are built in. For cost tracking on other models, set `AGENTOS_MODEL_PRICES` to a JSON
object of USD per 1M tokens, e.g. `{"model-id":{"input":0.5,"output":1.5}}`.

Built-in tools: `http_request`, `send_email` (Resend, or a dry-run through the exactly-once
ledger), `postgres_query` (read-only transaction, statement timeout, 100-row cap), `web_search`
(Tavily, or Wikipedia without a key).

## API

All routes are scoped to a project and need `Authorization: Bearer <api key>`.

| Method | Route | What it does |
| --- | --- | --- |
| POST | `/agents` | Create or update an agent (new version when it changes) |
| GET | `/agents`, `/agents/:id` | Latest agents; one agent with its versions |
| POST | `/agents/:id/runs` | Start a run. `Idempotency-Key` makes a double-click start one run |
| POST | `/runs` | Start a code-defined workflow run: `{workflow, input?, queue?}` |
| GET | `/runs?status=&agent=&cursor=` | List runs, cursor-paginated |
| GET | `/runs/:id` | Run with steps, LLM calls, approvals and totals |
| GET | `/runs/:id/events` | SSE: history, then live; resumable with `Last-Event-ID` |
| GET | `/events` | SSE: project-wide live feed |
| POST | `/runs/:id/cancel` | Cancel; a running run stops at the next step boundary |
| POST | `/runs/:id/retry` | Retry a failed run from its failed step |
| GET | `/approvals?status=pending` | Approvals inbox |
| POST | `/approvals/:id/decide` | `{decision: "approve" \| "reject", args?, reason?}` |
| POST | `/mcp-servers` | Register an MCP server (credentials encrypted, never returned) |
| GET | `/mcp-servers/:id/tools` | List its tools (also a health check) |
| POST | `/mcp-servers/:id/test` | Call one tool with sample arguments |
| GET | `/metrics` | Prometheus: queue depth, runs by status, step failures, latency |

## Tradeoffs and limits

- **Postgres is the bottleneck by design.** One database is simple and correct. Past it: partition by
  run id, batch claims, and move cold `run_events` to cheaper storage.
- **`FOR UPDATE SKIP LOCKED` stops scaling** when many workers scan the same hot rows. Claim batching
  and partitioned queues are the next steps.
- **Determinism is on you.** The engine detects step-name mismatches on replay but cannot detect every
  non-deterministic value used between steps.
- **Exactly-once needs cooperation.** Tools without idempotency keys or a transactional ledger can
  still repeat an effect after a crash mid-call. The engine makes that window small and visible
  (attempt counts in the timeline), not impossible.
- **Live updates are best-effort.** Notifications are batched after commit. A crash can drop one, and
  the SSE stream re-reads every 5 s. Data is never lost; only display latency is.
- **A custom worker needs the database.** Your own worker connects to Postgres (and Redis)
  directly, like Temporal workers connect to their server. Fine for self-hosting; a worker on
  another network needs a tunnel or private network.
- **Long tool calls** (30 min+) should complete asynchronously (call back and let the run sleep)
  rather than hold a lease. Not built yet.

## Project layout

```
apps/api       NestJS API: REST, SSE, approvals, MCP registry, metrics
apps/worker    the stock worker: startWorker() with this repo's example agents and workflows
apps/web       Next.js dashboard: runs, timeline, approvals, agents, MCP servers
packages/engine   durable execution: steps, replay, leases, fencing, retries, approvals, sleep
packages/runtime  agent loop, LLM providers (Claude, OpenAI, Groq, Gemini, any OpenAI-compatible), built-in tools, MCP client
packages/sdk      @paribeshn/agentos: defineAgent, defineTool, mcp(), API client
packages/worker   @paribeshn/agentos-worker: startWorker() to run agents and tools in your own process
packages/db       Prisma schema and migrations, pg pool
loadtest/         k6 + chaos script + Postgres report
```

## Tests

`pnpm test` runs 45 tests against real Postgres and Redis via Testcontainers, in CI too, including:

- a **chaos test**: 100 runs, 4 worker processes, one killed with `SIGKILL` every 400 ms; asserts every
  run completes and every side effect is recorded exactly once;
- lease fencing, `SKIP LOCKED` claims, retries/timeouts, durable sleep, cancel, retry-from-failed;
- approvals across a restart of every worker, with edits, rejections and expiry;
- the agent loop with a scripted model, including replay after a crash without re-calling the model;
- the API end to end, including SSE.

## Status

v1 covers durable steps, retries, idempotency, tools, MCP, approvals, tracing, the dashboard and load
testing. Not done yet: AuthKit login for the dashboard (API keys and an optional basic-auth gate for
now), Slack approval buttons, scheduled runs, multi-agent (child runs), and the AWS deployment.
