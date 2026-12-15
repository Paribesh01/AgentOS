import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { McpManager, encryptAuth, decryptAuth, splitCommand, mcpLlmName, type McpServerRow } from "../src/index.js";

const fixture = fileURLToPath(new URL("./fixtures/echo-mcp-server.ts", import.meta.url));
process.env.ENCRYPTION_KEY ??= "test-encryption-key-123456";

const row: McpServerRow = {
  id: "11111111-1111-1111-1111-111111111111",
  project_id: "p",
  name: "echo",
  transport: "stdio",
  url_or_command: `node --import tsx ${fixture}`,
  auth: encryptAuth({ env: { FAKE_TOKEN: "s3cret" } }),
};
const fakePool = { query: async () => ({ rows: [row] }) } as any;
const mgr = new McpManager(fakePool);
afterAll(() => mgr.close());

describe("MCP client", () => {
  it("lists tools with LLM-safe and policy names", async () => {
    const tools = await mgr.listTools("p", "echo");
    expect(tools.map((t) => t.llmName).sort()).toEqual(["echo__create_issue", "echo__echo"]);
    expect(tools.find((t) => t.tool === "echo")!.policyName).toBe("echo.echo");
    expect(tools.find((t) => t.tool === "echo")!.inputSchema).toMatchObject({ type: "object" });
  });

  it("calls a tool, passing decrypted credentials only to the server process", async () => {
    const r = await mgr.callTool("p", "echo", "create_issue", { title: "bug" });
    expect(r).toEqual({ content: 'created issue "bug" (token=s3cret)', isError: false });
  });

  it("filters tools", async () => {
    expect((await mgr.listTools("p", "echo", ["echo"])).length).toBe(1);
  });
});

describe("helpers", () => {
  it("round-trips encrypted auth", () => {
    expect(decryptAuth(encryptAuth({ headers: { a: "b" } }))).toEqual({ headers: { a: "b" } });
  });
  it("splits commands and names tools", () => {
    expect(splitCommand('npx -y "@scope/server x" --flag')).toEqual(["npx", "-y", "@scope/server x", "--flag"]);
    expect(mcpLlmName("git.hub", "create_issue")).toBe("git_hub__create_issue");
  });
});
