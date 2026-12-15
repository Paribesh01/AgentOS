export interface RetryPolicy {
  /** Total attempts including the first. Default 3. */
  maxAttempts: number;
  /** Base delay for exponential backoff. Default 500ms. */
  baseMs: number;
  /** Cap on a single backoff delay. Default 30s. */
  maxMs: number;
  /** Per-attempt timeout, enforced with AbortController. Default: none. */
  timeoutMs?: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, baseMs: 500, maxMs: 30_000 };

/** Never retried: bad input, 4xx, programming errors you mark explicitly. */
export class FatalError extends Error {
  readonly retryable = false;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FatalError";
  }
}

/** Always retried (until maxAttempts). */
export class RetryableError extends Error {
  readonly retryable = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RetryableError";
  }
}

export class StepTimeoutError extends Error {
  readonly retryable = true;
  constructor(ms: number) {
    super(`step timed out after ${ms}ms`);
    this.name = "StepTimeoutError";
  }
}

/** The step exhausted its attempts or hit a fatal error. Fails the run unless the workflow catches it. */
export class StepFailedError extends Error {
  constructor(
    readonly stepName: string,
    readonly attempts: number,
    readonly cause: unknown,
  ) {
    super(`step "${stepName}" failed after ${attempts} attempt(s): ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "StepFailedError";
  }
}

const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
]);

/**
 * Retryable: timeouts, 408, 409, 429, 5xx, network errors, and unknown errors.
 * Fatal: other 4xx, anything marked retryable=false (FatalError).
 */
export function isRetryable(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  const e = err as Error & { retryable?: boolean; status?: number; statusCode?: number; code?: string };
  if (typeof e.retryable === "boolean") return e.retryable;
  if (e.name === "AbortError" || e.name === "TimeoutError") return true;
  const status = e.status ?? e.statusCode;
  if (typeof status === "number") {
    if (status === 408 || status === 409 || status === 429 || status >= 500) return true;
    if (status >= 400) return false;
  }
  if (e.code && RETRYABLE_CODES.has(e.code)) return true;
  if (e.name === "TypeError" || e.name === "SyntaxError" || e.name === "ReferenceError") return false;
  return true;
}

/** Exponential backoff with jitter: base * 2^(attempt-1) + random(0, base), capped at maxMs. */
export function backoffMs(attempt: number, policy: Pick<RetryPolicy, "baseMs" | "maxMs">): number {
  const exp = policy.baseMs * 2 ** Math.max(0, attempt - 1);
  return Math.min(policy.maxMs, exp + Math.random() * policy.baseMs);
}

/** Run fn with a per-attempt timeout. The signal passed to fn aborts on timeout or on parent abort. */
export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs: number | undefined,
  parent: AbortSignal,
): Promise<T> {
  if (!timeoutMs) return await fn(parent);
  const ctrl = new AbortController();
  const signal = AbortSignal.any([parent, ctrl.signal]);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new StepTimeoutError(timeoutMs);
      ctrl.abort(err);
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => fn(signal)), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(t);
      reject(signal.reason);
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
