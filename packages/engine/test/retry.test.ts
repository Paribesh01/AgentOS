import { describe, expect, it } from "vitest";
import { FatalError, RetryableError, StepTimeoutError, backoffMs, isRetryable, withTimeout } from "../src/retry.js";

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

describe("isRetryable", () => {
  it("retries 429, 5xx, timeouts and network errors", () => {
    expect(isRetryable(httpError(429))).toBe(true);
    expect(isRetryable(httpError(503))).toBe(true);
    expect(isRetryable(new StepTimeoutError(10))).toBe(true);
    expect(isRetryable(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    expect(isRetryable(new RetryableError("x"))).toBe(true);
  });
  it("does not retry 4xx, fatal errors or programming errors", () => {
    expect(isRetryable(httpError(400))).toBe(false);
    expect(isRetryable(httpError(404))).toBe(false);
    expect(isRetryable(new FatalError("bad input"))).toBe(false);
    expect(isRetryable(new TypeError("x is not a function"))).toBe(false);
  });
});

describe("backoffMs", () => {
  it("grows exponentially with jitter and is capped", () => {
    const p = { baseMs: 100, maxMs: 1000 };
    for (let i = 0; i < 50; i++) {
      const d1 = backoffMs(1, p);
      const d3 = backoffMs(3, p);
      expect(d1).toBeGreaterThanOrEqual(100);
      expect(d1).toBeLessThan(200);
      expect(d3).toBeGreaterThanOrEqual(400);
      expect(d3).toBeLessThan(500);
      expect(backoffMs(10, p)).toBe(1000);
    }
  });
});

describe("withTimeout", () => {
  it("rejects with StepTimeoutError and aborts the signal", async () => {
    let aborted = false;
    await expect(
      withTimeout(
        (signal) =>
          new Promise((r) => {
            signal.addEventListener("abort", () => (aborted = true));
            setTimeout(r, 500);
          }),
        20,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(StepTimeoutError);
    expect(aborted).toBe(true);
  });
  it("returns the value when fast enough", async () => {
    await expect(withTimeout(() => 42, 100, new AbortController().signal)).resolves.toBe(42);
  });
});
