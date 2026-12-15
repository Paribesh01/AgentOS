import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { Pool } from "@agentos/db";
import { FatalError, Store, Worker } from "@agentos/engine";
import { defineTool, toAgentSpec, defineAgent, z, type ToolDefinition } from "@paribeshn/agentos";
import { PROJECT_ID, quietLogger, startDb, waitFor } from "../../engine/test/helpers.js";
import {
  McpManager,
  createAgentWorkflow,
  upsertAgent,
  type CompletionRequest,
  type CompletionResult,
  type LLMProvider,
} from "../src/index.js";

let container: StartedPostgreSqlContainer;
let pool: Pool;
let store: Store;

beforeAll(async () => {
  ({ container, pool, store } = await startDb());
});
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

/** Scripted LLM: each call returns the next response from the script. */
class ScriptedProvider implements LLMProvider {
  readonly name = "anthropic";
  calls: CompletionRequest[] = [];
  constructor(private readonly script: (req: CompletionRequest, n: number) => Partial<CompletionResult>) {}
  async complete(req: CompletionRequest): Promise<CompletionResult> {
    this.calls.push(JSON.parse(JSON.stringify({ ...req, signal: undefined })));
    const r = this.script(req, this.calls.length);
    return {
      provider: "fake",
      model: req.model,
      content: [],
      stopReason: "end_turn",
      usage: { inputTokens: 100, outputTokens: 20 },
      costUsd: 0.001,
      latencyMs: 5,
      ...r,
    };
  }
}

const toolUse = (id: string, name: string, input: unknown): Partial<CompletionResult> => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});
const final = (text: string): Partial<CompletionResult> => ({ content: [{ type: "text", text }], stopReason: "end_turn" });

function setup(provider: LLMProvider, extraTools: ToolDefinition[] = []) {
  const runs = { add: 0, email: 0, flaky: 0 };
  const add = defineTool({
    name: "add",
    description: "add numbers",
    input: z.object({ a: z.number(), b: z.number() }),
    run: async ({ a, b }) => {
      runs.add++;
      return { sum: a + b };
    },
  });
  const email = defineTool({
    name: "send_email",
    description: "send",
    input: z.object({ to: z.string() }),
    sensitive: true,
    run: async ({ to }) => {
      runs.email++;
      return { sent: to };
    },
  });
  const broken = defineTool({
    name: "broken",
    description: "always fails",
    input: z.object({}),
    run: async () => {
      runs.flaky++;
      throw new FatalError("upstream said no");
    },
  });
  const tools = new Map<string, ToolDefinition>([add, email, broken, ...extraTools].map((t) => [t.name, t]));
  const wf = createAgentWorkflow({ pool, providers: new Map([["anthropic", provider]]), tools, mcp: new McpManager(pool) });
  const worker = new Worker({ store, workflows: [wf], workerId: `w-${Math.random()}`, leaseMs: 2000, heartbeatMs: 500, pollMs: 50, logger: quietLogger });
  return { runs, worker, tools: [add, email, broken] };
}

async function startAgentRun(name: string, tools: ToolDefinition[], prompt: string, approval: string[] = []) {
  const spec = toAgentSpec(defineAgent({ name, model: "claude-opus-5-5", tools, approval: { require: approval }, maxSteps: 6 }));
  const { agent } = await upsertAgent(pool, PROJECT_ID, spec);
  return store.createRun({ projectId: PROJECT_ID, workflow: "agent", agentId: agent.id, agentVersion: agent.version, input: { prompt } });
}

const waitStatus = (id: string, want: string) =>
  waitFor(async () => {
    const r = await store.getRun(id);
    return r?.status === want ? r : null;
  }, 20_000);

