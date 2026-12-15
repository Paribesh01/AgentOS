import { AnthropicProvider } from "./anthropic.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { LLMProvider } from "./types.js";

export * from "./types.js";
export * from "./pricing.js";
export * from "./anthropic.js";
export * from "./openai-compatible.js";

/** Providers by name. "anthropic" is always present; "openai-compatible" when configured. */
export function providersFromEnv(env = process.env): Map<string, LLMProvider> {
  const m = new Map<string, LLMProvider>();
  m.set("anthropic", new AnthropicProvider());
  if (env.OPENAI_COMPAT_BASE_URL && env.OPENAI_COMPAT_API_KEY) {
    m.set(
      "openai-compatible",
      new OpenAICompatibleProvider({ baseUrl: env.OPENAI_COMPAT_BASE_URL, apiKey: env.OPENAI_COMPAT_API_KEY }),
    );
  }
  return m;
}
