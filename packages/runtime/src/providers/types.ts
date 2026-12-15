/**
 * Provider-neutral message format. It mirrors the Anthropic content-block shape;
 * the Claude adapter passes blocks through unchanged (thinking blocks included,
 * as the API requires), other adapters translate.
 */
export type TextBlock = { type: "text"; text: string };
export type ToolUseBlock = { type: "tool_use"; id: string; name: string; input: unknown };
export type ToolResultBlock = { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };
/** Provider-specific blocks (thinking, fallback, ...) kept opaque and replayed as-is. */
export type OpaqueBlock = { type: string; [k: string]: unknown };
export type Block = TextBlock | ToolUseBlock | ToolResultBlock | OpaqueBlock;

export interface Message {
  role: "user" | "assistant";
  content: string | Block[];
}

export interface ToolSpec {
  /** Name the LLM sees (^[a-zA-Z0-9_-]{1,64}$). */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CompletionRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens?: number;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  signal?: AbortSignal;
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "other";

export interface CompletionResult {
  provider: string;
  model: string;
  content: Block[];
  stopReason: StopReason;
  usage: { inputTokens: number; outputTokens: number };
  costUsd: number;
  latencyMs: number;
  refusal?: { category: string | null; explanation: string | null };
}

export interface LLMProvider {
  readonly name: string;
  complete(req: CompletionRequest): Promise<CompletionResult>;
}

export const isToolUse = (b: Block): b is ToolUseBlock => b.type === "tool_use";
export const isText = (b: Block): b is TextBlock => b.type === "text";
