import type { Pool } from "@agentos/db/pool";
import { FatalError, StepFailedError, annotate, defineWorkflow, type StepContext, type Workflow } from "@agentos/engine";
import type { ToolDefinition } from "@paribeshn/agentos";
import { getAgent, type AgentRow } from "./agents.js";
import type { McpManager } from "./mcp.js";
import {
  isText,
  isToolUse,
  providerSetupHint,
  type CompletionResult,
  type LLMProvider,
  type Message,
  type ToolResultBlock,
  type ToolUseBlock,
} from "./providers/index.js";
import { DEFAULT_CLAUDE_MODEL } from "./providers/anthropic.js";

export interface AgentRunInput {
  prompt: string;
}

export interface AgentRunOutput {
  text: string;
  stopReason: "end_turn" | "max_steps" | "max_tokens" | "refusal" | "other";
  turns: number;
  usage: { inputTokens: number; outputTokens: number; costUsd: number };
}

/** A tool as resolved for one run. Recorded in a step so replays see the same tool set. */
export interface ResolvedTool {
  llmName: string;
  policyName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  source: { kind: "builtin" | "code"; name: string } | { kind: "mcp"; server: string; tool: string };
  sensitive: boolean;
  retry?: { maxAttempts?: number; baseMs?: number; maxMs?: number; timeoutMs?: number };
}

export interface AgentRuntimeDeps {
  pool: Pool;
  providers: Map<string, LLMProvider>;
  /** Built-in and code-defined tools available to agents, by name. */
  tools: Map<string, ToolDefinition>;
  mcp: McpManager;
}

const MAX_TOOL_RESULT = 50_000;
const toText = (v: unknown) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > MAX_TOOL_RESULT ? `${s.slice(0, MAX_TOOL_RESULT)}\n…[truncated]` : s;
};

export async function resolveTools(deps: AgentRuntimeDeps, agent: AgentRow): Promise<ResolvedTool[]> {
  const out: ResolvedTool[] = [];
  for (const ref of agent.tools) {
    if (ref.kind === "mcp") {
      for (const t of await deps.mcp.listTools(agent.project_id, ref.server, ref.tools)) {
        out.push({
          llmName: t.llmName,
          policyName: t.policyName,
          description: t.description,
          inputSchema: t.inputSchema,
          source: { kind: "mcp", server: t.server, tool: t.tool },
          sensitive: false,
        });
      }
    } else {
      const def = deps.tools.get(ref.name);
      if (!def) throw new FatalError(`agent ${agent.name} uses tool "${ref.name}" but no worker registered it`);
      out.push({
        llmName: def.name,
        policyName: def.name,
        description: def.description,
        inputSchema: def.inputSchema,
        source: { kind: ref.kind, name: def.name },
        sensitive: Boolean(def.sensitive),
        ...(def.retry ? { retry: def.retry } : {}),
      });
    }
  }
  return out;
}

/** Does this tool call need a human decision under the agent's policy? */
export function requiresApproval(tool: ResolvedTool, policy: AgentRow["approval_policy"]): boolean {
  if (tool.sensitive) return true;
  const req = policy?.require ?? [];
  return req.some((p) => {
    if (p === tool.policyName || p === tool.llmName) return true;
    if (p.endsWith(".*") && tool.source.kind === "mcp") return p.slice(0, -2) === tool.source.server;
    return false;
  });
}

/**
 * The agent loop, written as an ordinary workflow:
 *   LLM call (a step) -> for each requested tool: [approval wait] -> tool call (a step)
 *   -> feed results back -> repeat until a final answer or maxSteps.
 * Every LLM call and tool call is a durable step, so a crash resumes mid-loop
 * without re-calling the model or re-running a tool that already finished.
 */
