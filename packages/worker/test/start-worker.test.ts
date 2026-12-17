import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { Pool } from "@agentos/db";
import type { Store } from "@agentos/engine";
import type { CompletionRequest, CompletionResult, LLMProvider } from "@agentos/runtime";
import { defineAgent, defineTool, z } from "@paribeshn/agentos";
import { PROJECT_ID, quietLogger, startDb, waitFor } from "../../engine/test/helpers.js";
import { defineWorkflow, startWorker, type AgentOSWorker } from "../src/index.js";

let container: StartedPostgreSqlContainer;
let pool: Pool;
let store: Store;
let url: string;
const workers: AgentOSWorker[] = [];

beforeAll(async () => {
  ({ container, pool, store, url } = await startDb());
});
afterAll(async () => {
  await Promise.all(workers.map((w) => w.stop()));
  await pool?.end();
  await container?.stop();
});

/** First call asks for the create_ticket tool, second call answers. */
class FakeProvider implements LLMProvider {
  readonly name = "anthropic";
  calls = 0;
  async complete(req: CompletionRequest): Promise<CompletionResult> {
    this.calls++;
    const base = { provider: "fake", model: req.model, usage: { inputTokens: 10, outputTokens: 5 }, costUsd: 0, latencyMs: 1 };
    if (this.calls === 1) {
      return { ...base, content: [{ type: "tool_use", id: "t1", name: "create_ticket", input: { title: "Login broken" } }], stopReason: "tool_use" };
    }
    return { ...base, content: [{ type: "text", text: "Ticket created." }], stopReason: "end_turn" };
  }
}

const start = (opts: Parameters<typeof startWorker>[0]) =>
  startWorker({ databaseUrl: url, redisUrl: false, pollMs: 50, handleSignals: false, logger: quietLogger, ...opts }).then((w) => {
    workers.push(w);
    return w;
  });

describe("startWorker", () => {
  it("runs an agent with your own tool on its own queue", async () => {
    const created: string[] = [];
    const createTicket = defineTool({
      name: "create_ticket",
      description: "Create a support ticket",
      input: z.object({ title: z.string() }),
      run: async ({ title }, ctx) => {
        created.push(`${title}|${ctx.idempotencyKey}`);
        return { id: "T-1" };
      },
    });
    const supportBot = defineAgent({ name: "support-bot", queue: "support", model: "fake-model", tools: [createTicket] });

    // A stock worker on "default" must leave the support run alone.
    const stock = await start({ builtinTools: false });
    const provider = new FakeProvider();
    const worker = await start({ queues: ["support"], agents: [supportBot], tools: [createTicket], providers: { anthropic: provider } });

    expect(worker.queues).toEqual(["support"]);
    const synced = worker.agents["support-bot"]!;
    expect(synced.created).toBe(true);
    const { rows } = await pool.query(`SELECT queue FROM agents WHERE id = $1`, [synced.id]);
    expect(rows[0].queue).toBe("support");

    const run = await store.createRun({
      projectId: PROJECT_ID,
      workflow: "agent",
      agentId: synced.id,
      agentVersion: synced.version,
      queue: "support",
      input: { prompt: "My login is broken" },
    });
    const done = await waitFor(async () => {
      const r = await store.getRun(run.id);
      return r && ["completed", "failed"].includes(r.status) ? r : null;
    });
    expect(done.status).toBe("completed");
    expect(done.output.text).toBe("Ticket created.");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatch(/^Login broken\|/);
    expect(stock.activeCount).toBe(0);
  });

  it("runs your own workflows", async () => {
    const wf = defineWorkflow("greet", async (ctx, input: { name: string }) => ctx.step("greet", () => `hi ${input.name}`));
    await start({ queues: ["jobs"], workflows: [wf], builtinTools: false });
    const run = await store.createRun({ projectId: PROJECT_ID, workflow: "greet", queue: "jobs", input: { name: "Ada" } });
    const done = await waitFor(async () => {
      const r = await store.getRun(run.id);
      return r?.status === "completed" ? r : null;
    });
    expect(done.output).toBe("hi Ada");
  });

  it("fails fast when an agent's tool is not passed", async () => {
    const t = defineTool({ name: "missing_tool", description: "x", input: z.object({}), run: async () => ({}) });
    const agent = defineAgent({ name: "broken-agent", queue: "x", model: "m", tools: [t] });
    await expect(start({ agents: [agent] })).rejects.toThrow(/missing_tool/);
  });

  it("rejects a tool that shadows a built-in", async () => {
    const t = defineTool({ name: "http_request", description: "x", input: z.object({}), run: async () => ({}) });
    await expect(start({ tools: [t] })).rejects.toThrow(/built-in/);
  });

  it("explains a database without the AgentOS schema", async () => {
    await pool.query(`CREATE DATABASE empty_db`);
    const emptyUrl = url.replace(/\/[^/?]+(\?|$)/, "/empty_db$1");
    await expect(startWorker({ databaseUrl: emptyUrl, redisUrl: false, handleSignals: false, logger: quietLogger })).rejects.toThrow(
      /migrations/,
    );
  });
});
