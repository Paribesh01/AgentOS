import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatibleProvider, costUsd, providerSetupHint, providersFromEnv, toOpenAIMessages } from "../src/index.js";

describe("pricing", () => {
  afterEach(() => {
    delete process.env.AGENTOS_MODEL_PRICES;
  });

  it("prices Claude models per 1M tokens", () => {
    expect(costUsd("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(24);
    expect(costUsd("claude-sonnet-5-5", { inputTokens: 1000, outputTokens: 500 })).toBe(0.007);
    expect(costUsd("unknown-model", { inputTokens: 1000, outputTokens: 1000 })).toBe(0);
  });

  it("adds and overrides prices from AGENTOS_MODEL_PRICES", () => {
    process.env.AGENTOS_MODEL_PRICES = JSON.stringify({ "my-model": { input: 1, output: 2 }, "claude-opus-5-5": { input: 1, output: 1 } });
    expect(costUsd("my-model", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(3);
    expect(costUsd("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(2);
    process.env.AGENTOS_MODEL_PRICES = "not json";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(costUsd("my-model", { inputTokens: 1000, outputTokens: 1000 })).toBe(0);
  });
});

describe("providersFromEnv", () => {
  it("enables named providers by their API key", () => {
    expect([...providersFromEnv({}).keys()]).toEqual([]);
    expect([...providersFromEnv({ ANTHROPIC_API_KEY: "a" }).keys()]).toEqual(["anthropic"]);
    const all = providersFromEnv({
      ANTHROPIC_API_KEY: "a",
      OPENAI_API_KEY: "o",
      GROQ_API_KEY: "g",
      GEMINI_API_KEY: "m",
      OPENAI_COMPAT_BASE_URL: "http://localhost:11434/v1",
      OPENAI_COMPAT_API_KEY: "x",
    });
    expect([...all.keys()]).toEqual(["anthropic", "openai", "groq", "gemini", "openai-compatible"]);
    expect(all.get("groq")!.name).toBe("groq");
  });

  it("explains how to enable a missing provider", () => {
    expect(providerSetupHint("groq")).toBe("set GROQ_API_KEY");
    expect(providerSetupHint("nope")).toContain("use one of");
  });
});

describe("OpenAICompatibleProvider", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function sentBody(provider: OpenAICompatibleProvider): Promise<Record<string, unknown>> {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          model: "m",
          choices: [{ finish_reason: "stop", message: { content: "hi" } }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await provider.complete({ model: "m", system: "s", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100 });
    expect(res).toMatchObject({ content: [{ type: "text", text: "hi" }], stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 1 } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://example.test/v1/chat/completions");
    return JSON.parse(init.body as string) as Record<string, unknown>;
  }

  it("sends max_tokens by default and max_completion_tokens for OpenAI", async () => {
    const plain = await sentBody(new OpenAICompatibleProvider({ baseUrl: "https://example.test/v1/", apiKey: "k" }));
    expect(plain).toMatchObject({ max_tokens: 100 });
    expect(plain).not.toHaveProperty("max_completion_tokens");

    const openai = await sentBody(
      new OpenAICompatibleProvider({ baseUrl: "https://example.test/v1", apiKey: "k", maxTokensParam: "max_completion_tokens" }),
    );
    expect(openai).toMatchObject({ max_completion_tokens: 100 });
    expect(openai).not.toHaveProperty("max_tokens");
  });
});

describe("toOpenAIMessages", () => {
  it("translates tool calls and tool results", () => {
    const out = toOpenAIMessages("sys", [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "let me look" },
          { type: "tool_use", id: "t1", name: "web_search", input: { query: "x" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result" }] },
    ]);
    expect(out).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "let me look",
        tool_calls: [{ id: "t1", type: "function", function: { name: "web_search", arguments: '{"query":"x"}' } }],
      },
      { role: "tool", tool_call_id: "t1", content: "result" },
    ]);
  });
});
