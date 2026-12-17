import { Body, Controller, Get, Headers, Inject, NotFoundException, Param, Post, Query, Req, Res } from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import type { AuthedRequest } from "../auth.guard.js";
import { DEPS, type Deps } from "../deps.js";
import { parse } from "../validate.js";

const listSchema = z.object({
  status: z.enum(["queued", "running", "waiting_approval", "sleeping", "completed", "failed", "cancelled"]).optional(),
  agent: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const startWorkflowSchema = z.object({
  workflow: z.string().min(1),
  input: z.unknown().default({}),
  queue: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).default("default"),
});

const TERMINAL = new Set(["run_completed", "run_failed", "run_cancelled"]);

@Controller()
export class RunsController {
  constructor(@Inject(DEPS) private readonly d: Deps) {}

  /** Start a code-defined workflow run (e.g. the toy workflow, load tests). */
  @Post("runs")
  async start(@Req() req: AuthedRequest, @Body() body: unknown, @Headers("idempotency-key") idemKey?: string) {
    const { workflow, input, queue } = parse(startWorkflowSchema, body);
    const run = await this.d.store.createRun({
      projectId: req.projectId,
      workflow,
      input,
      queue,
      idempotencyKey: idemKey ? `${req.projectId}:${idemKey}` : null,
    });
    await this.d.doorbell.ring(run.id, 0, run.queue).catch(() => {});
    return run;
  }

  /** Cursor pagination over (created_at, id), newest first. */
  @Get("runs")
  async list(@Req() req: AuthedRequest, @Query() query: unknown) {
    const q = parse(listSchema, query);
    const params: unknown[] = [req.projectId];
    const where = ["r.project_id = $1"];
    if (q.status) {
      params.push(q.status);
      where.push(`r.status = $${params.length}`);
    }
    if (q.agent) {
      params.push(q.agent);
      where.push(z.string().uuid().safeParse(q.agent).success ? `r.agent_id = $${params.length}` : `a.name = $${params.length}`);
    }
    if (q.cursor) {
      const [ts, id] = Buffer.from(q.cursor, "base64url").toString().split("|");
      params.push(ts, id);
      where.push(`(r.created_at, r.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    params.push(q.limit + 1);
    const { rows } = await this.d.pool.query(
      `SELECT r.id, r.workflow, r.queue, r.status, r.agent_id, r.agent_version, a.name AS agent_name, r.input, r.error,
              r.created_at, r.updated_at, r.finished_at,
              (SELECT COALESCE(SUM(l.cost_usd), 0) FROM llm_calls l JOIN steps s ON s.id = l.step_id WHERE s.run_id = r.id) AS cost_usd
         FROM runs r LEFT JOIN agents a ON a.id = r.agent_id
        WHERE ${where.join(" AND ")}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT $${params.length}`,
      params,
    );
    const items = rows.slice(0, q.limit);
    const last = items[items.length - 1];
    const nextCursor =
      rows.length > q.limit && last
        ? Buffer.from(`${(last.created_at as Date).toISOString()}|${last.id}`).toString("base64url")
        : null;
    return { items, nextCursor };
  }

  /** Run details: steps with their LLM calls, approvals and totals. */
  @Get("runs/:id")
  async get(@Req() req: AuthedRequest, @Param("id") id: string) {
    const run = await this.find(req, id);
    const [steps, llm, approvals, agent] = await Promise.all([
      this.d.pool.query(`SELECT * FROM steps WHERE run_id = $1 ORDER BY seq`, [id]),
      this.d.pool.query(
        `SELECT l.*, s.seq FROM llm_calls l JOIN steps s ON s.id = l.step_id WHERE s.run_id = $1 ORDER BY l.created_at`,
        [id],
      ),
      this.d.pool.query(`SELECT * FROM approvals WHERE run_id = $1 ORDER BY created_at`, [id]),
      run.agent_id ? this.d.pool.query(`SELECT id, name, version, model FROM agents WHERE id = $1`, [run.agent_id]) : null,
    ]);
    const llmBySeq = new Map<number, unknown[]>();
    for (const c of llm.rows) llmBySeq.set(c.seq, [...(llmBySeq.get(c.seq) ?? []), { ...c, cost_usd: Number(c.cost_usd) }]);
    const totals = llm.rows.reduce(
      (t, c) => ({
        inputTokens: t.inputTokens + c.input_tokens,
        outputTokens: t.outputTokens + c.output_tokens,
        costUsd: Math.round((t.costUsd + Number(c.cost_usd)) * 1e6) / 1e6,
        llmCalls: t.llmCalls + 1,
      }),
      { inputTokens: 0, outputTokens: 0, costUsd: 0, llmCalls: 0 },
    );
    return {
      ...run,
      agent: agent?.rows[0] ?? null,
      steps: steps.rows.map((s) => ({ ...s, llm_calls: llmBySeq.get(s.seq) ?? [] })),
      approvals: approvals.rows,
      totals,
    };
  }

  /** Server-Sent Events: history first (or after Last-Event-ID), then live via LISTEN/NOTIFY. */
  @Get("runs/:id/events")
  async events(@Req() req: AuthedRequest, @Res() res: Response, @Param("id") id: string, @Query("after") after?: string) {
    await this.find(req, id);
    let last = Number(req.headers["last-event-id"] ?? after ?? 0) || 0;
    openSse(res);
    let chain = Promise.resolve();
    let closed = false;
    const flush = () => {
      chain = chain.then(async () => {
        if (closed) return;
        const { rows } = await this.d.pool.query(
          `SELECT id::text, run_id AS "runId", seq, type, payload, created_at AS "createdAt"
             FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq`,
          [id, last],
        );
        for (const ev of rows) {
          res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
          last = ev.seq;
          if (TERMINAL.has(ev.type)) {
            // keep the connection briefly so proxies flush, then end the stream
            setTimeout(() => res.end(), 100);
          }
        }
      }).catch(() => {});
    };
    const unsubscribe = this.d.events.subscribe(id, flush);
    flush();
    const ping = setInterval(() => res.write(`: ping\n\n`), 15_000);
    // Notifications are best-effort (batched after commit); re-read periodically
    // so a notification lost to a crash only delays an update by a few seconds.
    const poll = setInterval(flush, 5_000);
    req.on("close", () => {
      closed = true;
      clearInterval(ping);
      clearInterval(poll);
      unsubscribe();
    });
  }

  /** Project-wide live feed (dashboard runs list): one message per new event. */
  @Get("events")
  async allEvents(@Req() req: AuthedRequest, @Res() res: Response) {
    openSse(res);
    const projectOf = new Map<string, string>();
    const unsubscribe = this.d.events.subscribe(null, async (e) => {
      let project = projectOf.get(e.runId);
      if (!project) {
        const { rows } = await this.d.pool.query<{ project_id: string }>(`SELECT project_id FROM runs WHERE id = $1`, [e.runId]);
        project = rows[0]?.project_id ?? "";
        if (projectOf.size > 10_000) projectOf.clear();
        projectOf.set(e.runId, project);
      }
      if (project === req.projectId) res.write(`data: ${JSON.stringify(e)}\n\n`);
    });
    const ping = setInterval(() => res.write(`: ping\n\n`), 15_000);
    req.on("close", () => {
      clearInterval(ping);
      unsubscribe();
    });
  }

  /** Cancel. Takes effect at the next step boundary for a running run. */
  @Post("runs/:id/cancel")
  async cancel(@Req() req: AuthedRequest, @Param("id") id: string) {
    await this.find(req, id);
    return this.d.store.requestCancel(id, req.actor);
  }

  /** Retry a failed run from its failed step. */
  @Post("runs/:id/retry")
  async retry(@Req() req: AuthedRequest, @Param("id") id: string) {
    await this.find(req, id);
    const r = await this.d.store.retryRun(id, req.actor);
    if (r?.status === "queued") await this.d.doorbell.ring(id, 0, r.queue).catch(() => {});
    return r;
  }

  private async find(req: AuthedRequest, id: string) {
    const run = z.string().uuid().safeParse(id).success ? await this.d.store.getRun(id) : null;
    if (!run || run.project_id !== req.projectId) throw new NotFoundException("run not found");
    return run;
  }
}

function openSse(res: Response) {
  res.status(200);
  res.setHeader("content-type", "text/event-stream");
  res.setHeader("cache-control", "no-cache, no-transform");
  res.setHeader("connection", "keep-alive");
  res.setHeader("x-accel-buffering", "no");
  res.flushHeaders();
  res.write(`retry: 2000\n\n`);
}
