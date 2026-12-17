# AgentOS Codebase Walkthrough

A file-by-file tour of the source code. [PROJECT_GUIDE.md](PROJECT_GUIDE.md) explains *what* the system
does and *why*; this document explains *how each file does it*. Read it with the code open beside it.

---

## Contents

1. [How to read this codebase](#1-how-to-read-this-codebase)
2. [Root files](#2-root-files)
3. [packages/db: the database](#3-packagesdb-the-database)
4. [packages/engine: durable execution (the heart)](#4-packagesengine-durable-execution-the-heart)
5. [packages/sdk: the public API for agent authors](#5-packagessdk-the-public-api-for-agent-authors)
6. [packages/runtime: the AI agent layer](#6-packagesruntime-the-ai-agent-layer)
7. [packages/worker: startWorker()](#7-packagesworker-startworker-paribeshnagentos-worker)
8. [apps/worker: the stock worker](#8-appsworker-the-stock-worker-the-docker-image)
9. [apps/api: the HTTP API](#9-appsapi-the-http-api)
10. [apps/web: the dashboard](#10-appsweb-the-dashboard)
11. [Tests](#11-tests)
12. [loadtest/](#12-loadtest)
13. [Following one request through the files](#13-following-one-request-through-the-files)
14. [Things worth knowing that aren't obvious](#14-things-worth-knowing-that-arent-obvious)

---

## 1. How to read this codebase

**Dependency order** (each layer only imports from the ones above it):

```
packages/db        ← Postgres connection + Prisma schema
packages/sdk       ← defineAgent / defineTool types (depends only on zod)
packages/engine    ← durable execution; knows nothing about AI   (uses db)
packages/runtime   ← AI agent loop on top of the engine          (uses db, engine, sdk)
packages/worker    ← startWorker(): engine + runtime as a library (bundles db, engine, runtime)
apps/worker        ← the stock worker process: calls startWorker() (uses packages/worker)
apps/api           ← HTTP front door                             (uses db, engine, runtime)
apps/web           ← dashboard; talks only to the API over HTTP
```

**Suggested reading order** (about 2,000 lines of real logic):

1. `packages/engine/src/types.ts` and `errors.ts`: the vocabulary
2. `packages/engine/src/context.ts`: `ctx.step()`, replay, approvals, sleep (**the most important file**)
3. `packages/engine/src/store.ts`: every SQL statement the engine runs
4. `packages/engine/src/worker.ts`: the claim loop and heartbeats
5. `apps/worker/src/workflows/toy.ts`: the simplest real workflow
6. `packages/runtime/src/agent-workflow.ts`: the AI agent loop built from steps
7. Then the API and the dashboard

---

## 2. Root files

| File | What it does |
| --- | --- |
| `package.json` | Root scripts: `build`, `dev`, `test`, `typecheck` (all through Turborepo), and `db:up`, `db:down`, `db:migrate`, `db:generate`. |
| `pnpm-workspace.yaml` | Declares the workspace: `apps/*`, `packages/*`, `loadtest`. `onlyBuiltDependencies` lists the packages allowed to run install scripts (Prisma, esbuild, etc.). |
| `turbo.json` | Task graph. `"dependsOn": ["^build"]` means "build my dependencies first", so `packages/db` builds before `engine`, which builds before `runtime`, and so on. `test` and `dev` are never cached. |
| `tsconfig.base.json` | Shared TypeScript settings every package extends. |
| `docker-compose.yml` | **Default:** `postgres` (port 5544) and `redis` (port 6380). **`app` profile:** `migrate`, `api` (4000), `worker` (2 replicas), `web` (3100). **`observability` profile:** `jaeger` (UI on 16686). The `&app-env` YAML anchor shares one environment block between migrate, api and worker. |
| `Dockerfile` | Multi-stage build. `build` compiles the whole monorepo once; `deps-api` / `deps-worker` / `deps-migrate` install only each image's production dependencies; the final `migrate`, `api`, `worker` and `web` (Next.js standalone) stages copy just their own `dist`. Pick one with `--target`. |
| `deploy/` | For users: `docker-compose.yml` runs the published GHCR images, `.env.example` is its config, and `docker-compose.expose.yml` publishes Postgres and Redis on localhost for users' own workers. |
| `examples/support-bot/` | A standalone user project (not in the workspace; installs the packages from npm): custom tools, its own worker on queue `support`, and a script that starts runs with the SDK. |
| `.github/workflows/release.yml` | On a `v*` tag: builds the four images for amd64 and arm64 and pushes them to `ghcr.io/paribesh01/agentos-*` with the version and `latest` tags. |
| `.dockerignore` | Keeps `node_modules`, build output and `.env` out of the Docker build context. |
| `.env.example` | Template for `.env` (see the guide's configuration section). |
| `.github/workflows/ci.yml` | CI on every push and PR: install, build, typecheck, test. Tests start real Postgres/Redis through Testcontainers on the runner, including the chaos test. |

---

## 3. packages/db: the database

### `prisma/schema.prisma`

The data model: 9 tables (`projects`, `agents`, `runs`, `steps`, `run_events`, `approvals`, `llm_calls`,
`mcp_servers`, `processed_keys`) and 3 enums (`run_status`, `step_status`, `approval_status`). Important
constraints that the engine relies on:

- `steps` is unique on `(run_id, seq)`: one row per step position, updated on each attempt.
- `approvals` is unique on `(run_id, step_seq)`: one approval per wait point.
- `runs.idempotency_key` is unique: a repeated "start run" request returns the same run.
- `agents` is unique on `(project_id, name, version)`: immutable versions.
- `processed_keys.key` is the primary key: the exactly-once ledger.
- Index on `runs(status, next_wake_at)`: makes the claim query fast.

### `prisma/migrations/`

Four SQL migrations, applied in order: `init` (all tables), `db_generated_ids` (UUIDs generated by
Postgres with `gen_random_uuid()`, so raw SQL inserts don't need to supply ids), `timestamptz` (all
timestamps with time zone), `queues` (a `queue` column on `agents` and `runs`, default `'default'`, and
an index on `runs(queue, status, next_wake_at)` for the claim query).

### `prisma.config.ts`

Tells the Prisma CLI where the schema and migrations are, and loads `DATABASE_URL` from the root `.env`.

### `src/pool.ts` and `src/index.ts`

`src/pool.ts` (import path `@agentos/db/pool`) has everything that doesn't need Prisma. The engine and
runtime import only from it, so the published worker library doesn't pull Prisma in. `src/index.ts`
re-exports it and adds the Prisma client:

- `createPool(url, max)`: a raw `pg` connection pool. **The engine uses raw SQL, not Prisma**, because
  its hot path needs exact control over transactions, `FOR UPDATE SKIP LOCKED` and row locks. It also
  attaches an `error` listener so a dropped idle connection doesn't crash the process.
- `createPrisma(url)`: a Prisma client (available to the API; in practice the controllers mostly use
  raw SQL too).
- `DEFAULT_PROJECT_ID`: the fixed project id `00000000-…-0001` used by the single-tenant setup.

---

## 4. packages/engine: durable execution (the heart)

The engine runs any "workflow" (an async function) durably. It has no idea what an LLM is.

### `src/types.ts`

- `Workflow` / `defineWorkflow(name, fn)`: a workflow is just a name plus
  `async (ctx, input) => output`. The worker looks workflows up by the name stored in `runs.workflow`.
- `RunRow`, `StepRow`, `ApprovalRow`: TypeScript shapes of the database rows.
- `ApprovalDecision`: what `waitForApproval` returns (`approved` / `rejected` / `expired`, plus edited
  args, reason, who decided).
- `Logger` and `consoleLogger`: a minimal logger interface so the engine doesn't depend on pino.

### `src/errors.ts`

Errors here are mostly **control flow**, not bugs:

| Error | Meaning |
| --- | --- |
| `SuspendSignal` | "Stop executing this run for now" (sleeping or waiting for approval). Thrown on purpose; the worker catches it and does **not** mark the run failed. |
| `LeaseLostError` | This worker no longer owns the run. Stop quietly; someone else has it. |
| `NonDeterminismError` | Replay asked for step "X" at a position where history recorded step "Y". |
| `CancelledError` | The run was cancelled; raised at the next step boundary. |
| `serializeError()` | Turns any error into plain JSON (name, message, stack, status, code, retryable) for storage. |

### `src/context.ts`: `StepContext` (read this one carefully)

Every workflow receives a `ctx`. It keeps a counter `seq` and the run's `history` (all saved steps,
loaded from Postgres before execution starts).

**`ctx.step(name, fn, opts)`**, step by step:

1. `seq = ++this.seq`: steps are identified by position, not by name.
2. `recorded(seq, name)`: looks up history. If a step exists at this seq **with a different name**,
   throw `NonDeterminismError`.
3. If that step is `completed`, **return the saved output without calling `fn`**. That's replay.
4. Otherwise check the lease, build the idempotency key `${runId}:${seq}`, and enter the retry loop:
   - `store.startStep()` inserts the step row (or increments `attempt` if it already exists, e.g. after
     a crash). Because the attempt count is in the database, a crash counts as a used attempt.
   - Run `fn` inside an OpenTelemetry span and `withTimeout()`. `fn` receives
     `{ runId, stepId, seq, attempt, idempotencyKey, signal }`.
   - Success: `store.completeStep()` saves the output and a `step_completed` event in one transaction.
   - Failure: if it's a lease loss, suspend or cancel, rethrow. Otherwise classify with `isRetryable`.
     Fatal or out of attempts: `failStepAttempt(final=true)` and throw `StepFailedError`. Retryable:
     record the failed attempt, sleep with backoff (abortable if the lease is lost), loop again.

**`ctx.once(name, fn)`**: a step whose body runs inside `store.exactlyOnce()`, so the effect and its
idempotency key commit in the same database transaction.

**`ctx.waitForApproval(name, {toolName, args, timeoutMs})`**:

- First time: create the step, then `store.requestApproval()` (approval row + run parked + lease
  released, atomically), then throw `SuspendSignal`. Execution of this run stops here.
- After a decision, the run is re-queued; a worker replays to this seq, finds the step `waiting`, reads
  the approval row and returns the decision (and marks the step completed so future replays are instant).
- If it's still pending but past `expires_at`: mark it expired and return `{status: "expired"}`.
- If it's still pending and not expired (woken early): park again.
- Default timeout: 24 hours.

**`ctx.now()` / `ctx.uuid()`**: tiny steps that record a timestamp or UUID, so replays get the same
value. **`ctx.sleep(name, ms)`**: records a wake time, parks the run as `sleeping`, throws
`SuspendSignal`; after waking, replay finds the wake time and completes the step.

### `src/store.ts`: every SQL statement

The `Store` class is the only thing that writes engine state. Key methods:

| Method | What it does |
| --- | --- |
| `claimRun(workerId, leaseMs, runId?, queues?)` | The claim query (only runs on `queues`, when given): atomically picks the oldest runnable run with `FOR UPDATE SKIP LOCKED`, sets `lease_owner`, `lease_expires_at`, `status='running'`, increments `attempt`. Runnable = queued/sleeping and due, waiting_approval with an expired timeout, or running with an expired lease (dead worker). |
| `renewLease()` | Heartbeat: extends the lease **only if** `lease_owner` is still this worker. Returns false if lost. |
| `fenced(runId, workerId, fn)` | **Fencing.** Opens a transaction, locks the run row with `FOR UPDATE` *where `lease_owner = me`*. If no row: throw `LeaseLostError`. Every worker-side write goes through this. |
| `appendEvent()` | Inserts the next `run_events` row (seq = max+1, safe because the run row is locked) and queues a live-update notification. |
| `startStep()` / `completeStep()` / `failStepAttempt()` / `waitStep()` | Step lifecycle, each fenced and each logging an event. `startStep` also refuses to start a step on a cancelled run, which is how cancellation takes effect at step boundaries. |
| `suspendRun()` | Parks a run (sleeping / waiting_approval) and clears the lease. |
| `requestApproval()` | One transaction: step → waiting, insert approval, run → waiting_approval with `next_wake_at = expiresAt`, lease cleared, `approval_requested` event. |
| `decideApproval()` | API side (no lease needed, uses `locked()`): updates the approval only if still pending and not expired; re-queues the run; logs `approval_granted`/`approval_rejected`. If already decided, returns `{ok: false}` → the API answers 409. |
| `finishRun()` | Sets completed/failed/cancelled, output/error, clears the lease, logs `run_<status>`. |
| `createRun()` | Inserts a run (`ON CONFLICT (idempotency_key) DO NOTHING`; if it already existed, return that run). Logs `run_created`. |
| `exactlyOnce(key, scope, fn)` | Inserts the key into `processed_keys`; if it was already there, returns the stored result (duplicate). Otherwise runs `fn` **in the same transaction** and stores its result. |
| `requestCancel()` | Parked runs are cancelled immediately (pending approvals expired); running runs get `cancel_requested = true` and stop at the next step. |
| `retryRun()` | For failed runs: resets failed steps to attempt 0 and re-queues; completed steps replay. |
| `flushNotifications()` | The batched NOTIFY: every 50 ms, sends one `pg_notify` per run with new events, outside the step transactions (the fix found by the load test). `notify: "inline"` restores the old behaviour. |

### `src/worker.ts`: the `Worker` class

- **Constructor**: worker id = `hostname:pid:random`. Defaults: lease 30 s, heartbeat 10 s, poll 1 s,
  concurrency 5, queues `["default"]`.
- **`loop()`**: while running: if fewer than `concurrency` runs are active, try `claimRun()`. If it got
  one, start `execute(run)` without waiting (so one worker runs several runs at once). If nothing was
  claimed, `idle()`.
- **`idle()`**: waits `pollMs`, but `wake()` (called when the Redis doorbell rings) ends the wait early.
  That's how the doorbell speeds things up and the poll acts as the sweeper.
- **`execute(run)`**:
  1. Starts a heartbeat interval that calls `renewLease()`; if it returns false, aborts the
     `AbortController` whose signal every step watches.
  2. Finds the workflow by name (unknown → fail the run).
  3. Loads history (`loadSteps`), builds a `StepContext`, runs the workflow inside a span.
  4. On return: `finishRun(completed)`.
  5. On error: `SuspendSignal` → nothing to do except ring a delayed doorbell for the wake time;
     `CancelledError` → mark cancelled; `LeaseLostError` → walk away; anything else → mark failed and
     call `onRunFailed` (Sentry).
- **`stop()`**: graceful shutdown: stop claiming, wait for active runs, flush notifications.

### `src/retry.ts`

- `DEFAULT_RETRY`: 3 attempts, 500 ms base, 30 s cap.
- `FatalError` / `RetryableError`: throw these to force the decision.
- `isRetryable(err)`: explicit `retryable` flag wins; then timeouts/aborts retry; HTTP 408/409/429/5xx
  retry, other 4xx don't; network error codes (`ECONNRESET`, …) retry; programming errors
  (`TypeError`, `SyntaxError`, `ReferenceError`) don't; anything unknown retries.
- `backoffMs(attempt)`: `base × 2^(attempt-1) + random(0, base)`, capped.
- `withTimeout(fn, ms, parentSignal)`: runs `fn` with a signal that aborts on timeout *or* lease loss.
- `abortableSleep()`: a sleep that ends early if the signal aborts.

### `src/doorbell.ts`

- `Doorbell` interface: `ring(runId, delayMs?, queue?)`.
- `BullDoorbell`: adds a job to the BullMQ queue for the run's queue (optionally delayed, used for sleep
  and approval timeouts): `agentos-wake` for `default`, `agentos-wake-<queue>` for others
  (`doorbellQueueName()`). One Redis queue per run queue because a BullMQ job goes to exactly one
  listener: a shared one could wake a worker that isn't allowed to claim the run.
- `listenDoorbell(onRing, connection, log, queues)`: one BullMQ worker per queue that calls `onRing` for
  each job; `startWorker` calls `worker.wake()` from it. Redis errors are only logged ("falling back to
  polling").
- `noopDoorbell`: used when Redis is disabled.

### `src/tracing.ts`

- `inSpan(name, attrs, fn)`: wraps work in an OpenTelemetry span; marks errors, but treats
  `SuspendSignal` as a normal outcome (`agentos.suspended = true`).
- `annotate(attrs)`: adds attributes to the current span (used for token counts inside LLM steps).
- With no OpenTelemetry SDK registered, all of this is a no-op.

### `src/index.ts`

Re-exports everything above.

---

## 5. packages/sdk: the public API for agent authors

Published as `@paribeshn/agentos`. Depends only on `zod`.

### `src/tool.ts`

- `defineTool({name, description, input, run, sensitive?, retry?})`:
  - validates the name (`^[a-zA-Z0-9_-]{1,64}$`, the LLM tool-name rule);
  - converts the Zod schema to JSON Schema (what the model sees);
  - builds `parse()`, which validates the model's arguments and throws a **non-retryable** error if they
    are invalid (retrying the same bad input can't help);
  - `sensitive: true` means "always require approval".
- `ToolContext`: what `run` receives: `runId`, `idempotencyKey`, `attempt`, `signal`.
- `builtin(name)` and `mcp(server, {tools})`: references to tools that live elsewhere.

### `src/agent.ts`

- `defineAgent(def)`: fills defaults (`maxSteps: 20`, a default system prompt) and validates `queue`.
- `AgentSpec`: the **serializable** form stored in the `agents` table. Code tools become
  `{kind: "code", name}`, because functions can't be stored.
- `toAgentSpec(def)`: converts a definition into a spec. Note that `provider`, `effort`, `maxTokens` and
  the approval `timeoutMs` are all stored inside `approvalPolicy` (a JSON column), so no schema change was
  needed for them.

### `src/client.ts`: the `AgentOS` HTTP client

- `agents.upsert(def)`, `agents.get(id)`
- `runs.start(agentId, {prompt}, {idempotencyKey})`, `runs.get`, `runs.list`, `runs.cancel`, `runs.retry`
- `runs.startWorkflow(name, input, {queue, idempotencyKey})`: start a code workflow on a user's worker
- `runs.stream(id)`: an async generator that parses the SSE stream and stops at `run_completed`,
  `run_failed` or `run_cancelled`. Usage: `for await (const ev of client.runs.stream(id)) …`
- `approvals.list()`, `approvals.decide(id, {decision, args, reason})`

Nothing inside the repo uses this client yet (the dashboard has its own fetch helpers).

### `src/index.ts`

Re-exports tool, agent and client, plus `z` from zod so users don't need a separate import.

---

## 6. packages/runtime: the AI agent layer

### `src/agent-workflow.ts`: the agent loop (second most important file)

`createAgentWorkflow(deps)` returns a workflow named `"agent"`. Every agent run uses it.

1. **`load-agent` step**: reads the agent row by `run.agent_id`. As a step, so replays use the exact
   same definition even if the database changes.
2. **`resolve-tools` step**: `resolveTools()` turns the agent's tool references into a concrete list:
   - MCP references → asks the MCP server for its tools (each gets an `llmName` like `github__create_issue`
     and a `policyName` like `github.create_issue`);
   - builtin/code references → looked up in the worker's `tools` map (missing → `FatalError`).
   Recorded as a step so a replay sees the same tool set even if the MCP server changed.
3. Picks the provider (`approvalPolicy.provider` or `anthropic`).
4. **The loop**, for `turn = 1 … max_steps`:
   - **`llm:<turn>` step**: calls `provider.complete()` with the full message history and tool list,
     adds OpenTelemetry GenAI attributes, and inserts an `llm_calls` row (tokens, cost, latency). Retry
     policy: 5 attempts, 1 s base, 10-minute timeout.
   - Adds usage to the totals, appends the assistant message.
   - If the model didn't ask for tools → return `{text, stopReason, turns, usage}`. Refusals get a note.
   - Otherwise, for each tool call in order → `runToolCall()`, then send all results back in one user
     message.
5. Out of turns → return with `stopReason: "max_steps"`.

**`runToolCall()`**:

- Unknown tool name → an error result to the model (not a crash).
- `requiresApproval()` → `ctx.waitForApproval("approval:<tool>")`. Rejected → the model gets
  "The user rejected this action because …". Expired → `FatalError` (run fails). Approved with edits →
  use the edited arguments.
- **`tool:<name>` step**: MCP tools go through `mcp.callTool()`; builtin/code tools through
  `def.parse(args)` then `def.run(args, {runId, idempotencyKey, attempt, signal})`.
- If the tool fails for good (`StepFailedError`), the failure is **returned to the model** as an error
  result so it can change course. The run continues.
- Results over 50,000 characters are truncated.

**`requiresApproval(tool, policy)`**: true if the tool is `sensitive`, or its name is in
`policy.require`, or the policy contains `server.*` for its MCP server.

### `src/agents.ts`

- `upsertAgent(pool, projectId, spec)`: compares a **fingerprint** (canonical JSON of model, prompt,
  tools, policy, maxSteps, with object keys sorted) with the latest version. Same → return it
  (`created: false`). Different → insert version N+1. If two processes insert the same version at the
  same time, `ON CONFLICT DO NOTHING` makes one lose; it re-reads and tries again (up to 3 times).
- `latestAgentByName()`, `getAgent()`: simple lookups.

### `src/providers/types.ts`

The provider-neutral message format. It deliberately mirrors Anthropic's content blocks (`text`,
`tool_use`, `tool_result`, plus opaque blocks like thinking) so the Claude adapter passes them through
unchanged. Defines `LLMProvider.complete(request) → CompletionResult`.

### `src/providers/anthropic.ts`

- `AnthropicProvider`: calls Claude through the official SDK with **`maxRetries: 0`**, so retries happen
  in the engine (visible in the timeline and crash-safe) instead of hidden inside the SDK.
- Passes `effort` as `output_config`, and enables the server-side refusal fallback on models that
  support it.
- Counts cache-creation and cache-read tokens in input usage; computes cost with `pricing.ts`.
- `classifyAnthropicError()`: marks SDK errors retryable (429, 5xx, connection, timeouts) or fatal
  (other 4xx, missing credentials). **That's why a missing `ANTHROPIC_API_KEY` fails a run immediately
  instead of retrying.**
- `DEFAULT_CLAUDE_MODEL = "claude-opus-5-5"`.

### `src/providers/openai-compatible.ts`

- `toOpenAIMessages()`: translates the Anthropic-shaped history into chat-completions format
  (`tool_use` → `tool_calls`, `tool_result` → `role: "tool"` messages).
- `OpenAICompatibleProvider`: plain `fetch` to `<baseUrl>/chat/completions`; used for OpenAI, Groq,
  Gemini, Together, vLLM, Ollama, etc. Non-2xx responses carry `status`, so the engine's classifier
  decides retries. `maxTokensParam` picks the output-limit field: `max_tokens` (default) or
  `max_completion_tokens` (newer OpenAI models reject `max_tokens`).

### `src/providers/pricing.ts`

A table of USD per million tokens per Claude model, plus any prices in `AGENTOS_MODEL_PRICES` (JSON,
which also overrides built-in ones). `costUsd()` adds cache writes at 1.25× and cache reads at 0.1× the
input price. Unknown models cost 0.

### `src/providers/index.ts`

- `NAMED_PROVIDERS`: the built-in OpenAI-format providers `openai`, `groq`, `gemini`, each with a default
  base URL, the env var holding its key, and an env var to override the URL.
- `providersFromEnv()`: registers `anthropic` when `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`) is
  set, so a missing key fails a run with the clear "not configured" error; registers each named provider whose key is set;
  registers `openai-compatible` if `OPENAI_COMPAT_BASE_URL` and `OPENAI_COMPAT_API_KEY` are set.
- `providerSetupHint(name)`: the env var to set, used in the error when an agent asks for a provider the
  worker doesn't have.

### `src/tools/builtin.ts`

| Tool | Details |
| --- | --- |
| `http_request` | GET/POST/PUT/PATCH/DELETE. Non-GET requests carry `Idempotency-Key`. 5xx/429 throw (engine retries); other statuses are returned to the model as data. Body truncated to 20k chars. |
| `send_email` | `sensitive: true` (always needs approval). With `RESEND_API_KEY`: real send with `Idempotency-Key`. Without: a dry run recorded through `store.exactlyOnce()`. |
| `postgres_query` | `BEGIN READ ONLY`, 10 s statement timeout, max 100 rows, always rolled back. SQL errors (codes 42/25/22) are non-retryable: the model should fix its query. Uses `QUERY_DATABASE_URL` or `DATABASE_URL`. |
| `web_search` | Tavily if `TAVILY_API_KEY` is set, otherwise Wikipedia search (no key needed). |

`builtinTools(deps)` returns all four.

### `src/mcp.ts`: `McpManager`

- Keeps **one connection per MCP server per process**, reused across runs (a broken connection is
  dropped and reopened next time).
- `open()`: decrypts the credentials; for `stdio`, splits the command line and spawns it with the
  secrets as environment variables; for `http`, connects with the secrets as headers.
- `listTools()`: pages through the server's tools; builds `llmName` (`server__tool`, because model tool
  names can't contain dots) and `policyName` (`server.tool`, used in approval policies).
- `callTool()`: calls a tool (60 s default timeout) and flattens the content parts into text.

### `src/secrets.ts`

AES-256-GCM encryption for MCP credentials. The key is SHA-256 of `ENCRYPTION_KEY` (16+ chars required).
Stored format: `v1:<iv>:<tag>:<ciphertext>`. GCM also detects tampering.

### `src/index.ts`

Re-exports providers, tools, secrets, mcp, agents and the agent workflow.

---

## 7. packages/worker: `startWorker()` (`@paribeshn/agentos-worker`)

The worker as a library, published to npm. `src/index.ts` is the whole package:

1. Validates before touching the database: no tool passed twice; every code tool an agent uses is in
   `tools` (else it throws); an agent on a queue this worker doesn't listen to gets a warning; an agent
   with custom tools on `default` gets a warning (`warnDefaultQueue`), because stock workers also claim
   `default` and lack those tools; workflow names are unique (`agent` is reserved).
2. Creates the pg pool and `Store`, adds the built-in tools (a custom tool with a built-in's name
   throws), checks the schema (`SELECT queue FROM runs`, with a "run the migrations" message), and syncs
   the agents with `upsertAgent`. If anything fails, the pool is closed.
3. Providers come from `opts.providers` or `providersFromEnv()`. Workflows = the `agent` workflow + the
   user's.
4. Creates the engine `Worker` with `queues`, a `BullDoorbell` and `listenDoorbell` for those queues
   (unless `redisUrl: false`; then the poll is 1 s instead of 3 s), and starts it.
5. Returns `{ id, queues, agents, activeCount, stop() }`. `stop()` is idempotent; SIGINT/SIGTERM call it
   unless `handleSignals: false`.

It also re-exports `defineWorkflow`, `FatalError`, `RetryableError`, `StepContext` and the types, so
users can write plain durable workflows.

**Build:** `tsup` bundles `@agentos/db/pool`, `@agentos/engine` and `@agentos/runtime` into one
`dist/index.js` (they are private packages, so they can't be npm dependencies). `tsconfig.build.json`
maps them to their **source** files so the bundled `index.d.ts` is self-contained. External: `pg`,
`bullmq`, the Anthropic and MCP SDKs, OpenTelemetry API, and the SDK (a peer dependency). Publish it
with `pnpm publish`, which rewrites `workspace:^` to a real version.

## 8. apps/worker: the stock worker (the Docker image)

### `src/main.ts`: startup wiring

1. Imports `telemetry.ts` first (so tracing is active before anything else).
2. Calls `startWorker()` with: queues from `AGENTOS_QUEUES` (default `default`), the example agents
   from `agents/research.ts` (unless `AGENTOS_SEED_AGENTS=0`), their `codeTools`, the `toy`,
   `approval-demo` and `bench` workflows, and settings from `LEASE_MS`, `HEARTBEAT_MS`, `POLL_MS`,
   `WORKER_CONCURRENCY`, `DB_POOL_SIZE`, `AGENTOS_NOTIFY_MODE`, `DISABLE_REDIS`. `warnDefaultQueue`
   is off because every stock worker has this repo's code tools.
3. On SIGINT/SIGTERM: `worker.stop()`, then flush telemetry.

### `src/agents/research.ts`

The example agents and code tools: `word_count` (a code tool), `research-assistant` (web search, HTTP,
email with approval), `github-triager` (needs an MCP server named `github`). Exports `codeAgents` and
`codeTools`.

### `src/workflows/`

| File | Workflow | Purpose |
| --- | --- | --- |
| `toy.ts` | `toy` | 5 steps × 2 s. Kill the worker mid-run to watch replay. |
| `approval-demo.ts` | `approval-demo` | Draft an email (value step) → `waitForApproval` → `ctx.once("send_email")`. Shows approvals without an LLM. |
| `bench.ts` | `bench` | Load-test workflow: alternates 50 ms work steps and `ctx.once` effects. |

### Other files

| File | What it does |
| --- | --- |
| `start-run.ts` | CLI: `pnpm --filter @agentos/worker start:run toy '{}'`: creates a run directly in Postgres and rings the doorbell. |
| `start-agent.ts` | CLI: `start:agent research-assistant "prompt"`: finds the latest agent version and starts an agent run on its queue. |
| `telemetry.ts` | Starts the OpenTelemetry SDK if `OTEL_EXPORTER_OTLP_ENDPOINT` is set; sets up Sentry if `SENTRY_DSN` is set; `reportRunFailure()` sends permanently failed runs to Sentry with run/workflow/agent tags. |
| `logger.ts` | pino JSON logger; pretty-printed when not in production. |

---

## 9. apps/api: the HTTP API

### `src/main.ts`

Initialises Sentry (if configured), creates dependencies and the Nest app, listens on `API_PORT`
(4000), and closes everything cleanly on SIGINT/SIGTERM.

### `src/app.ts`

Builds the Nest module: registers the 5 controllers, provides the shared `Deps` object, and installs
`AuthGuard` **globally** (every route requires an API key unless marked `@Public()`). Enables CORS and
makes BigInt values serialize as strings.

### `src/deps.ts`

`createDeps()` builds everything controllers share: pg pool, Prisma, `Store`, doorbell, `EventsHub`,
`McpManager`. It also upserts the default project with **the SHA-256 hash of `AGENTOS_API_KEY`**, which
is how `dev-key` becomes a valid key. Keys are never stored in plain text.

### `src/auth.guard.ts`

Reads the key from `Authorization: Bearer`, `x-api-key`, or `?api_key=` (needed because browser
`EventSource` can't set headers), hashes it, finds the project. Sets `req.projectId` and `req.actor`
(the `x-agentos-user` header or `apikey:<project>`; used as "decided by" on approvals).

### `src/validate.ts`

`parse(schema, value)`: validates with Zod; failure → HTTP 400 with the issues.

### `src/events-hub.ts`

One dedicated Postgres connection that runs `LISTEN run_events` and fans notifications out to
subscribers (per run, or all). Reconnects after 1 s if the connection drops. Notifications only carry
`{runId, seq, type}`; subscribers read the actual rows from `run_events`.

### `src/modules/runs.controller.ts`

| Route | Implementation notes |
| --- | --- |
| `POST /runs` | Starts a code workflow (`toy`, `approval-demo`, `bench`). `Idempotency-Key` is scoped by project. Rings the doorbell. |
| `GET /runs` | Filters by status and agent (id or name). **Cursor pagination** on `(created_at, id)`, encoded as base64url; fetches `limit + 1` rows to know if there's a next page. Includes each run's total cost. |
| `GET /runs/:id` | Run + steps (each with its `llm_calls`) + approvals + agent + totals (tokens, cost, call count). |
| `GET /runs/:id/events` | **SSE.** Sends history after `Last-Event-ID` (or `?after=`), then live events. On each notification it reads `seq > last` from Postgres; also re-reads every 5 s (covers lost notifications) and pings every 15 s. Ends the stream after a terminal event. Writes are chained in a promise so events never go out of order. |
| `GET /events` | Project-wide SSE feed (used by the dashboard to refresh lists). Caches run → project lookups. |
| `POST /runs/:id/cancel` | `store.requestCancel()`. |
| `POST /runs/:id/retry` | `store.retryRun()`, then rings the doorbell. |

Every `:id` route checks the run belongs to the caller's project (404 otherwise).

### `src/modules/agents.controller.ts`

`agentSpecSchema` (Zod) validates agent definitions. `POST /agents` → `upsertAgent`. `GET /agents` →
latest version of each (`DISTINCT ON (name)`). `GET /agents/:id` → agent + all its versions.
`POST /agents/:id/runs` → creates an `agent` run **on the latest version** of that agent's name, with
optional idempotency key.

### `src/modules/approvals.controller.ts`

`GET /approvals?status=pending|all|…` joins approvals with runs and agents (max 200). `POST
/approvals/:id/decide` → `store.decideApproval()`; already decided → 409; then rings the doorbell so a
worker resumes the run immediately.

### `src/modules/mcp.controller.ts`

`POST /mcp-servers` validates (name, transport, command/URL, auth) and **encrypts** auth before
storing; re-registering the same name updates it. Responses never include the secret (only
`has_auth`). `GET /:id/tools` connects and lists tools, updating `status`/`last_health_at`.
`POST /:id/test` calls one tool and reports latency.

### `src/modules/metrics.controller.ts`

`GET /metrics` (Prometheus) computes gauges from Postgres **at scrape time**, so the numbers are right no
matter which worker did the work: runs by status, queue depth, step failures and retries in the last
hour, run and step duration percentiles, LLM spend in the last hour. Plus Node process metrics.
`GET /health` runs `SELECT 1`. Both are `@Public()`.

---

## 10. apps/web: the dashboard

Next.js (App Router), client-rendered, Tailwind + shadcn/ui components.

### Plumbing

| File | What it does |
| --- | --- |
| `src/proxy.ts` | Next.js middleware ("proxy"). If `DASHBOARD_PASSWORD` is set, requires HTTP Basic auth (user `DASHBOARD_USER`, default `admin`) on every page. |
| `src/app/api/agentos/[...path]/route.ts` | **Backend-for-frontend proxy.** The browser calls `/api/agentos/...`; this route adds `Authorization: Bearer <AGENTOS_API_KEY>` and `x-agentos-user: dashboard` **on the server**, forwards to the API, and streams the response back (so SSE works). The API key never reaches the browser. |
| `src/lib/api.ts` | `api()` (fetch + JSON + errors), `useApi()` (load + reload hook), `useEventStream()` (an `EventSource` hook, which also reports "connected"), `useDebounced()` (collapses bursts of events into one reload), `useTicker()` (re-renders running durations), and TypeScript types for API responses. |
| `src/lib/format.ts`, `src/lib/utils.ts` | Time/duration/cost formatting; `cn()` for class names. |
| `next.config.ts` | Turbopack config for Tailwind. |

### Layout and components

| File | What it does |
| --- | --- |
| `src/app/layout.tsx` | Root layout: fonts, global CSS, wraps every page in `Shell`. |
| `src/components/shell.tsx` | Sidebar (Runs, Approvals, Agents, MCP servers), a **live count badge of pending approvals**, and a "Live / Connecting…" indicator from the `/events` stream. Also `PageHeader`. |
| `src/components/status-badge.tsx` | Coloured badge per status. |
| `src/components/json-block.tsx` | Pretty-printed JSON. |
| `src/components/ui/` | shadcn/ui primitives (button, input, table, …). |

### Pages

| File | What it shows |
| --- | --- |
| `src/app/page.tsx` | Redirects `/` to `/runs`. |
| `src/app/runs/page.tsx` | **Start run** form (pick an agent, type a prompt, Ctrl/Cmd+Enter; sends a random idempotency key, then opens the new run). Status filter, runs table with cost, cursor paging. Refreshes on every `/events` message. |
| `src/app/runs/[id]/page.tsx` | Run header with **Cancel** / **Retry** buttons, totals (tokens, cost, LLM calls), output, the **waterfall timeline** (one bar per step, coloured by type, live-updating), a side panel with a step's input/output/error/LLM calls, and the raw event log. Subscribes to `/runs/:id/events`. |
| `src/app/approvals/page.tsx` | Approval cards: approve, edit arguments then approve, reject with reason; pending/all toggle. |
| `src/app/agents/page.tsx` | Read-only agent cards: model, prompt, tools, approval list. |
| `src/app/mcp/page.tsx` | Register MCP servers, list their tools, test a tool. |

---

## 11. Tests

All tests run against **real Postgres and Redis** started by Testcontainers (Docker required).

| File | What it proves |
| --- | --- |
| `packages/engine/test/helpers.ts` | `startDb()` starts Postgres and applies the real migrations; `waitFor()` polls until a condition holds. |
| `packages/engine/test/engine.test.ts` | Replay without re-running, retries with recorded attempts, fail-fast on fatal errors, step timeouts, durable sleep, `NonDeterminismError`, cancel (running and queued), a worker that lost its lease can't write, concurrent claimers never get the same run, `exactlyOnce`, start-run idempotency, workers claiming only their queues. |
| `packages/engine/test/retry.test.ts` | Retryable vs fatal classification, backoff growth and cap, `withTimeout`. |
| `packages/engine/test/approval.test.ts` | A waiting run holds no lease and survives restarting every worker, then sends exactly once; edited arguments; rejection with reason; expiry; cancelling a waiting run expires its approval. |
| `packages/engine/test/doorbell.test.ts` | The Redis doorbell rings immediately and after a delay, and only the listeners of the run's queue hear it. |
| `packages/engine/test/chaos.test.ts` + `fixtures/chaos-worker.ts` | Spawns 4 real worker **processes**, `SIGKILL`s one every 400 ms; 100 runs must all complete, and the `side_effects` table must contain each effect exactly once. |
| `packages/runtime/test/agent.test.ts` | The agent loop with a **scripted fake model**: tool calls with approval, replay after a crash without calling the model or tools again, rejection fed back to the model, a failed tool reported to the model, `maxSteps`, agent versioning. |
| `packages/runtime/test/providers.test.ts` | Claude pricing, and translating tool calls/results to the OpenAI format. |
| `packages/runtime/test/mcp.test.ts` + `fixtures/echo-mcp-server.ts` | A tiny real MCP server over stdio: tool naming, calling tools with decrypted credentials, filtering tools, encryption round-trip, command splitting. |
| `packages/worker/test/start-worker.test.ts` | `startWorker` end to end: an agent with a custom tool on its own queue completes (a fake model calls the tool) while a stock worker on `default` leaves it alone; custom workflows; fail-fast on a missing tool, a tool shadowing a built-in, and a database without the schema. |
| `apps/api/test/api.test.ts` | The API end to end: auth (including public `/health` and `/metrics`), agent versioning, runs inheriting the agent's queue, starting runs with `Idempotency-Key`, cursor pagination, cancel and 404s, a workflow streamed over SSE, a second approval decision conflicting, MCP credentials never returned. |

---

## 12. loadtest/

| File | What it does |
| --- | --- |
| `chaos.sh` | Starts `WORKERS` (4) worker processes; every `KILL_EVERY` (3) seconds `kill -9`s a random one and starts a replacement; stops after `DURATION` or when `/tmp/agentos-chaos/stop` exists. |
| `start-runs.js` | k6 script: 20 virtual users start `RUNS` (1,000) `bench` runs via `POST /runs`, each with an idempotency key. |
| `report.ts` | Reads results straight from Postgres: run counts, step latency, **step overhead** (gap between consecutive steps = pure engine cost), queue wait, and missing/duplicate effects. |
| `README.md` | Method, results, and the NOTIFY bottleneck investigation. |

---

## 13. Following one request through the files

**"Start a research run from the dashboard, the worker crashes, then it finishes."**

1. `apps/web/src/app/runs/page.tsx` → `StartRun` calls `api("/agents/<id>/runs", {json: {prompt}})`.
2. `apps/web/src/lib/api.ts` → fetch to `/api/agentos/agents/<id>/runs`.
3. `apps/web/src/app/api/agentos/[...path]/route.ts` → adds the API key, forwards to `http://api:4000`.
4. `apps/api/src/auth.guard.ts` → hashes the key, finds the project.
5. `apps/api/src/modules/agents.controller.ts` → `startRun()` → `store.createRun()` (`engine/store.ts`)
   inserts the run + `run_created` event → `doorbell.ring()` (`engine/doorbell.ts`).
6. `packages/worker/src/index.ts` (`startWorker`, called by `apps/worker/src/main.ts`) → `listenDoorbell`
   on the agent's queue → `worker.wake()`.
7. `engine/worker.ts` → `loop()` → `store.claimRun()` → `execute()` starts heartbeats, loads history,
   builds `StepContext`, calls the `agent` workflow.
8. `runtime/agent-workflow.ts` → `load-agent`, `resolve-tools`, `llm:1` steps; each goes through
   `engine/context.ts` → `step()` → `store.startStep()` / `completeStep()` (fenced).
9. Inside `llm:1`: `runtime/providers/anthropic.ts` calls Claude; `llm_calls` row inserted.
10. Each `appendEvent()` queues a notification → `flushNotifications()` → `pg_notify`.
11. `apps/api/src/events-hub.ts` hears it → `runs.controller.ts` SSE handler reads new `run_events`
    rows → browser `EventSource` in `runs/[id]/page.tsx` → timeline updates.
12. **Crash** during `tool:web_search`: heartbeats stop; after the lease expires, another worker's
    `claimRun()` matches `status = 'running' AND lease_expires_at < now()`.
13. The new worker's `execute()` loads history; `context.ts` returns `load-agent`, `resolve-tools`,
    `llm:1` from history instantly; `tool:web_search` runs again (attempt 2).
14. Eventually `finishRun(completed)` → `run_completed` event → SSE closes → page shows the answer.

---

## 14. Things worth knowing that aren't obvious

- **Steps are matched by position (`seq`), not by name.** The name is only checked, to detect
  non-determinism. Inserting a new `ctx.step()` call early in an existing workflow breaks replay of
  in-flight runs of that workflow (agents avoid this with versioning; code workflows don't).
- **Every worker-side write is fenced**, but API-side writes (`decideApproval`, `requestCancel`,
  `retryRun`) use `locked()`, which takes the same row lock without requiring a lease.
- **A failing tool doesn't fail the run**; the model is told and can adapt. A failing LLM call (after 5
  attempts) or an expired approval *does* fail the run.
- **`load-agent` and `resolve-tools` are steps**, so a replay uses the exact agent and tool list the
  run started with, even if the agent or MCP server has changed since.
- **Approval timeouts are wake-ups**: `next_wake_at = expires_at` makes the claim query pick the run up
  again when it expires, and a delayed doorbell is scheduled too.
- **`?api_key=` in the query string is accepted** for `EventSource`. The dashboard doesn't need it (its
  proxy sends headers), and keys in URLs can end up in logs, so avoid it in production.
- **`/metrics` and `/health` need no API key.** `/metrics` reveals run counts and LLM spend, so restrict
  it at the network level if the API is ever public.
- **`stdio` MCP servers execute a command on the worker machine.** Anyone with an API key can register
  one, which is fine self-hosted but would need sandboxing on a shared platform.
- **The SDK client isn't used inside the repo** (only by `examples/support-bot`); the dashboard calls the API with its own helpers.
- **A run's queue is fixed when it starts** (copied from the agent). Changing an agent's queue makes a
  new version; runs already started stay on the old queue.
- **A queue with no worker just waits.** A run on a queue nobody listens to stays `queued` forever,
  without an error. Check the queue name if a run never starts.
- **Deleting an agent from code doesn't remove it** from the database (sync only adds/updates).
