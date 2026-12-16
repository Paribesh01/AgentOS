# @paribeshn/agentos

TypeScript SDK for [AgentOS](https://github.com/Paribesh01/AgentOS), a self-hosted runtime for AI agents
that survive crashes, pause for human approval, and record every step.

You need a running AgentOS server (API, workers, Postgres, Redis). The quickest way is the Docker
images; see the [main README](https://github.com/Paribesh01/AgentOS#run-it-with-docker).

```bash
npm install @paribeshn/agentos
```

## Define an agent and run it

```ts
import { AgentOS, builtin, defineAgent, mcp } from "@paribeshn/agentos";

const client = new AgentOS({
  baseUrl: "http://localhost:4000",          // or AGENTOS_URL
  apiKey: process.env.AGENTOS_API_KEY,        // the server's AGENTOS_API_KEY
});

// Create or update the agent. A changed definition becomes a new version.
const agent = await client.agents.upsert(
  defineAgent({
    name: "research-assistant",
    model: "claude-sonnet-5-5",
    system: "Research the question and answer with sources.",
    tools: [builtin("web_search"), builtin("http_request"), builtin("send_email")],
    approval: { require: ["send_email"] },     // pauses for a human before sending
    maxSteps: 20,
  }),
);

// Start a run. The idempotency key makes a retried request start one run, not two.
const run = await client.runs.start(agent.id, { prompt: "What is durable execution?" }, { idempotencyKey: "req-123" });

// Stream its events until it finishes.
for await (const ev of client.runs.stream(run.id)) console.log(ev.seq, ev.type);

const done = await client.runs.get(run.id);
console.log(done.status, done.output);
```

## Model providers

Claude is the default. To use another provider, set `provider` and that provider's model id. The
AgentOS workers must have the provider's key:

| `provider` | Worker env var |
| --- | --- |
| `"anthropic"` (default) | `ANTHROPIC_API_KEY` |
| `"openai"` | `OPENAI_API_KEY` |
| `"groq"` | `GROQ_API_KEY` |
| `"gemini"` | `GEMINI_API_KEY` |
| `"openai-compatible"` (Ollama, vLLM, Together, ...) | `OPENAI_COMPAT_BASE_URL` + `OPENAI_COMPAT_API_KEY` |

```ts
defineAgent({ name: "fast-researcher", provider: "groq", model: "<a Groq model id>", tools: [builtin("web_search")] });
```

## Tools

- **Built-in** (run on the AgentOS workers): `web_search`, `http_request`, `send_email`, `postgres_query`.
- **MCP servers**: register one in the dashboard or with `POST /mcp-servers`, then use `mcp("github")` or
  `mcp("github", { tools: ["create_issue"] })`. Approval policies use `"github.create_issue"` or
  `"github.*"`.
- **Your own tools** with `defineTool()`: the tool's code runs on an AgentOS worker, so the worker must
  register it. Agents created through the API from another process can reference built-in and MCP
  tools only, for now.

## Approvals

```ts
const pending = await client.approvals.list("pending");
await client.approvals.decide(approvalId, { decision: "approve" });
await client.approvals.decide(approvalId, { decision: "approve", args: { to: "fixed@example.com" } });
await client.approvals.decide(approvalId, { decision: "reject", reason: "Wrong recipient" });
```

## Other calls

`client.runs.list({ status, agent, cursor })`, `client.runs.cancel(id)`, `client.runs.retry(id)`,
`client.agents.get(id)`.

## License

MIT
