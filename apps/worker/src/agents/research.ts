import { builtin, defineAgent, defineTool, mcp, z } from "@paribeshn/agentos";

/** A code-defined tool: lives in the worker, referenced by name in the agents table. */
export const wordCount = defineTool({
  name: "word_count",
  description: "Count the words in a piece of text.",
  input: z.object({ text: z.string() }),
  run: async ({ text }) => ({ words: text.trim().split(/\s+/).filter(Boolean).length }),
});

export const researchAgent = defineAgent({
  name: "research-assistant",
  model: "claude-sonnet-5-5",
  system:
    "You are a research assistant. Use web_search to find sources, read the most relevant ones with http_request when " +
    "useful, and write a concise summary with links. Only send email when the user asks for it.",
  tools: [builtin("web_search"), builtin("http_request"), builtin("send_email"), wordCount],
  approval: { require: ["send_email"] },
  maxSteps: 20,
});

/** Needs an MCP server registered as "github" (POST /mcp-servers). */
export const githubTriager = defineAgent({
  name: "github-triager",
  model: "claude-sonnet-5-5",
  system: "You triage GitHub repositories. Read issues and pull requests, and only create issues when asked.",
  tools: [builtin("web_search"), mcp("github")],
  approval: { require: ["github.create_issue", "github.create_pull_request"] },
  maxSteps: 20,
});

export const codeAgents = [researchAgent, githubTriager];
export const codeTools = [wordCount];
