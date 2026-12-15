# @paribeshn/agentos

TypeScript SDK for [AgentOS](https://github.com/Paribesh01/AgentOS), a durable runtime for AI agents.

```ts
import { defineAgent, defineTool, mcp, builtin, z, AgentOS } from "@paribeshn/agentos";

const lookupOrder = defineTool({
  name: "lookup_order",
  description: "Look up an order by id",
  input: z.object({ orderId: z.string() }),
  run: async ({ orderId }, { idempotencyKey }) => ({ orderId, status: "shipped" }),
});

export const researchAgent = defineAgent({
  name: "research-assistant",
  model: "claude-sonnet-5-5",
  tools: [builtin("web_search"), builtin("send_email"), mcp("github"), lookupOrder],
  approval: { require: ["send_email", "github.create_issue"] },
  maxSteps: 20,
});

const client = new AgentOS({ baseUrl: "http://localhost:4000", apiKey: process.env.AGENTOS_API_KEY });
const run = await client.runs.start(agentId, { prompt: "Summarize today's MCP news" });
for await (const ev of client.runs.stream(run.id)) console.log(ev.type, ev.payload);
```
