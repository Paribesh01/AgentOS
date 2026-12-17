import type { Pool, PoolClient } from "@agentos/db/pool";
import { CancelledError, LeaseLostError } from "./errors.js";
import { DEFAULT_QUEUE, assertQueueName, type ApprovalRow, type RunRow, type StepRow } from "./types.js";

type Client = PoolClient;

const j = (v: unknown) => JSON.stringify(v === undefined ? null : v);

/**
 * All SQL the engine runs. Postgres is the source of truth; every write that
 * belongs to a claimed run is fenced on lease_owner so a worker that lost its
 * lease cannot overwrite the new owner's work.
 */
export interface StoreOptions {
  /**
   * How live-update notifications are sent.
   * - "batched" (default): coalesced per run and sent in one pg_notify statement
   *   every notifyIntervalMs, outside the step transactions.
   * - "inline": pg_notify inside each transaction (simplest, but every commit
   *   then takes Postgres's global notify-queue lock, serializing all commits).
   */
  notify?: "batched" | "inline";
  notifyIntervalMs?: number;
}

export class Store {
  private readonly notifyMode: "batched" | "inline";
  private readonly pendingNotify = new Map<string, { runId: string; seq: number; type: string }>();
  private notifyTimer: NodeJS.Timeout | null = null;
  private readonly notifyIntervalMs: number;

  constructor(
    public readonly pool: Pool,
    opts: StoreOptions = {},
  ) {
    this.notifyMode = opts.notify ?? "batched";
    this.notifyIntervalMs = opts.notifyIntervalMs ?? 50;
  }

  /** Queue a live-update notification; sent after commit, coalesced per run. */
  private queueNotify(e: { runId: string; seq: number; type: string }): void {
    const prev = this.pendingNotify.get(e.runId);
    if (!prev || e.seq > prev.seq) this.pendingNotify.set(e.runId, e);
    if (!this.notifyTimer) {
      this.notifyTimer = setTimeout(() => void this.flushNotifications(), this.notifyIntervalMs);
      this.notifyTimer.unref();
    }
  }

  /**
   * Send queued notifications in one statement (one commit, one notify-lock
   * acquisition for the whole batch). Notifications only say "run X has new
   * events": readers always query run_events by seq, so coalescing is safe and
   * a lost notification only delays an update until the reader's next poll.
   */
  async flushNotifications(): Promise<void> {
    if (this.notifyTimer) clearTimeout(this.notifyTimer);
    this.notifyTimer = null;
    if (this.pendingNotify.size === 0) return;
    const batch = [...this.pendingNotify.values()].map((e) => JSON.stringify(e));
    this.pendingNotify.clear();
    await this.pool.query(`SELECT pg_notify('run_events', x) FROM unnest($1::text[]) AS x`, [batch]).catch(() => {});
  }

  /**
   * Claim one runnable run with a lease. FOR UPDATE SKIP LOCKED lets many
   * workers poll concurrently without blocking on each other's rows.
   * With `queues`, only runs on those queues are claimed (a worker only takes
   * runs whose agents and tools it has); without it, any queue.
   */
  async claimRun(workerId: string, leaseMs: number, runId?: string, queues?: string[]): Promise<RunRow | null> {
    const { rows } = await this.pool.query<RunRow>(
      `UPDATE runs
          SET lease_owner = $1,
              lease_expires_at = now() + ($2::int * interval '1 millisecond'),
              status = 'running',
              attempt = attempt + 1,
              updated_at = now()
        WHERE id = (
          SELECT id FROM runs
           WHERE ($3::uuid IS NULL OR id = $3::uuid)
             AND ($4::text[] IS NULL OR queue = ANY($4::text[]))
             AND (
                   (status IN ('queued', 'sleeping') AND (next_wake_at IS NULL OR next_wake_at <= now()))
                OR (status = 'waiting_approval' AND next_wake_at <= now())
                OR (status = 'running' AND lease_expires_at < now())
             )
           ORDER BY created_at
           FOR UPDATE SKIP LOCKED
           LIMIT 1
        )
        RETURNING *`,
      [workerId, leaseMs, runId ?? null, queues ?? null],
    );
    return rows[0] ?? null;
  }

