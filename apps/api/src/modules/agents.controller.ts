import { Body, Controller, Get, Headers, Inject, NotFoundException, Param, Post, Req } from "@nestjs/common";
import { z } from "zod";
import { getAgent, upsertAgent } from "@agentos/runtime";
import type { AuthedRequest } from "../auth.guard.js";
import { DEPS, type Deps } from "../deps.js";
import { parse } from "../validate.js";

const toolRef = z.union([
  z.object({ kind: z.enum(["builtin", "code"]), name: z.string().min(1) }),
  z.object({ kind: z.literal("mcp"), server: z.string().min(1), tools: z.array(z.string()).optional() }),
]);

export const agentSpecSchema = z.object({
  name: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_.-]+$/),
  model: z.string().min(1).default("claude-opus-5-5"),
  systemPrompt: z.string().default("You are a helpful assistant."),
  tools: z.array(toolRef).default([]),
  approvalPolicy: z
    .object({
      require: z.array(z.string()).optional(),
      timeoutMs: z.number().int().positive().optional(),
      provider: z.string().optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
      maxTokens: z.number().int().positive().optional(),
    })
    .default({}),
  maxSteps: z.number().int().min(1).max(200).default(20),
  queue: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).default("default"),
});

const startRunSchema = z.object({ prompt: z.string().min(1) }).passthrough();

@Controller("agents")
export class AgentsController {
  constructor(@Inject(DEPS) private readonly d: Deps) {}

  /** Create or update an agent. A changed definition becomes a new version. */
  @Post()
  async upsert(@Req() req: AuthedRequest, @Body() body: unknown) {
    const spec = parse(agentSpecSchema, body);
    const { agent, created } = await upsertAgent(this.d.pool, req.projectId, spec);
    return { ...agent, created };
  }

  /** Latest version of every agent. */
  @Get()
  async list(@Req() req: AuthedRequest) {
    const { rows } = await this.d.pool.query(
      `SELECT DISTINCT ON (name) * FROM agents WHERE project_id = $1 ORDER BY name, version DESC`,
      [req.projectId],
    );
    return rows;
  }

  @Get(":id")
  async get(@Req() req: AuthedRequest, @Param("id") id: string) {
    const agent = await this.find(req, id);
    const { rows: versions } = await this.d.pool.query(
      `SELECT id, version, model, created_at FROM agents WHERE project_id = $1 AND name = $2 ORDER BY version DESC`,
      [req.projectId, agent.name],
    );
    return { ...agent, versions };
  }

  /**
   * Start a run on the agent's latest version. Idempotency-Key makes a double
   * click return the same run instead of starting two.
   */
  @Post(":id/runs")
  async startRun(
    @Req() req: AuthedRequest,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idemKey?: string,
  ) {
    const input = parse(startRunSchema, body);
    const pinned = await this.find(req, id);
    const { rows } = await this.d.pool.query<{ id: string; version: number; queue: string }>(
      `SELECT id, version, queue FROM agents WHERE project_id = $1 AND name = $2 ORDER BY version DESC LIMIT 1`,
      [req.projectId, pinned.name],
    );
    const latest = rows[0]!;
    const run = await this.d.store.createRun({
      projectId: req.projectId,
      workflow: "agent",
      agentId: latest.id,
      agentVersion: latest.version,
      queue: latest.queue,
      input,
      idempotencyKey: idemKey ? `${req.projectId}:${idemKey}` : null,
    });
    await this.d.doorbell.ring(run.id, 0, run.queue).catch(() => {});
    return run;
  }

  private async find(req: AuthedRequest, id: string) {
    const agent = z.string().uuid().safeParse(id).success ? await getAgent(this.d.pool, id) : null;
    if (!agent || agent.project_id !== req.projectId) throw new NotFoundException("agent not found");
    return agent;
  }
}
