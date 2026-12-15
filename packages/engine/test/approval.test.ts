import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { Pool } from "@agentos/db";
import { Store, Worker, defineWorkflow } from "../src/index.js";
import { PROJECT_ID, quietLogger, startDb, waitFor } from "./helpers.js";

let container: StartedPostgreSqlContainer;
let pool: Pool;
let store: Store;
const sent: { to: string; key: string }[] = [];

beforeAll(async () => {
  ({ container, pool, store } = await startDb());
  await pool.query(`CREATE TABLE outbox (id serial primary key, to_addr text, key text)`);
});
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

/** A workflow that asks permission before "sending an email" (an exactly-once DB effect). */
const emailer = defineWorkflow("emailer", async (ctx, input: { to: string; timeoutMs?: number }) => {
  const decision = await ctx.waitForApproval("approve-send", {
    toolName: "send_email",
    args: { to: input.to },
    timeoutMs: input.timeoutMs,
  });
  if (decision.status !== "approved") return { sent: false, decision };
  const to = (decision.args as { to?: string } | undefined)?.to ?? input.to;
  await ctx.once("send", async (db, { idempotencyKey }) => {
    sent.push({ to, key: idempotencyKey });
    await db.query(`INSERT INTO outbox (to_addr, key) VALUES ($1, $2)`, [to, idempotencyKey]);
  });
  return { sent: true, to };
});

const newWorker = (id: string) =>
  new Worker({ store, workflows: [emailer], workerId: id, leaseMs: 2000, heartbeatMs: 500, pollMs: 50, logger: quietLogger });

async function status(id: string, want: string) {
  return waitFor(async () => {
    const r = await store.getRun(id);
    return r?.status === want ? r : null;
  });
}

describe("human approval", () => {
  it("parks without a lease, survives restarting every worker, and sends exactly once after approval", async () => {
    const run = await store.createRun({ projectId: PROJECT_ID, workflow: "emailer", input: { to: "a@example.com" } });
    const w1 = newWorker("w1");
    w1.start();
    const parked = await status(run.id, "waiting_approval");
    expect(parked.lease_owner).toBeNull();
    await w1.stop(); // every worker goes away

    const { rows } = await pool.query(`SELECT * FROM approvals WHERE run_id = $1`, [run.id]);
    expect(rows[0].status).toBe("pending");
    expect(rows[0].tool_name).toBe("send_email");

    // ...later, a human approves while no worker is running
    const res = await store.decideApproval(rows[0].id, { decision: "approve", by: "alice" });
    expect(res).toMatchObject({ ok: true, status: "approved" });
    // a double click does not decide twice
    expect(await store.decideApproval(rows[0].id, { decision: "reject", by: "bob" })).toMatchObject({ ok: false });

    const w2 = newWorker("w2");
    w2.start();
    const done = await status(run.id, "completed");
    await w2.stop();
    expect(done.output).toEqual({ sent: true, to: "a@example.com" });
    const out = await pool.query(`SELECT count(*)::int n FROM outbox WHERE to_addr = 'a@example.com'`);
    expect(out.rows[0].n).toBe(1);
    const events = await pool.query(`SELECT type FROM run_events WHERE run_id = $1 ORDER BY seq`, [run.id]);
    expect(events.rows.map((e) => e.type)).toEqual(
      expect.arrayContaining(["approval_requested", "approval_granted", "run_completed"]),
    );
  });

  it("uses edited arguments", async () => {
    const run = await store.createRun({ projectId: PROJECT_ID, workflow: "emailer", input: { to: "wrong@example.com" } });
    const w = newWorker("w3");
    w.start();
    await status(run.id, "waiting_approval");
    const { rows } = await pool.query(`SELECT id FROM approvals WHERE run_id = $1`, [run.id]);
    await store.decideApproval(rows[0].id, { decision: "approve", args: { to: "right@example.com" }, by: "alice" });
    const done = await status(run.id, "completed");
    await w.stop();
    expect(done.output).toEqual({ sent: true, to: "right@example.com" });
  });

  it("passes a rejection and its reason back to the workflow", async () => {
    const run = await store.createRun({ projectId: PROJECT_ID, workflow: "emailer", input: { to: "c@example.com" } });
    const w = newWorker("w4");
    w.start();
    await status(run.id, "waiting_approval");
    const { rows } = await pool.query(`SELECT id FROM approvals WHERE run_id = $1`, [run.id]);
    await store.decideApproval(rows[0].id, { decision: "reject", reason: "wrong recipient", by: "alice" });
    const done = await status(run.id, "completed");
    await w.stop();
    expect(done.output).toMatchObject({ sent: false, decision: { status: "rejected", reason: "wrong recipient" } });
  });

  it("expires an approval nobody decided", async () => {
    const run = await store.createRun({ projectId: PROJECT_ID, workflow: "emailer", input: { to: "d@example.com", timeoutMs: 300 } });
    const w = newWorker("w5");
    w.start();
    const done = await status(run.id, "completed");
    await w.stop();
    expect(done.output).toMatchObject({ sent: false, decision: { status: "expired" } });
    const { rows } = await pool.query(`SELECT status FROM approvals WHERE run_id = $1`, [run.id]);
    expect(rows[0].status).toBe("expired");
  });

  it("cancelling a waiting run expires its pending approval", async () => {
    const run = await store.createRun({ projectId: PROJECT_ID, workflow: "emailer", input: { to: "e@example.com" } });
    const w = newWorker("w6");
    w.start();
    await status(run.id, "waiting_approval");
    await w.stop();
    expect(await store.requestCancel(run.id)).toEqual({ status: "cancelled" });
    const { rows } = await pool.query(`SELECT status FROM approvals WHERE run_id = $1`, [run.id]);
    expect(rows[0].status).toBe("expired");
  });
});
