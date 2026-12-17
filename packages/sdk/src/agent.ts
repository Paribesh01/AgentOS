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

export type AgentProvider = "anthropic" | "openai" | "groq" | "gemini" | "openai-compatible";

export interface AgentDefinition {
  name: string;
  model: string;
  system?: string;
  tools: AgentTool[];
  approval?: ApprovalPolicy;
  maxSteps?: number;
  /**
   * Which LLM provider runs this agent. The AgentOS workers must have its key set:
   * - "anthropic" (default): ANTHROPIC_API_KEY
   * - "openai": OPENAI_API_KEY
   * - "groq": GROQ_API_KEY
   * - "gemini": GEMINI_API_KEY
   * - "openai-compatible": any other chat-completions endpoint (Ollama, vLLM, ...):
   *   OPENAI_COMPAT_BASE_URL + OPENAI_COMPAT_API_KEY
   * `model` must be a model id of that provider.
   */
  provider?: AgentProvider;
  /**
   * Worker queue that runs this agent (default "default", where the stock AgentOS
   * workers listen). Agents that use your own `defineTool` tools need a worker that
   * has those tools: give them their own queue and run `startWorker({ queues: [...] })`
   * from @paribeshn/agentos-worker.
   */
  queue?: string;
  /** Claude effort level: low | medium | high | xhigh | max. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  maxTokens?: number;
}

export function defineAgent(def: AgentDefinition): AgentDefinition {
  if (!def.name) throw new Error("agent name is required");
  if (def.queue !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(def.queue)) {
    throw new Error(`queue "${def.queue}" must match ^[a-zA-Z0-9_-]{1,64}$`);
  }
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
  /** Worker queue. Omitted means "default". */
  queue?: string;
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
    ...(def.queue ? { queue: def.queue } : {}),
  };
}