export function createAgentWorkflow(deps: AgentRuntimeDeps): Workflow<AgentRunInput, AgentRunOutput> {
  return defineWorkflow<AgentRunInput, AgentRunOutput>("agent", async (ctx, input) => {
    if (!ctx.run.agent_id) throw new FatalError("agent run has no agent_id");
    const agent = await ctx.step(
      "load-agent",
      async () => {
        const a = await getAgent(deps.pool, ctx.run.agent_id!);
        if (!a) throw new FatalError(`agent ${ctx.run.agent_id} not found`);
        return a;
      },
      { type: "value" },
    );
    const tools = await ctx.step("resolve-tools", () => resolveTools(deps, agent), { type: "value" });
    const byName = new Map(tools.map((t) => [t.llmName, t]));
    const policy = agent.approval_policy ?? {};
    const providerName = policy.provider ?? "anthropic";
    const provider = deps.providers.get(providerName);
    if (!provider) {
      throw new FatalError(`LLM provider "${providerName}" is not configured on this worker: ${providerSetupHint(providerName)}`);
    }

    const messages: Message[] = [{ role: "user", content: input.prompt }];
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    let lastText = "";

    for (let turn = 1; turn <= agent.max_steps; turn++) {
      const res: CompletionResult = await ctx.step(
        `llm:${turn}`,
        async ({ signal, stepId }) => {
          const r = await provider.complete({
            model: agent.model || DEFAULT_CLAUDE_MODEL,
            system: agent.system_prompt,
            messages,
            tools: tools.map((t) => ({ name: t.llmName, description: t.description, inputSchema: t.inputSchema })),
            maxTokens: (policy as { maxTokens?: number }).maxTokens,
            effort: (policy as { effort?: "low" | "medium" | "high" | "xhigh" | "max" }).effort,
            signal,
          });
          // OpenTelemetry GenAI semantic conventions on the step span.
          annotate({
            "gen_ai.system": r.provider,
            "gen_ai.request.model": agent.model,
            "gen_ai.response.model": r.model,
            "gen_ai.usage.input_tokens": r.usage.inputTokens,
            "gen_ai.usage.output_tokens": r.usage.outputTokens,
            "gen_ai.response.finish_reasons": [r.stopReason],
            "agentos.llm.cost_usd": r.costUsd,
          });
          // One row per real API call: a retried step that was billed twice shows twice.
          await deps.pool.query(
            `INSERT INTO llm_calls (step_id, provider, model, input_tokens, output_tokens, cost_usd, latency_ms)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [stepId, r.provider, r.model, r.usage.inputTokens, r.usage.outputTokens, r.costUsd, r.latencyMs],
          );
          return r;
        },
        {
          type: "llm",
          input: { turn, model: agent.model, provider: providerName },
          retry: { maxAttempts: 5, baseMs: 1000, maxMs: 60_000, timeoutMs: 10 * 60_000 },
        },
      );

      usage.inputTokens += res.usage.inputTokens;
      usage.outputTokens += res.usage.outputTokens;
      usage.costUsd = Math.round((usage.costUsd + res.costUsd) * 1e6) / 1e6;
      messages.push({ role: "assistant", content: res.content });
      const text = res.content.filter(isText).map((b) => b.text).join("\n").trim();
      if (text) lastText = text;

      const uses = res.content.filter(isToolUse);
      if (res.stopReason !== "tool_use" || uses.length === 0) {
        const stopReason = res.stopReason === "tool_use" ? "other" : res.stopReason;
        const refusalNote =
          res.stopReason === "refusal"
            ? `[The model declined this request${res.refusal?.category ? ` (${res.refusal.category})` : ""}.]`
            : "";
        return { text: lastText || refusalNote, stopReason, turns: turn, usage };
      }

      // All results go back in a single user message, in the order the model asked.
      const results: ToolResultBlock[] = [];
      for (const use of uses) results.push(await runToolCall(ctx, deps, agent, byName, use));
      messages.push({ role: "user", content: results });
    }

    return { text: lastText, stopReason: "max_steps", turns: agent.max_steps, usage };
  });
}

async function runToolCall(
  ctx: StepContext,
  deps: AgentRuntimeDeps,
  agent: AgentRow,
  byName: Map<string, ResolvedTool>,
  use: ToolUseBlock,
): Promise<ToolResultBlock> {
  const tool = byName.get(use.name);
  if (!tool) return { type: "tool_result", tool_use_id: use.id, content: `Unknown tool "${use.name}".`, is_error: true };

  let args = use.input;
  if (requiresApproval(tool, agent.approval_policy)) {
    const decision = await ctx.waitForApproval(`approval:${use.name}`, {
      toolName: tool.policyName,
      args,
      timeoutMs: agent.approval_policy?.timeoutMs,
    });
    if (decision.status === "rejected") {
      return {
        type: "tool_result",
        tool_use_id: use.id,
        content: `The user rejected this action${decision.reason ? ` because: ${decision.reason}` : "."} Do not retry it unchanged; adjust your plan.`,
        is_error: true,
      };
    }
    if (decision.status === "expired") {
      throw new FatalError(`approval for ${tool.policyName} expired before anyone decided`);
    }
    if (decision.args !== undefined && decision.args !== null) args = decision.args;
  }

  try {
    const result = await ctx.step(
      `tool:${use.name}`,
      async (info) => {
        if (tool.source.kind === "mcp") {
          const r = await deps.mcp.callTool(agent.project_id, tool.source.server, tool.source.tool, args, {
            signal: info.signal,
            timeoutMs: tool.retry?.timeoutMs,
          });
          return r.isError ? { error: r.content } : r.content;
        }
        const def = deps.tools.get(tool.source.name);
        if (!def) throw new FatalError(`tool ${tool.source.name} is not registered on this worker`);
        return def.run(def.parse(args), {
          runId: info.runId,
          idempotencyKey: info.idempotencyKey,
          attempt: info.attempt,
          signal: info.signal,
        });
      },
      { type: "tool", input: { tool: tool.policyName, args }, retry: tool.retry },
    );
    const isError = Boolean(result && typeof result === "object" && "error" in (result as object) && tool.source.kind === "mcp");
    return { type: "tool_result", tool_use_id: use.id, content: toText(result), ...(isError ? { is_error: true } : {}) };
  } catch (err) {
    // A tool that failed for good is reported to the model so it can change course.
    if (err instanceof StepFailedError) {
      const cause = err.cause instanceof Error ? err.cause.message : String(err.cause);
      return { type: "tool_result", tool_use_id: use.id, content: `Tool failed after ${err.attempts} attempt(s): ${cause}`, is_error: true };
    }
    throw err;
  }
}
