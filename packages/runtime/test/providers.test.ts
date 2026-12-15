import { describe, expect, it } from "vitest";
import { costUsd, toOpenAIMessages } from "../src/index.js";

describe("pricing", () => {
  it("prices Claude models per 1M tokens", () => {
    expect(costUsd("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(24);
    expect(costUsd("claude-sonnet-5-5", { inputTokens: 1000, outputTokens: 500 })).toBe(0.007);
    expect(costUsd("unknown-model", { inputTokens: 1000, outputTokens: 1000 })).toBe(0);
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
