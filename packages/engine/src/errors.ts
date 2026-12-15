/** Thrown inside a workflow to stop executing and park the run (sleep, approval wait). Not a failure. */
export class SuspendSignal extends Error {
  constructor(
    public readonly reason: "sleeping" | "waiting_approval",
    public readonly wakeAt?: number,
  ) {
    super(`run suspended: ${reason}`);
    this.name = "SuspendSignal";
  }
}

/** The worker no longer holds the lease (it expired and someone else claimed the run). */
export class LeaseLostError extends Error {
  constructor(runId: string) {
    super(`lease lost for run ${runId}`);
    this.name = "LeaseLostError";
  }
}

/** Replayed code asked for a different step than the one recorded at this seq. */
export class NonDeterminismError extends Error {
  constructor(seq: number, expected: string, got: string) {
    super(`non-deterministic workflow: step #${seq} was "${expected}" in history but code asked for "${got}"`);
    this.name = "NonDeterminismError";
  }
}

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
  retryable?: boolean;
  [k: string]: unknown;
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof Error) {
    const extra = err as Error & { retryable?: boolean; status?: number; code?: string };
    return {
      name: err.name,
      message: err.message,
      stack: err.stack,
      ...(extra.retryable !== undefined ? { retryable: extra.retryable } : {}),
      ...(extra.status !== undefined ? { status: extra.status } : {}),
      ...(extra.code !== undefined ? { code: extra.code } : {}),
    };
  }
  return { name: "Error", message: String(err) };
}

/** The run was cancelled; raised at the next step boundary. */
export class CancelledError extends Error {
  constructor(runId: string) {
    super(`run ${runId} was cancelled`);
    this.name = "CancelledError";
  }
}