  /** Heartbeat. Returns false if the lease was lost. */
  async renewLease(runId: string, workerId: string, leaseMs: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE runs SET lease_expires_at = now() + ($3::int * interval '1 millisecond')
        WHERE id = $1 AND lease_owner = $2 AND status = 'running'`,
      [runId, workerId, leaseMs],
    );
    return rowCount === 1;
  }

  /** Run fn inside a transaction that first locks the run row and checks we still own it. */
  async fenced<T>(
    runId: string,
    workerId: string,
    fn: (c: Client, run: { cancel_requested: boolean }) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<{ cancel_requested: boolean }>(
        `SELECT cancel_requested FROM runs WHERE id = $1 AND lease_owner = $2 FOR UPDATE`,
        [runId, workerId],
      );
      if (rows.length === 0) throw new LeaseLostError(runId);
      const result = await fn(client, rows[0]!);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Append to the run's event log. Caller must hold the run row lock (see fenced()). */
  async appendEvent(c: Client, runId: string, type: string, payload: unknown = {}): Promise<number> {
    const { rows } = await c.query<{ seq: number }>(
      `INSERT INTO run_events (run_id, seq, type, payload)
       SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3::jsonb FROM run_events WHERE run_id = $1
       RETURNING seq`,
      [runId, type, j(payload)],
    );
    const seq = rows[0]!.seq;
    // Live updates: LISTEN/NOTIFY carries only ids (payload limit is 8KB).
    if (this.notifyMode === "inline") {
      await c.query(`SELECT pg_notify('run_events', $1)`, [JSON.stringify({ runId, seq, type })]);
    } else {
      this.queueNotify({ runId, seq, type });
    }
    return seq;
  }

  /** Append an event to a run without holding its lease (API side: approvals, cancel). */
  async appendEventUnfenced(runId: string, type: string, payload: unknown = {}): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT 1 FROM runs WHERE id = $1 FOR UPDATE`, [runId]);
      await this.appendEvent(client, runId, type, payload);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async getStep(runId: string, seq: number): Promise<StepRow | null> {
    const { rows } = await this.pool.query<StepRow>(`SELECT * FROM steps WHERE run_id = $1 AND seq = $2`, [
      runId,
      seq,
    ]);
    return rows[0] ?? null;
  }

  async loadSteps(runId: string): Promise<Map<number, StepRow>> {
    const { rows } = await this.pool.query<StepRow>(`SELECT * FROM steps WHERE run_id = $1 ORDER BY seq`, [runId]);
    return new Map(rows.map((r) => [r.seq, r]));
  }

  /** Mark a step as started (or as a new attempt of a step that was interrupted or retried). */
  async startStep(
    runId: string,
    workerId: string,
    s: { seq: number; name: string; type: string; input: unknown; idempotencyKey: string },
  ): Promise<{ step: StepRow; cancelRequested: boolean }> {
    return this.fenced(runId, workerId, async (c, run) => {
      // Cancellation takes effect at a step boundary: never start a new step on a cancelled run.
      if (run.cancel_requested) throw new CancelledError(runId);
      const { rows } = await c.query<StepRow>(
        `INSERT INTO steps (run_id, seq, name, type, status, attempt, idempotency_key, input, started_at)
         VALUES ($1, $2, $3, $4, 'running', 1, $5, $6::jsonb, now())
         ON CONFLICT (run_id, seq) DO UPDATE
            SET status = 'running', attempt = steps.attempt + 1, error = NULL, started_at = now(), finished_at = NULL
         RETURNING *`,
        [runId, s.seq, s.name, s.type, s.idempotencyKey, j(s.input)],
      );
      const step = rows[0]!;
      await this.appendEvent(c, runId, "step_started", { seq: s.seq, name: s.name, type: s.type, attempt: step.attempt });
      return { step, cancelRequested: run.cancel_requested };
    });
  }

