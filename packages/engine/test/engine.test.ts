import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { Pool } from "@agentos/db";
import { FatalError, LeaseLostError, Store, Worker, defineWorkflow, type Workflow } from "../src/index.js";
import { PROJECT_ID, quietLogger, startDb, waitFor } from "./helpers.js";

let container: StartedPostgreSqlContainer;
let pool: Pool;
let store: Store;

beforeAll(async () => {
  ({ container, pool, store } = await startDb());
});
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

function worker(workflows: Workflow[], id = "w-test") {
  return new Worker({ store, workflows, workerId: id, leaseMs: 2000, heartbeatMs: 500, pollMs: 50, logger: quietLogger });
}

async function runToEnd(workflows: Workflow[], workflow: string, input: unknown = {}) {
  const w = worker(workflows);
  const run = await store.createRun({ projectId: PROJECT_ID, workflow, input });
  w.start();
  try {
    return await waitFor(async () => {
      const r = await store.getRun(run.id);
      return r && ["completed", "failed", "cancelled"].includes(r.status) ? r : null;
    });
  } finally {
    await w.stop();
  }
}

describe("durable execution", () => {
  it("replays completed steps instead of re-running them", async () => {
    const calls: number[] = [];
    let crash = true;
    const wf = defineWorkflow("replay", async (ctx) => {
      for (let i = 1; i <= 3; i++) {
        await ctx.step(`s${i}`, () => {
          calls.push(i);
          if (i === 3 && crash) {
            crash = false;
            throw new FatalError("boom");
          }
          return i * 10;
        });
      }
      return "ok";
    });
    const failed = await runToEnd([wf], "replay");
    expect(failed.status).toBe("failed");
    await store.retryRun(failed.id);
    const w = worker([wf]);
    w.start();
    const done = await waitFor(async () => ((await store.getRun(failed.id))?.status === "completed" ? true : null));
    await w.stop();
    expect(done).toBe(true);
    // steps 1 and 2 ran once; step 3 ran twice (fatal, then after retry)
    expect(calls).toEqual([1, 2, 3, 3]);
  });

  it("retries retryable errors with backoff and records attempts", async () => {
    let n = 0;
    const wf = defineWorkflow("flaky", async (ctx) => {
      ctx.retryPolicy = { maxAttempts: 4, baseMs: 10, maxMs: 50 };
      return ctx.step("flaky", () => {
        n++;
        if (n < 3) throw Object.assign(new Error("upstream 503"), { status: 503 });
        return "finally";
      });
    });
    const run = await runToEnd([wf], "flaky");
    expect(run.status).toBe("completed");
    expect(run.output).toBe("finally");
    const steps = await store.loadSteps(run.id);
    expect(steps.get(1)!.attempt).toBe(3);
  });

  it("fails fast on fatal errors", async () => {
    let n = 0;
    const wf = defineWorkflow("fatal", async (ctx) =>
      ctx.step("bad", () => {
        n++;
        throw Object.assign(new Error("bad request"), { status: 400 });
      }),
    );
    const run = await runToEnd([wf], "fatal");
    expect(run.status).toBe("failed");
    expect(n).toBe(1);
  });

  it("enforces step timeouts", async () => {
    const wf = defineWorkflow("slow", async (ctx) =>
      ctx.step("slow", () => new Promise((r) => setTimeout(r, 5000)), { retry: { timeoutMs: 50, maxAttempts: 2, baseMs: 10 } }),
    );
    const run = await runToEnd([wf], "slow");
    expect(run.status).toBe("failed");
    expect(JSON.stringify(run.error)).toContain("timed out");
  });

  it("durable sleep parks the run and resumes it", async () => {
    const wf = defineWorkflow("sleepy", async (ctx) => {
      await ctx.step("before", () => 1);
      await ctx.sleep("nap", 300);
      return ctx.step("after", () => 2);
    });
    const run = await runToEnd([wf], "sleepy");
    expect(run.status).toBe("completed");
    const { rows } = await pool.query(`SELECT type FROM run_events WHERE run_id = $1 ORDER BY seq`, [run.id]);
    expect(rows.map((r) => r.type)).toContain("run_sleeping");
  });

  it("detects non-deterministic workflow code", async () => {
    let flip = false;
    const wf = defineWorkflow("nondet", async (ctx) => {
      await ctx.step(flip ? "b" : "a", () => 1);
      flip = true;
      throw new FatalError("stop");
    });
    const first = await runToEnd([wf], "nondet");
    expect(first.status).toBe("failed");
    // On retry the code asks for step "b" where history recorded "a".
    await store.retryRun(first.id);
    const w = worker([wf]);
    w.start();
    const r = await waitFor(async () => {
      const x = await store.getRun(first.id);
      return x?.status === "failed" ? x : null;
    });
    await w.stop();
    expect(r.error.name).toBe("NonDeterminismError");
  });
});

