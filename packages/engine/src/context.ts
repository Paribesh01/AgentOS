import { randomUUID } from "node:crypto";
import { LeaseLostError, NonDeterminismError, SuspendSignal, serializeError } from "./errors.js";
import type { Store } from "./store.js";
import type { Logger, RunRow, StepRow } from "./types.js";

export interface StepOptions {
  /** Step type, shown in the timeline (llm, tool, sleep, value, ...). */
  type?: string;
  /** Input recorded for tracing. Not used for replay matching. */
  input?: unknown;
}

export interface StepInfo {
  runId: string;
  seq: number;
  attempt: number;
  /** run_id + seq. Stable across retries and replays: pass it to side-effecting APIs. */
  idempotencyKey: string;
  signal: AbortSignal;
}

/**
 * The handle a workflow uses for every side effect.
 *
 * Replay rule: before running step #seq the engine looks it up in the steps
 * table. If it already completed, the saved output is returned and fn is NOT
 * called. That is why code between steps must be deterministic.
 */
export class StepContext {
  private seq = 0;

  constructor(
    readonly run: RunRow,
    private readonly store: Store,
    private readonly workerId: string,
    private readonly history: Map<number, StepRow>,
    private readonly leaseSignal: AbortSignal,
    readonly log: Logger,
  ) {}

  get runId(): string {
    return this.run.id;
  }

  /** Has this step already been recorded (we are still replaying history)? */
  get replaying(): boolean {
    return this.history.has(this.seq + 1) && this.history.get(this.seq + 1)!.status === "completed";
  }

  protected nextSeq(): number {
    return ++this.seq;
  }

  protected recorded(seq: number, name: string): StepRow | undefined {
    const rec = this.history.get(seq);
    if (rec && rec.name !== name) throw new NonDeterminismError(seq, rec.name, name);
    return rec;
  }

  protected assertLease(): void {
    if (this.leaseSignal.aborted) throw new LeaseLostError(this.run.id);
  }

  async step<T>(name: string, fn: (info: StepInfo) => Promise<T> | T, opts: StepOptions = {}): Promise<T> {
    const seq = this.nextSeq();
    const rec = this.recorded(seq, name);
    if (rec?.status === "completed") {
      this.log.debug({ seq, name }, "replayed step from history");
      return rec.output as T;
    }
    this.assertLease();

    const idempotencyKey = `${this.run.id}:${seq}`;
    const { step } = await this.store.startStep(this.run.id, this.workerId, {
      seq,
      name,
      type: opts.type ?? "step",
      input: opts.input,
      idempotencyKey,
    });

    try {
      const output = await fn({
        runId: this.run.id,
        seq,
        attempt: step.attempt,
        idempotencyKey,
        signal: this.leaseSignal,
      });
      await this.store.completeStep(this.run.id, this.workerId, seq, output);
      this.history.set(seq, { ...step, status: "completed", output });
      return output;
    } catch (err) {
      if (err instanceof LeaseLostError) throw err;
      await this.store.failStepAttempt(this.run.id, this.workerId, seq, serializeError(err), true);
      throw err;
    }
  }

  /** Deterministic clock: the first execution records the time, replays return the same value. */
  now(): Promise<number> {
    return this.step("ctx.now", () => Date.now(), { type: "value" });
  }

  /** Deterministic UUID. */
  uuid(): Promise<string> {
    return this.step("ctx.uuid", () => randomUUID(), { type: "value" });
  }

  /**
   * Durable sleep: records a wake-up time, parks the run and releases the lease.
   * The run is picked up again by whichever worker claims it after next_wake_at.
   */
  async sleep(name: string, ms: number): Promise<void> {
    const seq = this.nextSeq();
    const rec = this.recorded(seq, name);
    if (rec?.status === "completed") return;
    this.assertLease();

    let wakeAt: number;
    if (rec?.status === "waiting") {
      wakeAt = (rec.output as { wakeAt: number }).wakeAt;
    } else {
      wakeAt = Date.now() + ms;
      await this.store.startStep(this.run.id, this.workerId, {
        seq,
        name,
        type: "sleep",
        input: { ms },
        idempotencyKey: `${this.run.id}:${seq}`,
      });
      await this.store.waitStep(this.run.id, this.workerId, seq, { wakeAt });
    }

    if (Date.now() >= wakeAt) {
      await this.store.completeStep(this.run.id, this.workerId, seq, { wakeAt });
      return;
    }
    await this.store.suspendRun(this.run.id, this.workerId, "sleeping", new Date(wakeAt), {
      type: "run_sleeping",
      payload: { seq, wakeAt },
    });
    throw new SuspendSignal("sleeping");
  }
}