  /** Save the output and the step_completed event in one transaction. */
  async completeStep(runId: string, workerId: string, seq: number, output: unknown): Promise<void> {
    await this.fenced(runId, workerId, async (c) => {
      await c.query(
        `UPDATE steps SET status = 'completed', output = $3::jsonb, error = NULL, finished_at = now()
          WHERE run_id = $1 AND seq = $2`,
        [runId, seq, j(output)],
      );
      await this.appendEvent(c, runId, "step_completed", { seq });
    });
  }

  async failStepAttempt(
    runId: string,
    workerId: string,
    seq: number,
    error: unknown,
    final: boolean,
    retryInMs?: number,
  ): Promise<void> {
    await this.fenced(runId, workerId, async (c) => {
      await c.query(
        `UPDATE steps SET status = $3, error = $4::jsonb, finished_at = now() WHERE run_id = $1 AND seq = $2`,
        [runId, seq, final ? "failed" : "running", j(error)],
      );
      await this.appendEvent(c, runId, final ? "step_failed" : "step_retrying", { seq, error, retryInMs });
    });
  }

  /** Record a step that parks the run (sleep / approval). */
  async waitStep(runId: string, workerId: string, seq: number, output: unknown): Promise<void> {
    await this.fenced(runId, workerId, async (c) => {
      await c.query(`UPDATE steps SET status = 'waiting', output = $3::jsonb WHERE run_id = $1 AND seq = $2`, [
        runId,
        seq,
        j(output),
      ]);
    });
  }

  /** Park the run and release the lease so no worker is tied up while it waits. */
  async suspendRun(
    runId: string,
    workerId: string,
    status: "sleeping" | "waiting_approval",
    nextWakeAt: Date | null,
    event: { type: string; payload: unknown },
  ): Promise<void> {
    await this.fenced(runId, workerId, async (c) => {
      await c.query(
        `UPDATE runs SET status = $3, next_wake_at = $4, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
          WHERE id = $1 AND lease_owner = $2`,
        [runId, workerId, status, nextWakeAt],
      );
      await this.appendEvent(c, runId, event.type, event.payload);
    });
  }

