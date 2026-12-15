import { Body, Controller, Get, Inject, NotFoundException, Param, Post, Req } from "@nestjs/common";
import { z } from "zod";
import { encryptAuth, type McpServerRow } from "@agentos/runtime";
import type { AuthedRequest } from "../auth.guard.js";
import { DEPS, type Deps } from "../deps.js";
import { parse } from "../validate.js";

const registerSchema = z.object({
  name: z.string().min(1).max(50).regex(/^[a-zA-Z0-9_-]+$/),
  transport: z.enum(["stdio", "http"]),
  urlOrCommand: z.string().min(1),
  auth: z
    .object({ env: z.record(z.string(), z.string()).optional(), headers: z.record(z.string(), z.string()).optional() })
    .optional(),
});

const testSchema = z.object({ tool: z.string().min(1), args: z.record(z.string(), z.unknown()).default({}) });

const PUBLIC_COLS = `id, project_id, name, transport, url_or_command, status, last_health_at, created_at, (auth IS NOT NULL) AS has_auth`;

@Controller("mcp-servers")
export class McpController {
  constructor(@Inject(DEPS) private readonly d: Deps) {}

  /** Register (or update) an MCP server. Credentials are encrypted at rest and never returned. */
  @Post()
  async register(@Req() req: AuthedRequest, @Body() body: unknown) {
    const s = parse(registerSchema, body);
    const { rows } = await this.d.pool.query(
      `INSERT INTO mcp_servers (project_id, name, transport, url_or_command, auth)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (project_id, name) DO UPDATE
         SET transport = EXCLUDED.transport, url_or_command = EXCLUDED.url_or_command, auth = EXCLUDED.auth, status = 'unknown'
       RETURNING ${PUBLIC_COLS}`,
      [req.projectId, s.name, s.transport, s.urlOrCommand, s.auth ? encryptAuth(s.auth) : null],
    );
    return rows[0];
  }

  @Get()
  async list(@Req() req: AuthedRequest) {
    const { rows } = await this.d.pool.query(`SELECT ${PUBLIC_COLS} FROM mcp_servers WHERE project_id = $1 ORDER BY name`, [
      req.projectId,
    ]);
    return rows;
  }

  /** Connect and list the tools the server exposes (also a health check). */
  @Get(":id/tools")
  async tools(@Req() req: AuthedRequest, @Param("id") id: string) {
    const row = await this.find(req, id);
    try {
      const tools = await this.d.mcp.listTools(req.projectId, row.name);
      await this.health(id, "healthy");
      return tools;
    } catch (err) {
      await this.health(id, "unhealthy");
      throw new NotFoundException(`could not reach MCP server: ${(err as Error).message}`);
    }
  }

  /** Call one tool with sample arguments. */
  @Post(":id/test")
  async test(@Req() req: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    const row = await this.find(req, id);
    const t = parse(testSchema, body);
    const started = Date.now();
    const result = await this.d.mcp.callTool(req.projectId, row.name, t.tool, t.args, { timeoutMs: 30_000 });
    return { ...result, latencyMs: Date.now() - started };
  }

  private async health(id: string, status: string) {
    await this.d.pool.query(`UPDATE mcp_servers SET status = $2, last_health_at = now() WHERE id = $1`, [id, status]);
  }

  private async find(req: AuthedRequest, id: string): Promise<McpServerRow> {
    const { rows } = await this.d.pool.query<McpServerRow>(`SELECT * FROM mcp_servers WHERE id = $1 AND project_id = $2`, [
      z.string().uuid().safeParse(id).success ? id : null,
      req.projectId,
    ]);
    if (!rows[0]) throw new NotFoundException("MCP server not found");
    return rows[0];
  }
}
