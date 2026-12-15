import { Controller, Get, Header, Inject } from "@nestjs/common";
import { Gauge, Registry, collectDefaultMetrics } from "prom-client";
import { Public } from "../auth.guard.js";
import { DEPS, type Deps } from "../deps.js";

/**
 * Prometheus metrics computed from Postgres at scrape time, so they are
 * correct no matter which worker did the work.
 */
@Controller()
export class MetricsController {
  private readonly registry = new Registry();

  constructor(@Inject(DEPS) private readonly d: Deps) {
    collectDefaultMetrics({ register: this.registry, prefix: "agentos_api_" });
    const pool = d.pool;
    new Gauge({
      name: "agentos_runs",
      help: "Runs by status (queue depth = queued + sleeping due now)",
      labelNames: ["status"],
      registers: [this.registry],
      async collect() {
        const { rows } = await pool.query<{ status: string; n: number }>(`SELECT status::text, count(*)::int AS n FROM runs GROUP BY 1`);
        this.reset();
        for (const r of rows) this.set({ status: r.status }, r.n);
      },
    });
    new Gauge({
      name: "agentos_queue_depth",
      help: "Runs ready to be claimed right now",
      registers: [this.registry],
      async collect() {
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM runs
            WHERE (status IN ('queued','sleeping') AND (next_wake_at IS NULL OR next_wake_at <= now()))
               OR (status = 'running' AND lease_expires_at < now())`,
        );
        this.set(rows[0]!.n);
      },
    });
    new Gauge({
      name: "agentos_step_failures_last_hour",
      help: "Failed step attempts in the last hour (step_retrying + step_failed events)",
      labelNames: ["kind"],
      registers: [this.registry],
      async collect() {
        const { rows } = await pool.query<{ type: string; n: number }>(
          `SELECT type, count(*)::int AS n FROM run_events
            WHERE type IN ('step_failed','step_retrying') AND created_at > now() - interval '1 hour' GROUP BY 1`,
        );
        this.reset();
        for (const r of rows) this.set({ kind: r.type }, r.n);
      },
    });
    new Gauge({
      name: "agentos_run_duration_seconds_last_hour",
      help: "Run duration percentiles for runs finished in the last hour",
      labelNames: ["quantile"],
      registers: [this.registry],
      async collect() {
        const { rows } = await pool.query<{ p50: number | null; p95: number | null }>(
          `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM finished_at - created_at)) AS p50,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM finished_at - created_at)) AS p95
             FROM runs WHERE finished_at > now() - interval '1 hour' AND status = 'completed'`,
        );
        this.reset();
        if (rows[0]?.p50 != null) this.set({ quantile: "0.5" }, rows[0].p50);
        if (rows[0]?.p95 != null) this.set({ quantile: "0.95" }, rows[0].p95);
      },
    });
    new Gauge({
      name: "agentos_step_duration_seconds_last_hour",
      help: "Step duration percentiles (completed steps, last hour)",
      labelNames: ["quantile", "type"],
      registers: [this.registry],
      async collect() {
        const { rows } = await pool.query<{ type: string; p50: number; p95: number }>(
          `SELECT type,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM finished_at - started_at)) AS p50,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM finished_at - started_at)) AS p95
             FROM steps WHERE status = 'completed' AND finished_at > now() - interval '1 hour' GROUP BY type`,
        );
        this.reset();
        for (const r of rows) {
          this.set({ quantile: "0.5", type: r.type }, r.p50);
          this.set({ quantile: "0.95", type: r.type }, r.p95);
        }
      },
    });
    new Gauge({
      name: "agentos_llm_cost_usd_last_hour",
      help: "LLM spend in the last hour",
      registers: [this.registry],
      async collect() {
        const { rows } = await pool.query<{ c: string }>(
          `SELECT COALESCE(SUM(cost_usd), 0)::text AS c FROM llm_calls WHERE created_at > now() - interval '1 hour'`,
        );
        this.set(Number(rows[0]!.c));
      },
    });
  }

  @Public()
  @Get("metrics")
  @Header("content-type", "text/plain; version=0.0.4")
  async metrics() {
    return this.registry.metrics();
  }

  @Public()
  @Get("health")
  async health() {
    await this.d.pool.query("SELECT 1");
    return { ok: true };
  }
}