  /**
   * Park the run on a human decision, atomically: the step waits, the approvals
   * row is created, the run releases its lease, and approval_requested is logged.
   * next_wake_at = expiresAt lets a worker wake the run to expire the approval.
   */
  async requestApproval(
    runId: string,
    workerId: string,
    seq: number,
    a: { stepId: string; toolName: string; args: unknown; expiresAt: Date | null },
  ): Promise<string> {
    return this.fenced(runId, workerId, async (c) => {
      await c.query(`UPDATE steps SET status = 'waiting' WHERE run_id = $1 AND seq = $2`, [runId, seq]);
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO approvals (run_id, step_id, step_seq, tool_name, args, expires_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT (run_id, step_seq) DO UPDATE SET tool_name = EXCLUDED.tool_name
         RETURNING id`,
        [runId, a.stepId, seq, a.toolName, j(a.args), a.expiresAt],
      );
      await c.query(
        `UPDATE runs SET status = 'waiting_approval', next_wake_at = $3, lease_owner = NULL, lease_expires_at = NULL,
                updated_at = now() WHERE id = $1 AND lease_owner = $2`,
        [runId, workerId, a.expiresAt],
      );
      await this.appendEvent(c, runId, "approval_requested", {
        seq,
        approvalId: rows[0]!.id,
        toolName: a.toolName,
        args: a.args,
        expiresAt: a.expiresAt,
      });
      return rows[0]!.id;
    });
  }

  async getApprovalBySeq(runId: string, seq: number): Promise<ApprovalRow | null> {
    const { rows } = await this.pool.query<ApprovalRow>(`SELECT * FROM approvals WHERE run_id = $1 AND step_seq = $2`, [
      runId,
      seq,
    ]);
    return rows[0] ?? null;
  }

  /** Mark a pending approval expired (worker side, holding the lease). */
  async expireApproval(runId: string, workerId: string, approvalId: string): Promise<void> {
    await this.fenced(runId, workerId, async (c) => {
      const { rowCount } = await c.query(
        `UPDATE approvals SET status = 'expired', decided_at = now(), decided_by = 'system' WHERE id = $1 AND status = 'pending'`,
        [approvalId],
      );
      if (rowCount) await this.appendEvent(c, runId, "approval_expired", { approvalId });
    });
  }

  /**
   * Record a human decision and put the run back in the queue. Returns null if
   * the approval does not exist; { ok: false } if it was already decided.
   */
  async decideApproval(
    approvalId: string,
    d: { decision: "approve" | "reject"; args?: unknown; reason?: string; by: string },
  ): Promise<{ ok: boolean; runId: string; status: string; queue: string } | null> {
    const { rows } = await this.pool.query<{ run_id: string }>(`SELECT run_id FROM approvals WHERE id = $1`, [approvalId]);
    if (!rows[0]) return null;
    const runId = rows[0].run_id;
    return this.locked(runId, async (c, run) => {
      const status = d.decision === "approve" ? "approved" : "rejected";
      const upd = await c.query<{ status: string }>(
        `UPDATE approvals SET status = $2, edited_args = $3::jsonb, reason = $4, decided_by = $5, decided_at = now()
          WHERE id = $1 AND status = 'pending' AND (expires_at IS NULL OR expires_at > now())
          RETURNING status`,
        [approvalId, status, d.args === undefined ? null : j(d.args), d.reason ?? null, d.by],
      );
      if (upd.rowCount === 0) {
        const cur = await c.query<{ status: string }>(`SELECT status FROM approvals WHERE id = $1`, [approvalId]);
        return { ok: false, runId, status: cur.rows[0]!.status, queue: run.queue };
      }
      if (run.status === "waiting_approval") {
        await c.query(`UPDATE runs SET status = 'queued', next_wake_at = NULL, updated_at = now() WHERE id = $1`, [runId]);
      }
      await this.appendEvent(c, runId, d.decision === "approve" ? "approval_granted" : "approval_rejected", {
        approvalId,
        by: d.by,
        reason: d.reason ?? null,
        editedArgs: d.args ?? null,
      });
      return { ok: true, runId, status, queue: run.queue };
    }) as Promise<{ ok: boolean; runId: string; status: string; queue: string }>;
  }

  async finishRun(
    runId: string,
    workerId: string,
    status: "completed" | "failed" | "cancelled",
    result: { output?: unknown; error?: unknown },
  ): Promise<void> {
    await this.fenced(runId, workerId, async (c) => {
      await c.query(
        `UPDATE runs SET status = $3, output = $4::jsonb, error = $5::jsonb, lease_owner = NULL,
                lease_expires_at = NULL, next_wake_at = NULL, finished_at = now(), updated_at = now()
          WHERE id = $1 AND lease_owner = $2`,
        [runId, workerId, status, j(result.output), j(result.error)],
      );
      await this.appendEvent(c, runId, `run_${status}`, status === "completed" ? {} : { error: result.error });
    });
  }

  /** Create a run (used by tests, the API and the CLI). */
  async createRun(r: {
    projectId: string;
    workflow: string;
    input?: unknown;
    agentId?: string | null;
    agentVersion?: number | null;
    idempotencyKey?: string | null;
    /** Worker queue; agent runs should pass the agent's queue. Default "default". */
    queue?: string;
  }): Promise<RunRow> {
    const queue = assertQueueName(r.queue ?? DEFAULT_QUEUE);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<RunRow>(
        `INSERT INTO runs (project_id, workflow, input, agent_id, agent_version, idempotency_key, queue)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING *`,
        [r.projectId, r.workflow, j(r.input ?? {}), r.agentId ?? null, r.agentVersion ?? null, r.idempotencyKey ?? null, queue],
      );
      let run = rows[0];
      if (!run) {
        // Same idempotency key: return the run that already exists instead of starting another.
        await client.query("ROLLBACK");
        const existing = await this.pool.query<RunRow>(`SELECT * FROM runs WHERE idempotency_key = $1`, [
          r.idempotencyKey,
        ]);
        return existing.rows[0]!;
      }
      await this.appendEvent(client, run.id, "run_created", { workflow: r.workflow, queue });
      await client.query("COMMIT");
      return run;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Exactly-once effect for work we own. The key is inserted into processed_keys
   * in the same transaction as the effect itself, so:
   *  - a retry after the effect committed sees the key and returns the stored result;
   *  - a crash before commit rolls back both the key and the effect.
   * For external APIs, pass the key to the provider instead (Stripe/Resend
   * Idempotency-Key header): the engine is at-least-once, keys make effects exactly-once.
   */
  async exactlyOnce<T>(key: string, scope: string, fn: (c: Client) => Promise<T>): Promise<{ result: T; duplicate: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        `INSERT INTO processed_keys (key, scope) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key`,
        [key, scope],
      );
      if (ins.rowCount === 0) {
        const { rows } = await client.query<{ result: T }>(`SELECT result FROM processed_keys WHERE key = $1`, [key]);
        await client.query("COMMIT");
        return { result: rows[0]!.result, duplicate: true };
      }
      const result = await fn(client);
      await client.query(`UPDATE processed_keys SET result = $2::jsonb WHERE key = $1`, [key, j(result)]);
      await client.query("COMMIT");
      return { result, duplicate: false };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Run fn in a transaction holding the run row lock, without needing the lease (API side). */
  async locked<T>(runId: string, fn: (c: Client, run: RunRow) => Promise<T>): Promise<T | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<RunRow>(`SELECT * FROM runs WHERE id = $1 FOR UPDATE`, [runId]);
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return null;
      }
      const result = await fn(client, rows[0]);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Cancel a run. Parked runs (queued, sleeping, waiting for approval) are
   * cancelled at once. A running run is flagged and stops at its next step boundary.
   */
  async requestCancel(runId: string, by = "api"): Promise<{ status: string } | null> {
    return this.locked(runId, async (c, run) => {
      if (["completed", "failed", "cancelled"].includes(run.status)) return { status: run.status };
      if (run.status === "running") {
        await c.query(`UPDATE runs SET cancel_requested = true, updated_at = now() WHERE id = $1`, [runId]);
        await this.appendEvent(c, runId, "cancel_requested", { by });
        return { status: "cancelling" };
      }
      await c.query(
        `UPDATE runs SET status = 'cancelled', cancel_requested = true, lease_owner = NULL, lease_expires_at = NULL,
                next_wake_at = NULL, finished_at = now(), updated_at = now() WHERE id = $1`,
        [runId],
      );
      await c.query(`UPDATE approvals SET status = 'expired', reason = 'run cancelled' WHERE run_id = $1 AND status = 'pending'`, [
        runId,
      ]);
      await this.appendEvent(c, runId, "run_cancelled", { by });
      return { status: "cancelled" };
    });
  }

  /**
   * Retry a failed run from its failed step. Completed steps stay and will replay
   * from history; the failed step gets a fresh attempt budget.
   */
  async retryRun(runId: string, by = "api"): Promise<{ status: string; queue: string } | null> {
    return this.locked(runId, async (c, run) => {
      if (run.status !== "failed") return { status: run.status, queue: run.queue };
      const { rows } = await c.query<{ seq: number }>(
        `UPDATE steps SET status = 'running', attempt = 0, error = NULL, finished_at = NULL
          WHERE run_id = $1 AND status = 'failed' RETURNING seq`,
        [runId],
      );
      await c.query(
        `UPDATE runs SET status = 'queued', error = NULL, output = NULL, finished_at = NULL, cancel_requested = false,
                next_wake_at = NULL, updated_at = now() WHERE id = $1`,
        [runId],
      );
      await this.appendEvent(c, runId, "run_retried", { by, fromSeq: rows.map((r) => r.seq) });
      return { status: "queued", queue: run.queue };
    });
  }

  async getRun(runId: string): Promise<RunRow | null> {
    const { rows } = await this.pool.query<RunRow>(`SELECT * FROM runs WHERE id = $1`, [runId]);
    return rows[0] ?? null;
  }

  async ensureProject(id: string, name = "default"): Promise<void> {
    await this.pool.query(
      `INSERT INTO projects (id, name, api_key_hash) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [id, name, `unset-${id}`],
    );
  }
}
