import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Pool } from "@agentos/db/pool";
import type { Logger } from "@agentos/engine";
import { decryptAuth } from "./secrets.js";

export interface McpServerRow {
  id: string;
  project_id: string;
  name: string;
  transport: "stdio" | "http";
  url_or_command: string;
  auth: string | null;
}

export interface McpToolInfo {
  server: string;
  tool: string;
  /** Name the LLM sees: server__tool (dots are not allowed in tool names). */
  llmName: string;
  /** Name used in approval policies: server.tool */
  policyName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const mcpLlmName = (server: string, tool: string) => `${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

/** Split a command line, honouring simple double quotes. */
export function splitCommand(cmd: string): string[] {
  return (cmd.match(/"[^"]*"|\S+/g) ?? []).map((s) => s.replace(/^"|"$/g, ""));
}

/**
 * MCP client side. One connection per registered server per worker, reused
 * across runs. Credentials are decrypted only here, and only go to the
 * server process or HTTP headers, never into the prompt.
 */
export class McpManager {
  private readonly clients = new Map<string, Promise<Client>>();

  constructor(
    private readonly pool: Pool,
    private readonly log?: Logger,
  ) {}

  async getServer(projectId: string, name: string): Promise<McpServerRow> {
    const { rows } = await this.pool.query<McpServerRow>(
      `SELECT id, project_id, name, transport, url_or_command, auth FROM mcp_servers WHERE project_id = $1 AND name = $2`,
      [projectId, name],
    );
    if (!rows[0]) throw Object.assign(new Error(`MCP server "${name}" is not registered`), { retryable: false });
    return rows[0];
  }

  async connect(row: McpServerRow): Promise<Client> {
    let p = this.clients.get(row.id);
    if (!p) {
      p = this.open(row).catch((err) => {
        this.clients.delete(row.id);
        throw err;
      });
      this.clients.set(row.id, p);
    }
    return p;
  }

  private async open(row: McpServerRow): Promise<Client> {
    const auth = decryptAuth(row.auth);
    const client = new Client({ name: "agentos", version: "0.1.0" });
    if (row.transport === "stdio") {
      const [command, ...args] = splitCommand(row.url_or_command);
      if (!command) throw new Error(`MCP server ${row.name} has an empty command`);
      const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
      await client.connect(new StdioClientTransport({ command, args, env: { ...env, ...auth.env }, stderr: "ignore" }));
    } else {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(row.url_or_command), { requestInit: { headers: auth.headers ?? {} } }),
      );
    }
    client.onclose = () => this.clients.delete(row.id);
    this.log?.info({ server: row.name, transport: row.transport }, "connected to MCP server");
    return client;
  }

  async listTools(projectId: string, server: string, only?: string[]): Promise<McpToolInfo[]> {
    const client = await this.connect(await this.getServer(projectId, server));
    const out: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {});
      for (const t of page.tools) {
        if (only && !only.includes(t.name)) continue;
        out.push({
          server,
          tool: t.name,
          llmName: mcpLlmName(server, t.name),
          policyName: `${server}.${t.name}`,
          description: t.description ?? `${t.name} (MCP server ${server})`,
          inputSchema: t.inputSchema as Record<string, unknown>,
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  async callTool(
    projectId: string,
    server: string,
    tool: string,
    args: unknown,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ content: string; isError: boolean }> {
    const client = await this.connect(await this.getServer(projectId, server));
    const res = await client.callTool(
      { name: tool, arguments: (args ?? {}) as Record<string, unknown> },
      undefined,
      { signal: opts.signal, timeout: opts.timeoutMs ?? 60_000 },
    );
    const parts = (res.content as { type: string; text?: string; [k: string]: unknown }[] | undefined) ?? [];
    const content = parts.map((p) => (p.type === "text" ? p.text ?? "" : JSON.stringify(p))).join("\n");
    return { content, isError: Boolean(res.isError) };
  }

  /** Health check used by the API: connect and list tools. */
  async check(row: McpServerRow): Promise<{ ok: boolean; tools?: number; error?: string }> {
    try {
      const client = await this.connect(row);
      const { tools } = await client.listTools();
      return { ok: true, tools: tools.length };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async close(): Promise<void> {
    const all = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(all.map(async (p) => (await p).close()));
  }
}