describe("cancel", () => {
  it("stops a running run at the next step boundary", async () => {
    const executed: number[] = [];
    const wf = defineWorkflow("long", async (ctx) => {
      for (let i = 1; i <= 20; i++) {
        await ctx.step(`s${i}`, async () => {
          executed.push(i);
          await new Promise((r) => setTimeout(r, 50));
        });
      }
    });
    const run = await store.createRun({ projectId: PROJECT_ID, workflow: "long" });
    const w = worker([wf]);
    w.start();
    await waitFor(async () => executed.length >= 3);
    await store.requestCancel(run.id);
    const r = await waitFor(async () => {
      const x = await store.getRun(run.id);
      return x?.status === "cancelled" ? x : null;
    });
    await w.stop();
    expect(r.status).toBe("cancelled");
    expect(executed.length).toBeLessThan(20);
  });

  it("cancels a queued run immediately", async () => {
    const run = await store.createRun({ projectId: PROJECT_ID, workflow: "never-registered" });
    expect(await store.requestCancel(run.id)).toEqual({ status: "cancelled" });
  });
});

describe("leases and fencing", () => {
  it("a worker that lost its lease cannot write", async () => {
    const run = await store.createRun({ projectId: PROJECT_ID, workflow: "fence" });
    const a = await store.claimRun("worker-A", 60_000, run.id);
    expect(a?.lease_owner).toBe("worker-A");
    // nobody else can claim while the lease is valid
    expect(await store.claimRun("worker-B", 60_000, run.id)).toBeNull();
    // A stalls (GC pause, network partition) and its lease expires
    await pool.query(`UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [run.id]);
    const b = await store.claimRun("worker-B", 60_000, run.id);
    expect(b?.lease_owner).toBe("worker-B");
    await expect(
      store.startStep(run.id, "worker-A", { seq: 1, name: "x", type: "step", input: null, idempotencyKey: `${run.id}:1` }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(await store.renewLease(run.id, "worker-A", 1000)).toBe(false);
    expect(await store.renewLease(run.id, "worker-B", 1000)).toBe(true);
  });

  it("concurrent claimers never get the same run (SKIP LOCKED)", async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) ids.add((await store.createRun({ projectId: PROJECT_ID, workflow: "claimtest" })).id);
    const claims = await Promise.all(Array.from({ length: 40 }, (_, i) => store.claimRun(`claimer-${i}`, 60_000)));
    const got = claims.filter((c) => c && ids.has(c.id)).map((c) => c!.id);
    expect(new Set(got).size).toBe(got.length);
    await pool.query(`UPDATE runs SET status = 'cancelled' WHERE workflow = 'claimtest'`);
  });
});

describe("idempotency", () => {
  it("exactlyOnce applies an effect once per key", async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS effects_once (id serial primary key, k text)`);
    const effect = (c: any) => c.query(`INSERT INTO effects_once (k) VALUES ('k1') RETURNING id`).then((r: any) => r.rows[0].id);
    const first = await store.exactlyOnce("k1", "test", effect);
    const second = await store.exactlyOnce("k1", "test", effect);
    expect(second.duplicate).toBe(true);
    expect(second.result).toBe(first.result);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM effects_once`);
    expect(rows[0].n).toBe(1);
  });

  it("start-run idempotency key returns the existing run", async () => {
    const a = await store.createRun({ projectId: PROJECT_ID, workflow: "x", idempotencyKey: "click-1" });
    const b = await store.createRun({ projectId: PROJECT_ID, workflow: "x", idempotencyKey: "click-1" });
    expect(b.id).toBe(a.id);
    await store.requestCancel(a.id);
  });
});

describe("queues", () => {
  it("a worker only claims runs on the queues it listens to", async () => {
    const wf = defineWorkflow("queued-work", async (ctx) => ctx.step("only", () => ctx.run.queue));
    const onDefault = await store.createRun({ projectId: PROJECT_ID, workflow: "queued-work" });
    const onSupport = await store.createRun({ projectId: PROJECT_ID, workflow: "queued-work", queue: "support" });
    expect(onDefault.queue).toBe("default");
    expect(onSupport.queue).toBe("support");

    const stock = new Worker({ store, workflows: [wf], workerId: "w-stock", leaseMs: 2000, heartbeatMs: 500, pollMs: 50, logger: quietLogger });
    stock.start();
    await waitFor(async () => ((await store.getRun(onDefault.id))?.status === "completed" ? true : null));
    await new Promise((r) => setTimeout(r, 300));
    await stock.stop();
    expect((await store.getRun(onSupport.id))?.status).toBe("queued");

    const support = new Worker({
      store,
      workflows: [wf],
      queues: ["support"],
      workerId: "w-support",
      leaseMs: 2000,
      heartbeatMs: 500,
      pollMs: 50,
      logger: quietLogger,
    });
    support.start();
    const done = await waitFor(async () => {
      const r = await store.getRun(onSupport.id);
      return r?.status === "completed" ? r : null;
    });
    await support.stop();
    expect(done.output).toBe("support");
  });

  it("rejects invalid queue names", async () => {
    await expect(store.createRun({ projectId: PROJECT_ID, workflow: "x", queue: "bad queue!" })).rejects.toThrow(/queue name/);
  });
});
