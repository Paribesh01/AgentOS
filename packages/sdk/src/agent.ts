import type { AgentTool } from "./tool.js";

export interface ApprovalPolicy {
  /**
   * Tool names that need a human decision before they run. Use "server.tool"
   * for MCP tools, or "server.*" for every tool of an MCP server.
   */
  require?: string[];
  /** How long an approval waits before it expires and fails the step. Default 24h. */
  timeoutMs?: number;
}

export interface AgentDefinition {
  name: string;
  model: string;
  system?: string;
  tools: AgentTool[];
  approval?: ApprovalPolicy;
  maxSteps?: number;
  /** Provider: "anthropic" (default) or "openai-compatible" (e.g. Groq). */
  provider?: "anthropic" | "openai-compatible";
  /** Claude effort level: low | medium | high | xhigh | max. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  maxTokens?: number;
}

export function defineAgent(def: AgentDefinition): AgentDefinition {
  if (!def.name) throw new Error("agent name is required");
  return { maxSteps: 20, system: "You are a helpful assistant.", ...def };
}

/** The serializable form stored in the agents table (tools by reference, not code). */
export interface AgentSpec {
  name: string;
  model: string;
  systemPrompt: string;
  tools: Array<{ kind: "builtin" | "code"; name: string } | { kind: "mcp"; server: string; tools?: string[] }>;
  approvalPolicy: ApprovalPolicy & { provider?: string; effort?: string; maxTokens?: number };
  maxSteps: number;
}

export function toAgentSpec(def: AgentDefinition): AgentSpec {
  return {
    name: def.name,
    model: def.model,
    systemPrompt: def.system ?? "You are a helpful assistant.",
    tools: def.tools.map((t) =>
      t.kind === "mcp"
        ? { kind: "mcp" as const, server: t.server, ...(t.tools ? { tools: t.tools } : {}) }
        : t.kind === "builtin"
          ? { kind: "builtin" as const, name: t.name }
          : { kind: "code" as const, name: t.name },
    ),
    approvalPolicy: {
      require: def.approval?.require ?? [],
      ...(def.approval?.timeoutMs ? { timeoutMs: def.approval.timeoutMs } : {}),
      ...(def.provider ? { provider: def.provider } : {}),
      ...(def.effort ? { effort: def.effort } : {}),
      ...(def.maxTokens ? { maxTokens: def.maxTokens } : {}),
    },
    maxSteps: def.maxSteps ?? 20,
  };
}
