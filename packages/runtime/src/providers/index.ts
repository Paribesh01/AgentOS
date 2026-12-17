import { AnthropicProvider } from "./anthropic.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { LLMProvider } from "./types.js";

export * from "./types.js";
export * from "./pricing.js";
export * from "./anthropic.js";
export * from "./openai-compatible.js";

export interface NamedProviderSpec {
  /** Default chat-completions base URL. */
  baseUrl: string;
  /** Env var holding the API key. Setting it enables the provider. */
  keyEnv: string;
  /** Env var that overrides the base URL (proxies, regional endpoints). */
  baseUrlEnv: string;
  /** Name of the output-token limit field this API expects. */
  maxTokensParam?: "max_tokens" | "max_completion_tokens";
}

/**
 * Providers that speak the OpenAI chat-completions format, enabled by setting
 * their API key. Agents pick one with `provider: "<name>"`.
 */
export const NAMED_PROVIDERS: Record<string, NamedProviderSpec> = {
  openai: {
    baseUrl: "https://api.openai.com/v1",
    keyEnv: "OPENAI_API_KEY",
    baseUrlEnv: "OPENAI_BASE_URL",
    // Newer OpenAI models reject max_tokens and only accept max_completion_tokens.
    maxTokensParam: "max_completion_tokens",
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1",
    keyEnv: "GROQ_API_KEY",
    baseUrlEnv: "GROQ_BASE_URL",
  },
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyEnv: "GEMINI_API_KEY",
    baseUrlEnv: "GEMINI_BASE_URL",
  },
};

/**
 * Providers by name:
 * - "anthropic": when ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) is set;
 * - "openai", "groq", "gemini": when their API key is set;
 * - "openai-compatible": any other chat-completions endpoint (Ollama, vLLM, Together, ...)
 *   via OPENAI_COMPAT_BASE_URL + OPENAI_COMPAT_API_KEY.
 */
export function providersFromEnv(env: NodeJS.ProcessEnv = process.env): Map<string, LLMProvider> {
  const m = new Map<string, LLMProvider>();
  // Registered only with credentials, so a missing key fails the run with
  // "provider is not configured: set ANTHROPIC_API_KEY" instead of an SDK auth error.
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) {
    m.set("anthropic", new AnthropicProvider(env.ANTHROPIC_API_KEY ? { apiKey: env.ANTHROPIC_API_KEY } : {}));
  }
  for (const [name, spec] of Object.entries(NAMED_PROVIDERS)) {
    const apiKey = env[spec.keyEnv];
    if (!apiKey) continue;
    m.set(
      name,
      new OpenAICompatibleProvider({
        name,
        baseUrl: env[spec.baseUrlEnv] || spec.baseUrl,
        apiKey,
        ...(spec.maxTokensParam ? { maxTokensParam: spec.maxTokensParam } : {}),
      }),
    );
  }
  if (env.OPENAI_COMPAT_BASE_URL && env.OPENAI_COMPAT_API_KEY) {
    m.set(
      "openai-compatible",
      new OpenAICompatibleProvider({ baseUrl: env.OPENAI_COMPAT_BASE_URL, apiKey: env.OPENAI_COMPAT_API_KEY }),
    );
  }
  return m;
}

/** What to set so a provider becomes available (for error messages). */
export function providerSetupHint(name: string): string {
  if (name === "anthropic") return "set ANTHROPIC_API_KEY";
  if (name === "openai-compatible") return "set OPENAI_COMPAT_BASE_URL and OPENAI_COMPAT_API_KEY";
  const spec = NAMED_PROVIDERS[name];
  if (spec) return `set ${spec.keyEnv}`;
  return `use one of: anthropic, ${Object.keys(NAMED_PROVIDERS).join(", ")}, openai-compatible`;
}
