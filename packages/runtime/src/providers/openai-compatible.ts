import { costUsd } from "./pricing.js";
import type { Block, CompletionRequest, CompletionResult, LLMProvider, Message, StopReason } from "./types.js";

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey: string;
  name?: string;
  /** USD per 1M tokens, if you want cost tracking for this provider. */
  price?: { input: number; output: number };
  /** Output-token limit field: "max_tokens" (default) or "max_completion_tokens" (newer OpenAI models). */
  maxTokensParam?: "max_tokens" | "max_completion_tokens";
}

type OAIMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** Translate the provider-neutral (Anthropic-shaped) history into chat-completions messages. */
export function toOpenAIMessages(system: string, messages: Message[]): OAIMessage[] {
  const out: OAIMessage[] = [{ role: "system", content: system }];
  for (const m of messages) {
    const blocks: Block[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    if (m.role === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");
      const calls = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => {
          const t = b as { id: string; name: string; input: unknown };
          return { id: t.id, type: "function" as const, function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) } };
        });
      out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      for (const b of blocks) {
        if (b.type === "tool_result") {
          const r = b as { tool_use_id: string; content: string };
          out.push({ role: "tool", tool_call_id: r.tool_use_id, content: r.content });
        } else if (b.type === "text") {
          out.push({ role: "user", content: (b as { text: string }).text });
        }
      }
    }
  }
  return out;
}

/** Any OpenAI-compatible chat-completions endpoint (OpenAI, Groq, Gemini, Together, vLLM, Ollama, ...). */
export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string;
  constructor(private readonly opts: OpenAICompatibleOptions) {
    this.name = opts.name ?? "openai-compatible";
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const started = Date.now();
    const res = await fetch(`${this.opts.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: req.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify({
        model: req.model,
        [this.opts.maxTokensParam ?? "max_tokens"]: req.maxTokens ?? 4096,
        messages: toOpenAIMessages(req.system, req.messages),
        ...(req.tools.length
          ? {
              tools: req.tools.map((t) => ({
                type: "function",
                function: { name: t.name, description: t.description, parameters: t.inputSchema },
              })),
            }
          : {}),
      }),
    });
    if (!res.ok) {
      throw Object.assign(new Error(`${this.name} ${res.status}: ${(await res.text()).slice(0, 500)}`), { status: res.status });
    }
    const data = (await res.json()) as {
      model: string;
      choices: { finish_reason: string; message: { content: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[];
      usage?: { prompt_tokens: number; completion_tokens: number };
    };
    const choice = data.choices[0]!;
    const content: Block[] = [];
    if (choice.message.content) content.push({ type: "text", text: choice.message.content });
    for (const call of choice.message.tool_calls ?? []) {
      let input: unknown = {};
      try {
        input = JSON.parse(call.function.arguments || "{}");
      } catch {
        input = { _raw: call.function.arguments };
      }
      content.push({ type: "tool_use", id: call.id, name: call.function.name, input });
    }
    const stop: StopReason =
      choice.finish_reason === "tool_calls" || (choice.message.tool_calls?.length ?? 0) > 0
        ? "tool_use"
        : choice.finish_reason === "length"
          ? "max_tokens"
          : choice.finish_reason === "stop"
            ? "end_turn"
            : "other";
    const usage = { inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0 };
    return {
      provider: this.name,
      model: data.model ?? req.model,
      content,
      stopReason: stop,
      usage,
      costUsd: costUsd(req.model, usage, this.opts.price),
      latencyMs: Date.now() - started,
    };
  }
}
