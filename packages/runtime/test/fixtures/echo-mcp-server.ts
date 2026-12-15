// Minimal MCP server over stdio for tests and demos.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "echo", version: "1.0.0" });
server.registerTool(
  "echo",
  { description: "Echo text back", inputSchema: { text: z.string() } },
  async ({ text }) => ({ content: [{ type: "text", text: `echo: ${text}` }] }),
);
server.registerTool(
  "create_issue",
  { description: "Pretend to create an issue", inputSchema: { title: z.string() } },
  async ({ title }) => ({ content: [{ type: "text", text: `created issue "${title}" (token=${process.env.FAKE_TOKEN ?? "none"})` }] }),
);
await server.connect(new StdioServerTransport());
