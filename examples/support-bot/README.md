# Example: a support bot with your own tools

A customer-support agent that looks up orders, opens tickets, and **refunds orders after a human
approves**. Its tools are your code, so it runs in your own worker (`@paribeshn/agentos-worker`),
while AgentOS (Docker) provides the API, the dashboard and the database.

```
src/tools.ts    lookup_order, create_ticket, refund_order (your code; a JSON file stands in for real systems)
src/agent.ts    the agent: queue "support", refund_order needs approval
src/worker.ts   startWorker({ queues: ["support"], agents, tools })
src/ask.ts      starts a run with the SDK and streams it, like a chat widget would
```

## Run it

1. Start AgentOS with Postgres and Redis published on localhost:

   ```bash
   mkdir agentos && cd agentos
   curl -fsSLO https://raw.githubusercontent.com/Paribesh01/AgentOS/main/deploy/docker-compose.yml
   curl -fsSLO https://raw.githubusercontent.com/Paribesh01/AgentOS/main/deploy/docker-compose.expose.yml
   curl -fsSL https://raw.githubusercontent.com/Paribesh01/AgentOS/main/deploy/.env.example -o .env
   # edit .env: POSTGRES_PASSWORD, AGENTOS_API_KEY, ENCRYPTION_KEY
   docker compose -f docker-compose.yml -f docker-compose.expose.yml up -d
   ```

2. In this folder:

   ```bash
   npm install
   cp .env.example .env   # fill in AGENTOS_API_KEY, the Postgres password, ANTHROPIC_API_KEY
   npm run worker         # terminal 1
   npm run ask -- "Order A-1002 arrived damaged. Can I get a refund?"   # terminal 2
   ```

3. The run stops at `refund_order`. Open http://localhost:3100/approvals, check the amount (you can
   edit it), and approve. The run continues and the refund lands in `data/db.json`.

## Things to try

- **Crash it.** Start two workers (`npm run worker` in two terminals). Kill the one running the
  run (Ctrl+C twice, or `kill -9`). After about 30 s the other one continues from the last finished
  step. Steps that already finished, such as earlier LLM calls, are not repeated.
- **Approve tomorrow.** Stop every worker while the run waits for approval. Approve in the
  dashboard, start a worker again, and the run continues.
- **Look for double refunds.** Each tool call gets a stable `ctx.idempotencyKey`. `refund_order`
  records it, so a retried or replayed call returns the first refund instead of paying again.
  `data/db.json` shows one refund per approval.
- **Change the agent.** Edit the system prompt and restart the worker. AgentOS stores a new
  version, and runs already in flight finish on the version they started with.
