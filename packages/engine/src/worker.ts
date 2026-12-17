import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { StepContext } from "./context.js";
import { CancelledError, LeaseLostError, SuspendSignal, serializeError } from "./errors.js";
import type { Store } from "./store.js";
import { noopDoorbell, type Doorbell } from "./doorbell.js";
import { inSpan } from "./tracing.js";
import { DEFAULT_QUEUE, assertQueueName, consoleLogger, type Logger, type RunRow, type Workflow } from "./types.js";

export interface WorkerOptions {
  /** Called when a run fails for good (e.g. report to Sentry). */
  onRunFailed?: (run: RunRow, err: unknown) => void;
  store: Store;
  workflows: Workflow[];
  workerId?: string;
  /** Lease length. A dead worker's runs are taken over after this. Default 30s. */
  leaseMs?: number;
  /** Heartbeat interval. Must be well under leaseMs. Default 10s. */
  heartbeatMs?: number;
  /** How often to poll Postgres when idle (the sweeper). Default 1s. */
  pollMs?: number;
  /** Max runs executed concurrently by this worker. Default 5. */
  concurrency?: number;
  logger?: Logger;
  /** Used to schedule wake-ups for sleeping runs. The poll loop is the fallback. */
  doorbell?: Doorbell;
  /** Only claim runs on these queues. Default ["default"]. */
  queues?: string[];
}

export class Worker {
  readonly id: string;
  private readonly store: Store;
  private readonly workflows = new Map<string, Workflow>();
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly pollMs: number;
  private readonly concurrency: number;
  private readonly log: Logger;
  private readonly doorbell: Doorbell;
  private readonly onRunFailed?: (run: RunRow, err: unknown) => void;
  readonly queues: string[];

  private running = false;
  private readonly active = new Map<string, Promise<void>>();
  private wakeUp: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(opts: WorkerOptions) {
    this.id = opts.workerId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.store = opts.store;
    for (const wf of opts.workflows) this.workflows.set(wf.name, wf);
    this.leaseMs = opts.leaseMs ?? 30_000;
    this.heartbeatMs = opts.heartbeatMs ?? 10_000;
    this.pollMs = opts.pollMs ?? 1_000;
    this.concurrency = opts.concurrency ?? 5;
    this.log = opts.logger ?? consoleLogger;
    this.doorbell = opts.doorbell ?? noopDoorbell;
    this.onRunFailed = opts.onRunFailed;
    this.queues = [...new Set(opts.queues?.length ? opts.queues : [DEFAULT_QUEUE])].map(assertQueueName);
  }

  register(wf: Workflow): void {
    this.workflows.set(wf.name, wf);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.log.info({ workerId: this.id, queues: this.queues }, "worker started");
    this.loopPromise = this.loop();
  }

  /** Graceful stop: no new claims, wait for in-flight runs to reach a step boundary and finish. */
  async stop(): Promise<void> {
    this.running = false;
    this.wakeUp?.();
    await this.loopPromise;
    await Promise.allSettled(this.active.values());
    await this.store.flushNotifications();
    this.log.info({ workerId: this.id }, "worker stopped");
  }

  /** Doorbell: something says a run may be ready. Skip the idle wait and try to claim now. */
  wake(): void {
    this.wakeUp?.();
  }

  get activeCount(): number {
    return this.active.size;
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let claimed = false;
      if (this.active.size < this.concurrency) {
        try {
          const run = await this.store.claimRun(this.id, this.leaseMs, undefined, this.queues);
          if (run) {
            claimed = true;
            const p = this.execute(run).finally(() => {
              this.active.delete(run.id);
              this.wakeUp?.();
            });
            this.active.set(run.id, p);
          }
        } catch (err) {
          this.log.error({ err: serializeError(err) }, "claim failed");
        }
      }
      if (!claimed) await this.idle();
    }
  }

  private idle(): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, this.pollMs);
      const self = this;
      function done() {
        clearTimeout(t);
        self.wakeUp = null;
        resolve();
      }
      this.wakeUp = done;
    });
  }

  /** Execute (or replay) one claimed run until it completes, fails or suspends. */
  async execute(run: RunRow): Promise<void> {
    const log = this.log.child?.({ runId: run.id, workflow: run.workflow }) ?? this.log;
    const lease = new AbortController();
    const heartbeat = setInterval(async () => {
      try {
        const ok = await this.store.renewLease(run.id, this.id, this.leaseMs);
        if (!ok) {
          log.warn({}, "lease lost; abandoning run");
          lease.abort(new LeaseLostError(run.id));
        }
      } catch (err) {
        log.error({ err: serializeError(err) }, "heartbeat failed");
      }
    }, this.heartbeatMs);

    try {
      const wf = this.workflows.get(run.workflow);
      if (!wf) {
        await this.store.finishRun(run.id, this.id, "failed", {
          error: { name: "UnknownWorkflow", message: `no workflow registered as "${run.workflow}"` },
        });
        return;
      }
      const history = await this.store.loadSteps(run.id);
      log.info({ replaySteps: [...history.values()].filter((s) => s.status === "completed").length }, "executing run");
      const ctx = new StepContext(run, this.store, this.id, history, lease.signal, log);
      const output = await inSpan(
        `run ${run.workflow}`,
        {
          "agentos.run_id": run.id,
          "agentos.workflow": run.workflow,
          "agentos.worker_id": this.id,
          "agentos.claim": run.attempt,
          "agentos.replayed_steps": [...history.values()].filter((s) => s.status === "completed").length,
        },
        () => wf.run(ctx, run.input),
      );
      await this.store.finishRun(run.id, this.id, "completed", { output });
      log.info({}, "run completed");
    } catch (err) {
      if (err instanceof SuspendSignal) {
        log.info({ reason: err.reason, wakeAt: err.wakeAt }, "run suspended");
        if (err.wakeAt) await this.doorbell.ring(run.id, err.wakeAt - Date.now(), run.queue).catch(() => {});
      } else if (err instanceof CancelledError || (err as { cause?: unknown })?.cause instanceof CancelledError) {
        log.info({}, "run cancelled at step boundary");
        await this.store
          .finishRun(run.id, this.id, "cancelled", { error: serializeError(err) })
          .catch((e) => log.error({ err: serializeError(e) }, "could not mark run cancelled"));
      } else if (err instanceof LeaseLostError) {
        log.warn({}, "lease lost; another worker owns this run now");
      } else {
        log.error({ err: serializeError(err) }, "run failed");
        this.onRunFailed?.(run, err);
        await this.store
          .finishRun(run.id, this.id, "failed", { error: serializeError(err) })
          .catch((e) => log.error({ err: serializeError(e) }, "could not mark run failed"));
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
}