describe("agent loop", () => {
  it("calls tools, waits for approval on sensitive ones, and finishes", async () => {
    const provider = new ScriptedProvider((_req, n) =>
      n === 1 ? toolUse("t1", "add", { a: 2, b: 3 }) : n === 2 ? toolUse("t2", "send_email", { to: "x@y.z" }) : final("sum is 5, email sent"),
    );
    const { runs, worker, tools } = setup(provider);
    const run = await startAgentRun("loop-agent", tools, "add 2 and 3 then email");
    worker.start();
    await waitStatus(run.id, "waiting_approval");
    expect(runs.email).toBe(0);
    const { rows } = await pool.query(`SELECT id, tool_name, args FROM approvals WHERE run_id = $1`, [run.id]);
    expect(rows[0]).toMatchObject({ tool_name: "send_email", args: { to: "x@y.z" } });
    await store.decideApproval(rows[0].id, { decision: "approve", by: "test" });
    const done = await waitStatus(run.id, "completed");
    await worker.stop();

    expect(done.output).toMatchObject({ text: "sum is 5, email sent", stopReason: "end_turn", turns: 3 });
    expect(done.output.usage).toEqual({ inputTokens: 300, outputTokens: 60, costUsd: 0.003 });
    expect(runs).toMatchObject({ add: 1, email: 1 });
    expect(provider.calls.length).toBe(3);
    // the model saw the tool result
    expect(JSON.stringify(provider.calls[1]!.messages)).toContain('{\\"sum\\":5}');
    const llm = await pool.query(`SELECT count(*)::int n FROM llm_calls l JOIN steps s ON s.id = l.step_id WHERE s.run_id = $1`, [run.id]);
    expect(llm.rows[0].n).toBe(3);
  });

  it("replays after a crash without calling the model or tools again", async () => {
    const provider = new ScriptedProvider((_req, n) => (n === 1 ? toolUse("t1", "add", { a: 1, b: 1 }) : final("two")));
    const { runs, worker, tools } = setup(provider);
    const run = await startAgentRun("replay-agent", tools, "1+1");
    worker.start();
    await waitStatus(run.id, "completed");
    await worker.stop();
    expect(provider.calls.length).toBe(2);

    // Simulate a crash right after the tool step: forget the final LLM step and
    // leave the run "running" with an expired lease, as a dead worker would.
    const steps = await pool.query(`SELECT seq, name FROM steps WHERE run_id = $1 ORDER BY seq`, [run.id]);
    const lastLlm = steps.rows.filter((s) => s.name.startsWith("llm:")).pop();
    await pool.query(`DELETE FROM steps WHERE run_id = $1 AND seq >= $2`, [run.id, lastLlm.seq]);
    await pool.query(
      `UPDATE runs SET status = 'running', lease_owner = 'dead', lease_expires_at = now() - interval '1s', output = NULL WHERE id = $1`,
      [run.id],
    );

    const { worker: w2, runs: runs2 } = setup(provider);
    w2.start();
    const done = await waitStatus(run.id, "completed");
    await w2.stop();
    expect(done.output.text).toBe("two");
    expect(provider.calls.length).toBe(3); // only the lost final call is repeated
    expect(runs.add).toBe(1);
    expect(runs2.add).toBe(0); // the replaying worker did not run the tool again
  });

  it("feeds a rejection back to the model as the tool result", async () => {
    const provider = new ScriptedProvider((_req, n) => (n === 1 ? toolUse("t1", "send_email", { to: "boss@corp" }) : final("ok, not sending")));
    const { runs, worker, tools } = setup(provider);
    const run = await startAgentRun("reject-agent", tools, "email my boss");
    worker.start();
    await waitStatus(run.id, "waiting_approval");
    const { rows } = await pool.query(`SELECT id FROM approvals WHERE run_id = $1`, [run.id]);
    await store.decideApproval(rows[0].id, { decision: "reject", reason: "too late at night", by: "test" });
    await waitStatus(run.id, "completed");
    await worker.stop();
    expect(runs.email).toBe(0);
    const lastMsgs = JSON.stringify(provider.calls[1]!.messages);
    expect(lastMsgs).toContain("The user rejected this action because: too late at night");
    expect(lastMsgs).toContain('"is_error":true');
  });

  it("reports a failed tool to the model instead of failing the run", async () => {
    const provider = new ScriptedProvider((_req, n) => (n === 1 ? toolUse("t1", "broken", {}) : final("the tool is down")));
    const { worker, tools } = setup(provider);
    const run = await startAgentRun("broken-agent", tools, "try it");
    worker.start();
    const done = await waitStatus(run.id, "completed");
    await worker.stop();
    expect(done.output.text).toBe("the tool is down");
    expect(JSON.stringify(provider.calls[1]!.messages)).toContain("Tool failed after 1 attempt(s): upstream said no");
  });

  it("stops at maxSteps", async () => {
    const provider = new ScriptedProvider((_req, n) => toolUse(`t${n}`, "add", { a: n, b: 0 }));
    const { worker, tools } = setup(provider);
    const run = await startAgentRun("loop-forever", tools, "go");
    worker.start();
    const done = await waitStatus(run.id, "completed");
    await worker.stop();
    expect(done.output).toMatchObject({ stopReason: "max_steps", turns: 6 });
  });

  it("versions agents: unchanged definitions reuse the version, changes create a new one", async () => {
    const base = toAgentSpec(defineAgent({ name: "versioned", model: "claude-opus-5-5", tools: [] }));
    const a = await upsertAgent(pool, PROJECT_ID, base);
    const b = await upsertAgent(pool, PROJECT_ID, base);
    const c = await upsertAgent(pool, PROJECT_ID, { ...base, systemPrompt: "changed" });
    expect([a.agent.version, b.created, c.agent.version]).toEqual([1, false, 2]);
  });
});
