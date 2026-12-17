# AgentOS: The Complete Project Guide

This guide explains the whole project in plain language: what it is, why it exists, how every part
works, how to run it, and how to talk about it. The [README](../README.md) is the short public version;
this is the long version, written to make the project understandable end to end.

---

## Table of contents

1. [The one-paragraph summary](#1-the-one-paragraph-summary)
2. [The problem it solves](#2-the-problem-it-solves)
3. [The big idea: durable execution](#3-the-big-idea-durable-execution)
4. [The pieces of the system](#4-the-pieces-of-the-system)
5. [The life of one run, step by step](#5-the-life-of-one-run-step-by-step)
6. [Core concepts in depth](#6-core-concepts-in-depth)
7. [The database](#7-the-database)
8. [The repository, folder by folder](#8-the-repository-folder-by-folder)
9. [Agents, tools and MCP](#9-agents-tools-and-mcp)
10. [The API](#10-the-api)
11. [The dashboard](#11-the-dashboard)
12. [Tracing and observability](#12-tracing-and-observability)
13. [Testing and the load test](#13-testing-and-the-load-test)
14. [Running it locally](#14-running-it-locally)
15. [Configuration (environment variables)](#15-configuration-environment-variables)
16. [Demos to try](#16-demos-to-try)
17. [How others would use it](#17-how-others-would-use-it)
18. [Tradeoffs and limits](#18-tradeoffs-and-limits)
19. [What's done and what's next](#19-whats-done-and-whats-next)
20. [Glossary](#20-glossary)
21. [Explaining it in an interview](#21-explaining-it-in-an-interview)

---

## 1. The one-paragraph summary

**AgentOS is a runtime for AI agents that survive crashes, pause for human approval, and show every
step they take.** An AI agent is a loop: ask the model what to do, run a tool, feed the result back,
repeat. AgentOS saves every step of that loop to Postgres. If the machine running an agent dies,
another machine carries on from the last saved step, without calling the model again or repeating an
action like sending an email. Sensitive actions can pause the agent until a person approves them, and a
dashboard shows a live timeline of everything the agent did, with tokens, cost and timing.

**Tech stack:** TypeScript monorepo (pnpm + Turborepo), Postgres 16 (Prisma), Redis 7 (BullMQ),
NestJS API, Next.js dashboard, Claude, OpenAI, Groq, Gemini or any OpenAI-compatible model, MCP, OpenTelemetry, Docker,
Testcontainers, k6.

---

## 2. The problem it solves

Most agent code looks like this and runs inside one process:

```ts
while (!done) {
  const reply = await llm.complete(messages);   // costs money, takes seconds
  const result = await runTool(reply.toolCall); // might send an email or charge a card
  messages.push(result);
}
```

That has three real problems in production:

| Problem | What goes wrong |
| --- | --- |
| **Crashes lose work** | A deploy, an out-of-memory kill or a network blip ends the process. The run vanishes halfway, and you've paid for model calls that produced nothing. |
| **Retries duplicate actions** | A tool call times out, so it's retried, but the first attempt actually worked. The customer gets two emails, or is charged twice. |
| **Nobody can see what happened** | When an agent does something strange, there's no record of which model call decided what, what it cost, or which tool failed. |

There's a fourth need too: **some actions should wait for a human** ("send this refund?"), and that
wait might be hours. Keeping a process alive for hours just to wait is fragile and wasteful.

---

## 3. The big idea: durable execution

The core trick is borrowed from systems like Temporal: **save the result of every step, and after a
crash, replay instead of re-run.**

Think of it like a video game with a save point after every action. If the game crashes, you don't
start the level again; you load the last save. AgentOS does that for agent code:

```ts
const answer = await ctx.step("llm:1", () => claude.complete(...));    // result saved
const result = await ctx.step("tool:web_search", () => search(query)); // result saved
```

`ctx.step(name, fn)` means: "if this step already finished in a previous attempt, give me the saved
result; otherwise run `fn`, save its result, then give it to me."

After a crash, a new worker runs the agent code **from the very top**. Steps that already finished
return instantly from the database (no model call, no tool call). The first unfinished step is where
real work picks up again. That's **replay**.

---

## 4. The pieces of the system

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

| Piece | What it is | Its job |
| --- | --- | --- |
| **API** (`apps/api`) | NestJS server on port 4000 | Front door. Starts runs, lists them, takes approval decisions, registers agents and MCP servers, streams live updates. It never runs agent code itself. |
| **Workers** (`apps/worker`) | Node processes (you can run many) | The muscle. They claim runs and execute them step by step. |
| **Dashboard** (`apps/web`) | Next.js app on port 3100 | The window. Runs list, live timelines, approvals inbox, agents, MCP servers. |
| **Postgres** | The database | **The single source of truth.** Every run, step, event and approval lives here. If it's not in Postgres, it didn't happen. |
| **Redis (BullMQ)** | A fast message queue | Only a **doorbell**: "run X might be ready, come look." If Redis loses a message, nothing breaks; workers also poll Postgres on a timer (the **sweeper**). Redis makes things fast; Postgres makes them correct. |
| **LLM providers** | Claude, OpenAI, Groq, Gemini, or any OpenAI-compatible API | The model the agent thinks with. |
| **Tools + MCP servers** | Built-in tools, your TypeScript tools, external MCP servers | What the agent can *do*. |
| **Jaeger** (optional) | Tracing UI | Shows OpenTelemetry traces of runs. |

---

## 5. The life of one run, step by step

Example: you ask `research-assistant` to "Explain durable execution and cite 3 sources."

**1. Start.** You (or the dashboard, or the SDK) call `POST /agents/:id/runs`. The API inserts a row
into `runs` with status `queued`, then rings the Redis doorbell. If you send an `Idempotency-Key`
header, a double-click still creates only one run.

**2. Claim.** A worker hears the doorbell (or finds the run on its next poll) and claims it in one SQL
statement with `FOR UPDATE SKIP LOCKED`. That means two workers can never grab the same run: the second
one just skips locked rows. The worker now holds a **lease**: it owns the run until
`lease_expires_at`, and renews it every 10 seconds (the **heartbeat**).

**3. Execute.** The worker runs the agent loop. Each action is a saved step:

| seq | step | what happens |
| --- | --- | --- |
| 1 | `llm:1` | Claude decides to search the web |
| 2 | `tool:web_search` | search runs; results saved |
| 3 | `llm:2` | Claude reads results, decides to search again |
| 4 | `tool:web_search` | ... |
| 5 | `llm:3` | Claude writes the final answer |

Every step's output and a `step_completed` event are written **in one transaction**, so the database
never has half a step.

**4. A crash (the interesting part).** Suppose the worker is `kill -9`'d during step 3. It stops
heartbeating, so its lease expires. Another worker's claim query matches
`status = 'running' AND lease_expires_at < now()` and takes over. It runs the agent code from the top:
steps 1 and 2 return their saved outputs instantly, and step 3 runs for real. The user just sees the
run continue, and the timeline records the extra attempt.

**5. An approval.** If Claude asks to call `send_email` and the agent's policy says `send_email` needs
approval, the engine, in one transaction:
- writes an `approvals` row with the exact arguments,
- sets the run to `waiting_approval`,
- **releases the lease**.

No worker is busy now. The run can wait for days. When someone clicks Approve (optionally editing the
arguments) or Reject (with a reason), the run is re-queued. Any worker replays to the wait point and
continues. A rejection goes back to the model as the tool's result ("The user rejected this action
because ..."), so the agent can change its plan. Unanswered approvals can expire.

**6. Done.** The final answer is saved and the run becomes `completed`. Throughout, the dashboard
updated live: Postgres `LISTEN/NOTIFY` tells the API "run X has new events", and the API pushes them to
the browser over **Server-Sent Events (SSE)**.

### Run statuses

```
queued ──► running ──► completed
             │  ▲
             │  └── (lease expired: another worker takes over)
             ├──► waiting_approval ──► (decision) ──► queued
             ├──► sleeping ──► (wake time reached) ──► queued
             ├──► failed     (retry from the failed step with POST /runs/:id/retry)
             └──► cancelled  (stops at the next step boundary)
```

---

## 6. Core concepts in depth

### 6.1 Replay and the determinism rule

Because code is re-run from the top on recovery, the code *between* steps must make the same decisions
every time. If it doesn't, replay could ask for different steps than history recorded.

- Use `ctx.now()` and `ctx.uuid()`, which are recorded as steps, **not** `Date.now()` or
  `Math.random()`.
- If replayed code asks for a different step than history recorded (for example it asks for
  `tool:send_email` where history has `tool:web_search` at that seq), the engine fails the run with a
  **`NonDeterminismError`** rather than silently corrupting it.
- Agents are **versioned**: changing an agent definition creates a new version, and in-flight runs keep
  replaying against the version they started with. So editing a prompt never breaks a running run.

Code: `packages/engine/src/context.ts`.

### 6.2 Leases and fencing

A **lease** is ownership with an expiry date. The claim query:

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

**The zombie problem:** a worker might *freeze* (long garbage-collection pause, network partition)
rather than die. Its lease expires, worker B takes over, and then worker A wakes up and tries to keep
writing. **Fencing** stops this: every write locks the run row and checks `lease_owner = me` in the
same transaction. Worker A's write is refused, and A aborts at its next step.

Code: `packages/engine/src/store.ts`, `packages/engine/src/worker.ts`.

### 6.3 At-least-once execution, exactly-once effects

No system can promise a step runs *exactly* once: a worker can die after the email was sent but before
"step done" was saved. So the step will run again. AgentOS is honest about that and guarantees
**at-least-once execution**, then makes **effects** happen exactly once using **idempotency keys**:

- Every step gets the key `run_id:seq`. It's the same on every retry and replay.
- Tools receive the key. Providers that support it get it in a header: `send_email` passes it to
  Resend's `Idempotency-Key`, and `http_request` sends it on non-GET requests. The provider ignores
  the duplicate.
- For effects in your own database, `ctx.once()` inserts the key into the `processed_keys` table **in
  the same transaction** as the effect. A retry finds the key already there and returns the recorded
  result.

### 6.4 Retries

Code: `packages/engine/src/retry.ts`.

- **Exponential backoff with jitter:** wait `base · 2^attempt + random` between attempts, so retries
  don't all hit a struggling service at the same moment.
- **Per-attempt timeouts** using `AbortController`: a hung call is cancelled, not waited on forever.
- **Error classification:** 429, 5xx, timeouts and network errors are retried; other 4xx errors and
  bad input fail the step immediately (retrying them can't help).
- The **attempt counter is stored on the step row**, so a crash doesn't reset it.

### 6.5 The doorbell and the sweeper

Redis/BullMQ delivers "run X may be ready" so workers react in milliseconds. But Redis is not trusted
for correctness: every worker also polls Postgres every few seconds (the **sweeper**). Lose Redis
entirely (`DISABLE_REDIS=1`) and everything still works, just with more latency.

Code: `packages/engine/src/doorbell.ts`.

### 6.6 Queues: sending each run to a worker that has its code

Every agent and run has a **queue** (a name, default `"default"`). A worker claims only runs on the
queues it listens to: the claim query adds `AND queue = ANY($queues)`. Why: a tool written with
`defineTool()` is code, and only the worker process that has that code can run it. If every worker
claimed every run, a stock worker could grab a support-bot run and fail with "tool is not registered".

- Stock workers (the Docker image) listen to `default` (`AGENTOS_QUEUES` changes that).
- A user's own worker (`startWorker({ queues: ["support"], agents, tools })`) listens to its queues.
- An agent's queue is copied onto each run when it starts, so the run goes to the right workers.

The doorbell is split the same way: one BullMQ queue per run queue (`agentos-wake` for default,
`agentos-wake-<queue>` for others). A BullMQ job goes to exactly one listener, so a shared doorbell
could hand a "support" wake-up to a worker that can't claim it, and the right worker would only find
the run on its next poll.

### 6.7 Durable sleep

A workflow can sleep (set `status = sleeping` and a `next_wake_at`). Like approvals, no process is held
while it sleeps; the claim query picks it up once the wake time passes.

### 6.8 Batched notifications

Live updates use Postgres `NOTIFY`. Originally every step transaction called `pg_notify`, and the load
test showed that serialized every commit (see [section 13](#13-testing-and-the-load-test)). Now the
store queues "run X has new events" and sends one batched notify every 50 ms *after* commit. A crash in
that window only delays a UI update; the SSE endpoint also re-reads every 5 seconds as a fallback. The
old behaviour is available with `AGENTOS_NOTIFY_MODE=inline`.

---

## 7. The database

Defined in `packages/db/prisma/schema.prisma`. Nine tables:

| Table | Holds | Why it matters |
| --- | --- | --- |
| `Project` | A tenant and its API key | Every API route is scoped to a project |
| `Agent` | Agent definitions: model, prompt, tools, approval policy, **version**, queue | Runs pin to a version |
| `Run` | One execution: status, input, output, **queue**, **lease owner/expiry**, next wake time | The unit of work workers claim |
| `Step` | Each step: seq, name, status, output, attempts, timing | **This is what replay reads** |
| `RunEvent` | Ordered event log per run (`seq`) | Feeds the live timeline and SSE |
| `Approval` | Pending/approved/rejected/expired requests with tool args | Human-in-the-loop |
| `LlmCall` | Model, tokens, cost, latency for every model call | Cost and performance tracking |
| `McpServer` | Registered MCP servers (credentials **encrypted**) | External tools |
| `ProcessedKey` | Idempotency keys for `ctx.once()` | Exactly-once effects |

Status enums: runs (`queued`, `running`, `waiting_approval`, `sleeping`, `completed`, `failed`,
`cancelled`), steps (`running`, `completed`, `failed`, `waiting`), approvals (`pending`, `approved`,
`rejected`, `expired`).

---

## 8. The repository, folder by folder

```
agentos/
├── apps/
│   ├── api/              NestJS API
│   │   └── src/
│   │       ├── main.ts               starts the server (port 4000)
│   │       ├── auth.guard.ts         checks "Authorization: Bearer <api key>"
│   │       ├── events-hub.ts         LISTEN/NOTIFY → SSE fan-out
│   │       └── modules/              runs, agents, approvals, mcp, metrics controllers
│   ├── worker/           the stock worker process (the Docker image)
│   │   └── src/
│   │       ├── main.ts               startWorker() with this repo's agents, tools and workflows
│   │       ├── agents/research.ts    example agent (research-assistant) + code tools
│   │       ├── workflows/            toy, approval-demo, bench (no LLM needed)
│   │       ├── start-run.ts / start-agent.ts   CLI helpers to start runs
│   │       └── telemetry.ts          OpenTelemetry + Sentry setup
│   └── web/              Next.js dashboard
│       └── src/app/      pages: home, runs, runs/[id], approvals, agents, mcp
├── packages/
│   ├── engine/           ★ durable execution engine (the heart)
│   │   └── src/
│   │       ├── context.ts    ctx.step / ctx.once / ctx.now / ctx.uuid, replay logic
│   │       ├── store.ts      all SQL: claiming, fenced writes, events, notifications
│   │       ├── worker.ts     poll loop, leases, heartbeats, concurrency
│   │       ├── retry.ts      backoff, timeouts, error classification
│   │       ├── doorbell.ts   Redis/BullMQ wake-ups
│   │       ├── tracing.ts    OpenTelemetry spans
│   │       └── errors.ts     NonDeterminismError, lease-lost errors, etc.
│   ├── runtime/          the agent loop built on the engine
│   │   └── src/
│   │       ├── agent-workflow.ts   LLM ↔ tool loop as durable steps, approval checks
│   │       ├── agents.ts           saving/versioning agent definitions
│   │       ├── providers/          anthropic, openai-compatible (OpenAI, Groq, Gemini, ...), pricing
│   │       ├── tools/builtin.ts    http_request, send_email, postgres_query, web_search
│   │       ├── mcp.ts              MCP client (stdio + HTTP)
│   │       └── secrets.ts          encryption for stored credentials
│   ├── sdk/              public npm package @paribeshn/agentos
│   │   └── src/          defineAgent, defineTool, builtin(), mcp(), AgentOS API client
│   ├── worker/           public npm package @paribeshn/agentos-worker
│   │   └── src/index.ts  startWorker(): engine + runtime as a library (bundled with tsup)
│   └── db/               Prisma schema, migrations; src/pool.ts is the Prisma-free pg pool
├── examples/
│   └── support-bot/      a user's project: own tools + own worker + SDK (installs from npm)
├── loadtest/             k6 script, chaos.sh (kills workers), report.ts
├── Dockerfile            builds migrate / api / worker / web images
├── docker-compose.yml    Postgres, Redis, Jaeger, and the "app" profile
└── README.md             public overview
```

**How the layers stack:** `engine` knows nothing about AI; it runs any durable workflow.
`runtime` builds the AI agent loop on top of `engine`. `packages/worker` plugs them together as
`startWorker()`, which both `apps/worker` and users' own projects call. `sdk` is what users write
agents with and call the API with. `api` and `web` read and control everything through Postgres.

---

## 9. Agents, tools and MCP

### Defining an agent (SDK)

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

- **model:** defaults to `claude-opus-5-5`.
- **provider:** `"anthropic"` (default), `"openai"`, `"groq"`, `"gemini"`, or `"openai-compatible"` for any
  other chat-completions endpoint. The workers need that provider's key (see section 15), and `model`
  must be that provider's model id. Several providers can be active at once.
- **tools:** built-ins, your own `defineTool` tools, or tools from a registered MCP server. Your own
  tools run in a worker that has their code (see "Your own tools" below).
- **queue:** which workers run it (default `"default"`, the stock workers). Agents with your own tools
  get their own queue.
- **approval.require:** tool names that must be approved by a person before running.
- **maxSteps:** a safety cap on the loop.

Agents can also be created **without code** through `POST /agents` (prompt + built-in tools + MCP).

### Your own tools: `@paribeshn/agentos-worker`

The SDK can send an agent's *definition* to the API, but not a tool's `run` function: code can't travel
over HTTP. So custom tools run in a worker the user starts in their own project:

```ts
import { startWorker } from "@paribeshn/agentos-worker";

await startWorker({
  databaseUrl: process.env.DATABASE_URL, // the AgentOS Postgres
  queues: ["support"],
  agents: [supportBot],   // synced to the agents table on start
  tools: [createTicket],  // the code
  workflows: [onboarding] // optional plain durable workflows (defineWorkflow)
});
```

It is the same engine and agent loop as the stock worker (`apps/worker/src/main.ts` calls the same
function). At start it checks that every code tool an agent uses was passed in, that no tool shadows a
built-in, and that the database has the AgentOS schema; it warns when an agent with custom tools sits
on the `default` queue. The worker connects to Postgres and Redis directly, so with the published
compose file you add `docker-compose.expose.yml` to publish them on localhost. Full example:
`examples/support-bot`.

### Built-in tools

| Tool | What it does |
| --- | --- |
| `http_request` | Calls any URL; sends the idempotency key on non-GET requests |
| `send_email` | Sends via Resend, or a dry-run through the exactly-once ledger when no key is set |
| `postgres_query` | Read-only transaction, statement timeout, 100-row cap |
| `web_search` | Tavily, or Wikipedia when there's no Tavily key |

### MCP (Model Context Protocol)

MCP is a standard way to expose tools to AI models. Register an MCP server (stdio or HTTP) with
`POST /mcp-servers`; its credentials are encrypted and never returned. Its tools then become available
to agents as `servername.toolname` (for example `github.create_issue`). This is the main way to connect
AgentOS to other systems without writing code inside it.

---

## 10. The API

Base URL `http://localhost:4000`. Every route except `/health` needs
`Authorization: Bearer <api key>` (locally `dev-key`).

| Method | Route | What it does |
| --- | --- | --- |
| POST | `/agents` | Create or update an agent (new version when it changes) |
| GET | `/agents`, `/agents/:id` | Latest agents; one agent with its versions |
| POST | `/agents/:id/runs` | Start an agent run. `Idempotency-Key` makes a double-click start one run |
| POST | `/runs` | Start a code-defined workflow run (`toy`, `approval-demo`, `bench`) |
| GET | `/runs?status=&agent=&cursor=` | List runs, cursor-paginated |
| GET | `/runs/:id` | Run with steps, LLM calls, approvals and totals |
| GET | `/runs/:id/events` | SSE: history, then live; resumable with `Last-Event-ID` |
| GET | `/events` | SSE: project-wide live feed |
| POST | `/runs/:id/cancel` | Cancel; a running run stops at the next step boundary |
| POST | `/runs/:id/retry` | Retry a failed run from its failed step |
| GET | `/approvals?status=pending` | Approvals inbox |
| POST | `/approvals/:id/decide` | `{decision: "approve" \| "reject", args?, reason?}` |
| POST | `/mcp-servers` | Register an MCP server |
| GET | `/mcp-servers` | List MCP servers |
| GET | `/mcp-servers/:id/tools` | List its tools (also a health check) |
| POST | `/mcp-servers/:id/test` | Call one tool with sample arguments |
| GET | `/metrics` | Prometheus metrics: queue depth, runs by status, step failures, latency |
| GET | `/health` | `{"ok":true}` |

---

## 11. The dashboard

Next.js app at `http://localhost:3100`. Pages:

| Page | Shows |
| --- | --- |
| `/` | Redirects to `/runs` |
| `/runs` | A **Start run** form (pick an agent, type a prompt), then all runs with status filters, cost and paging |
| `/runs/[id]` | **The timeline:** a live waterfall of every step (LLM call, tool call, approval wait, retries), with tokens, cost and latency, plus **Cancel** and **Retry** buttons |
| `/approvals` | Pending approvals; approve, edit arguments, or reject with a reason |
| `/agents` | Agents and their versions |
| `/mcp` | Registered MCP servers and their tools |

The dashboard talks to the API with `AGENTOS_API_KEY`. Setting `DASHBOARD_PASSWORD` adds a simple
password gate (real login with AuthKit isn't built yet).

---

## 12. Tracing and observability

- **Per step:** start/end times and attempts are stored on `steps`.
- **Per LLM call:** tokens, cost (from `providers/pricing.ts`) and latency in `llm_calls`.
- **Live timeline:** `RunEvent` rows → `LISTEN/NOTIFY` → API → SSE → dashboard.
- **OpenTelemetry:** one span per run and per step attempt, with GenAI attributes on LLM steps. Set
  `OTEL_EXPORTER_OTLP_ENDPOINT` to Jaeger or Grafana Tempo to see them. `docker compose up jaeger`
  starts Jaeger locally.
- **Prometheus:** `/metrics` on the API.
- **Logs:** structured JSON (pino). **Errors:** Sentry when `SENTRY_DSN` is set.

---

## 13. Testing and the load test

### Automated tests

`pnpm test` runs 45 tests against **real Postgres and Redis** (started automatically with
Testcontainers), in CI too:

| Test file | Covers |
| --- | --- |
| `engine/test/chaos.test.ts` | 100 runs, 4 worker processes, one `SIGKILL`ed every 400 ms; every run completes and every effect is recorded exactly once |
| `engine/test/engine.test.ts` | Steps, replay, lease fencing, `SKIP LOCKED` claims, durable sleep, cancel, retry-from-failed |
| `engine/test/retry.test.ts` | Backoff, timeouts, error classification |
| `engine/test/approval.test.ts` | Approvals across a restart of every worker, edits, rejections, expiry |
| `engine/test/doorbell.test.ts` | Redis wake-ups and the polling fallback |
| `runtime/test/agent.test.ts` | Agent loop with a scripted model, including replay after a crash without re-calling the model |
| `runtime/test/providers.test.ts` | Pricing (including `AGENTOS_MODEL_PRICES`), which providers each env var enables, OpenAI's token field, message translation |
| `runtime/test/mcp.test.ts` | MCP client |
| `api/test/api.test.ts` | API end to end, including SSE |

### The load test (`loadtest/`)

1. `chaos.sh` runs 4 workers and, every 3 seconds, kills a random one with `SIGKILL` and starts a
   replacement.
2. k6 (`start-runs.js`, 20 virtual users) starts 1,000 `bench` runs. Each has three 50 ms work steps
   and two exactly-once effects.
3. `report.ts` reads the results straight from Postgres.

**Result:** every run completed, with **0 lost runs and 0 missing or duplicate effects**, while 10–17
workers were killed per test, at **1,700–2,500 runs/min** on a laptop.

**The bottleneck it found:** sampling `pg_stat_activity` showed most sessions waiting on a lock at
`COMMIT`. Each step transaction called `pg_notify`, and Postgres takes a global lock at commit for any
transaction that notified, so every commit in every worker waited in line. Moving notifications out of
step transactions into a 50 ms batch (commit `f0bcf87`) raised throughput and cut p95 step overhead
from 100–124 ms to 32–70 ms.

---

## 14. Running it locally

### Option 1: everything in Docker (easiest)

```bash
docker compose --profile app up -d           # add --build after code changes
```

- Dashboard: http://localhost:3100
- API: http://localhost:4000 (`curl localhost:4000/health`)

```bash
docker compose --profile app logs -f worker  # watch workers
docker compose --profile app stop            # stop (data is kept)
```

Compose reads `.env` automatically, so put `ANTHROPIC_API_KEY` (and optionally `DASHBOARD_PASSWORD`)
there.

### Option 2: app on your machine, database in Docker (best for development)

```bash
pnpm install
cp .env.example .env        # add ANTHROPIC_API_KEY to run real agents
pnpm db:up                  # Postgres on :5544, Redis on :6380
pnpm db:migrate
pnpm build

# three terminals
pnpm --filter @agentos/api start       # :4000
pnpm --filter @agentos/worker start    # syncs example agents on boot
pnpm --filter @agentos/web start       # :3100 (needs AGENTOS_API_KEY=dev-key in apps/web/.env.local)
```

Don't run both options at once: they use the same ports.

### Useful scripts

| Command | Does |
| --- | --- |
| `pnpm build` | Build everything (Turborepo) |
| `pnpm dev` | Run everything in watch mode |
| `pnpm test` | All tests (needs Docker for Testcontainers) |
| `pnpm typecheck` | TypeScript checks |
| `pnpm db:up` / `pnpm db:down` | Start / stop Postgres and Redis |
| `pnpm db:migrate` | Apply database migrations |
| `pnpm db:generate` | Regenerate the Prisma client |

---

## 15. Configuration (environment variables)

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection (`postgresql://agentos:agentos@localhost:5544/agentos` locally) |
| `REDIS_URL` | Redis connection (`redis://localhost:6380` locally) |
| `ANTHROPIC_API_KEY` | Claude. Without it, Claude agent runs fail at once with "provider is not configured: set ANTHROPIC_API_KEY". |
| `OPENAI_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY` | Enable the `openai`, `groq`, `gemini` providers (optional `OPENAI_BASE_URL`, `GROQ_BASE_URL`, `GEMINI_BASE_URL` override the endpoint) |
| `OPENAI_COMPAT_BASE_URL`, `OPENAI_COMPAT_API_KEY` | Any other OpenAI-compatible endpoint (Ollama, vLLM, Together, ...) |
| `AGENTOS_MODEL_PRICES` | Prices for non-Claude models, JSON of USD per 1M tokens: `{"model-id":{"input":0.5,"output":1.5}}` |
| `RESEND_API_KEY`, `EMAIL_FROM` | Real email for `send_email` (dry-run without it) |
| `TAVILY_API_KEY` | Better web search (Wikipedia without it) |
| `API_PORT` | API port (4000) |
| `AGENTOS_API_KEY` | The API key clients use (`dev-key` locally) |
| `ENCRYPTION_KEY` | Encrypts stored MCP credentials. **Change it for anything real.** |
| `DASHBOARD_PASSWORD` | Optional password gate on the dashboard |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Where to send traces (Jaeger/Tempo) |
| `SENTRY_DSN` | Error reporting |
| `LOG_LEVEL` | Log verbosity |
| `LEASE_MS`, `HEARTBEAT_MS`, `POLL_MS` | Worker tuning (defaults 30 s, 10 s, 3 s with Redis) |
| `DISABLE_REDIS=1` | Run without Redis (polling only) |
| `AGENTOS_NOTIFY_MODE=inline` | Old per-transaction NOTIFY behaviour (for comparison) |
| `AGENTOS_SEED_AGENTS=0` | Don't sync the example agents on worker start |
| `AGENTOS_QUEUES` | Queues the stock worker claims from, comma-separated (default `default`) |
| `POSTGRES_PORT`, `REDIS_PORT`, `EXPOSE_BIND` | With `deploy/docker-compose.expose.yml`: where Postgres and Redis are published for your own workers (5544, 6380, 127.0.0.1) |

---

## 16. Demos to try

**Crash recovery (no API key needed).** The `toy` workflow is 5 steps × 2 seconds:

```bash
curl -s localhost:4000/runs -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' -d '{"workflow":"toy"}'
```

Open the run in the dashboard. During step 3, kill the worker running it
(`docker kill agentos-worker-1` in Docker mode, or Ctrl+C / `kill -9` in Option 2). Watch the other
worker take over after the lease expires; steps 1–2 are not re-run.

**Human approval (no API key needed):**

```bash
curl -s localhost:4000/runs -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -d '{"workflow":"approval-demo","input":{"to":"you@example.com"}}'
```

The run pauses before "sending" an email. Restart every worker if you like, then approve it in
`/approvals`. It continues.

**A real agent (needs `ANTHROPIC_API_KEY`):**

```bash
pnpm --filter @agentos/worker start:agent research-assistant "What is durable execution? Cite 3 sources."
```

Watch each LLM call and search in the timeline, with tokens and cost.

---

## 17. How others would use it

Today AgentOS is **self-hosted software**, not a platform you run for others. Someone who wants
crash-safe agents runs the whole stack on their own machines, with their own data and model keys.

- **The platform:** the Docker images from GHCR (`deploy/docker-compose.yml`): API, dashboard,
  stock workers, Postgres, Redis.
- **Agents with built-in and MCP tools:** created from any app with the SDK (`@paribeshn/agentos`) or
  `POST /agents`. The stock workers run them. No code inside AgentOS.
- **Agents with their own tools, and plain durable workflows:** the user runs their own worker with
  `@paribeshn/agentos-worker` (`startWorker({ queues, agents, tools })`), the way Temporal workers
  work. Queues keep those runs away from the stock workers.
- **Not yet:** multi-tenancy is partial (projects and API keys exist, but one install uses one
  default project).

A hosted platform (like Temporal Cloud) would additionally need full tenant isolation, login, secret
management, billing, and a safe way to run customers' code.

---

## 18. Tradeoffs and limits

- **Postgres is the bottleneck by design.** One database is simple and correct. Beyond it: partition by
  run id, batch claims, move old `run_events` to cheaper storage.
- **`FOR UPDATE SKIP LOCKED` stops scaling** when very many workers scan the same hot rows.
- **Determinism is on the developer.** The engine detects step-name mismatches on replay, but can't
  catch every non-deterministic value used between steps.
- **Exactly-once needs cooperation.** A tool with no idempotency key and no transactional ledger can
  still repeat an effect after a crash mid-call. The engine makes that window small and visible
  (attempt counts), not impossible.
- **Live updates are best-effort.** A crash can drop a notification; the 5-second re-read covers it.
  Data is never lost, only display latency.
- **Your own worker needs the database.** It connects to Postgres and Redis directly. Fine when
  self-hosting; a worker on another network needs a private network or tunnel.
- **Very long tool calls** (30 min+) should complete asynchronously (call back and let the run sleep)
  rather than hold a lease. Not built yet.

---

## 19. What's done and what's next

**Done (v1):** durable steps and replay, leases and fencing, retries, idempotency and `ctx.once`,
durable sleep, cancel and retry, versioned agents, built-in tools, MCP, approvals, tracing (DB +
OpenTelemetry + Prometheus), the dashboard, the chaos test and load test, Docker images and the compose
`app` profile, README. Published: Docker images on GHCR, the SDK on npm (`@paribeshn/agentos`), named
providers (OpenAI, Groq, Gemini). v0.3: queues and the worker library (`@paribeshn/agentos-worker`) with
the `examples/support-bot` project.

**Next / not done:**

- AuthKit login for the dashboard (only an optional password gate today)
- AWS deployment
- Live LLM runs tested with a real `ANTHROPIC_API_KEY`
- Slack approval buttons, scheduled runs, multi-agent (child runs), async long-running tools
- Demo video

---

## 20. Glossary

| Term | Meaning |
| --- | --- |
| **Agent** | An LLM in a loop that can call tools to reach a goal |
| **Run** | One execution of an agent or workflow |
| **Step** | One saved unit of work in a run (an LLM call, a tool call, a wait) |
| **Durable execution** | Running code so its progress survives crashes |
| **Replay** | Re-running code from the top while returning saved results for finished steps |
| **Determinism** | Code that makes the same decisions every time it runs with the same history |
| **Worker** | A process that claims runs and executes them |
| **Lease** | Time-limited ownership of a run by one worker |
| **Heartbeat** | The worker renewing its lease periodically |
| **Fencing** | Rejecting writes from a worker that no longer owns the lease |
| **`SKIP LOCKED`** | Postgres option that lets many workers claim different rows without blocking each other |
| **Idempotency key** | A unique key per action so doing it twice has the effect of doing it once |
| **At-least-once / exactly-once** | A step may *run* more than once; its *effect* happens once |
| **Backoff with jitter** | Waiting longer after each failure, plus randomness, before retrying |
| **Doorbell** | Redis message saying "work may be ready"; a speed-up, not a guarantee |
| **Sweeper** | The periodic Postgres poll that catches anything the doorbell missed |
| **Human-in-the-loop** | Pausing for a person to approve, edit or reject an action |
| **MCP** | Model Context Protocol: a standard way to expose tools to AI models |
| **SSE** | Server-Sent Events: a one-way live stream from server to browser |
| **LISTEN/NOTIFY** | Postgres's built-in publish/subscribe messaging |
| **OpenTelemetry (OTel)** | Standard format for traces, metrics and logs |
| **Span** | One timed operation in a trace |
| **Monorepo** | One repository holding several apps and packages |

---

## 21. Explaining it in an interview

**30-second pitch:**
"AgentOS is a runtime that makes AI agents production-safe. Every LLM call and tool call is a durable
step in Postgres, so if a worker crashes, another one replays the saved history and continues without
re-calling the model or repeating side effects. Idempotency keys give exactly-once effects, sensitive
tools pause for human approval without holding a process, and a live dashboard traces every step with
cost and latency. I proved it with a chaos load test: 1,000 runs while killing workers every 3 seconds,
zero lost runs, zero duplicate effects."

**Questions you'll likely get, and short answers:**

- *Why Postgres and not just Redis/BullMQ?* Postgres gives transactions, so a step's output and its
  event commit together, and fencing checks happen atomically. Redis is only used to wake workers
  faster; losing it costs latency, never correctness.
- *What happens if two workers grab the same run?* They can't: the claim uses
  `FOR UPDATE SKIP LOCKED`. And if a frozen worker wakes up after losing its lease, fencing rejects its
  writes.
- *Can you guarantee exactly-once?* Execution is at-least-once, which is unavoidable. Effects are made
  exactly-once with idempotency keys (`run_id:seq`), either passed to providers or committed to a
  ledger in the same transaction as the effect.
- *Why must code be deterministic?* Recovery replays the code from the top. If it took a different
  path, history wouldn't match. The engine detects mismatches and fails fast with
  `NonDeterminismError`.
- *How does approval work without blocking?* The run is set to `waiting_approval` and the lease is
  released in one transaction. Any worker resumes it later by replaying to that point.
- *What was the hardest bug / most interesting finding?* The load test showed Postgres `NOTIFY` inside
  step transactions serialized every commit behind a global lock. Batching notifications after commit
  cut p95 step overhead roughly in half.
- *How would you scale it further?* Batch claims, partition runs by id, archive old events, and
  eventually shard Postgres.
- *How is it different from Temporal?* Same core idea (durable execution with replay), but purpose-built
  for agents: LLM cost/token tracing, tool approval policies, MCP integration, and a lightweight stack
  (just Postgres + Redis).
