import Anthropic from "@anthropic-ai/sdk";
import { costUsd } from "./pricing.js";
import type { Block, CompletionRequest, CompletionResult, LLMProvider, StopReason } from "./types.js";

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

/** Models that accept the server-side refusal fallback (`fallbacks: "default"`). */
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1"]);
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface AnthropicProviderOptions {
  apiKey?: string;
  /** Enable the server-side refusal fallback on models that support it. Default true. */
  refusalFallback?: boolean;
}

/**
 * Claude via the official SDK. SDK-level retries are disabled (maxRetries: 0):
 * the engine retries the whole LLM step with backoff, so every attempt is
 * visible in the timeline and survives a crash.
 */
export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  private readonly client: Anthropic;
  private readonly refusalFallback: boolean;

  constructor(opts: AnthropicProviderOptions = {}) {
    this.client = new Anthropic({ ...(opts.apiKey ? { apiKey: opts.apiKey } : {}), maxRetries: 0 });
    this.refusalFallback = opts.refusalFallback ?? true;
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const started = Date.now();
    const useFallback = this.refusalFallback && FALLBACK_MODELS.has(req.model);
    const response = await this.create(req, useFallback);
    return this.toResult(response, started);
  }

  private async create(req: CompletionRequest, useFallback: boolean) {
    try {
      return await this.client.beta.messages.create(
      {
        model: req.model,
        max_tokens: req.maxTokens ?? 16000,
        system: req.system,
        messages: req.messages as Anthropic.Beta.Messages.BetaMessageParam[],
        tools: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
        })),
        ...(req.effort ? { output_config: { effort: req.effort } } : {}),
        ...(useFallback ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
      },
      { signal: req.signal },
      );
    } catch (err) {
      throw classifyAnthropicError(err);
    }
  }

  private toResult(response: Anthropic.Beta.Messages.BetaMessage, started: number): CompletionResult {
    const usage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheCreationTokens: response.usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
    };
    const stop: StopReason =
      response.stop_reason === "tool_use"
        ? "tool_use"
        : response.stop_reason === "end_turn"
          ? "end_turn"
          : response.stop_reason === "max_tokens"
            ? "max_tokens"
            : response.stop_reason === "refusal"
              ? "refusal"
              : "other";
    return {
      provider: this.name,
      model: response.model,
      // Keep every block (thinking, fallback, ...) unchanged so it can be passed back next turn.
      content: JSON.parse(JSON.stringify(response.content)) as Block[],
      stopReason: stop,
      usage: {
        inputTokens: usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens,
        outputTokens: usage.outputTokens,
      },
      costUsd: costUsd(response.model, usage),
      latencyMs: Date.now() - started,
      ...(stop === "refusal" && response.stop_details
        ? { refusal: { category: response.stop_details.category ?? null, explanation: response.stop_details.explanation ?? null } }
        : {}),
    };
  }
}

/**
 * Mark SDK errors retryable or fatal for the engine, most specific first:
 * 429 / 5xx / connection errors / timeouts retry; other HTTP 4xx (bad request,
 * auth, permission, not found) and client-side errors such as missing
 * credentials are fatal.
 */
export function classifyAnthropicError(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  let retryable: boolean;
  if (err instanceof Anthropic.RateLimitError || err instanceof Anthropic.InternalServerError) retryable = true;
  else if (err instanceof Anthropic.APIUserAbortError) retryable = true; // our timeout or lease abort
  else if (err instanceof Anthropic.APIConnectionError) retryable = true; // includes connection timeouts
  else if (err instanceof Anthropic.APIError && typeof err.status === "number")
    retryable = err.status === 408 || err.status === 409 || err.status === 429 || err.status >= 500;
  else if (err instanceof Anthropic.AnthropicError) retryable = false; // e.g. no credentials configured
  else return err;
  return Object.assign(err, { retryable });
}
