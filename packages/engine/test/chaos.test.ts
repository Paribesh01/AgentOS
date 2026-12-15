import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { Pool } from "@agentos/db";
import type { Store } from "../src/index.js";
import { PROJECT_ID, startDb, waitFor } from "./helpers.js";

const RUNS = Number(process.env.CHAOS_RUNS ?? 100);
const WORKERS = 4;
const fixture = fileURLToPath(new URL("./fixtures/chaos-worker.ts", import.meta.url));

let container: StartedPostgreSqlContainer;
let pool: Pool;
let store: Store;
let url: string;
const procs = new Set<ChildProcess>();

function spawnWorker(): ChildProcess {
  const p = fork(fixture, [], {
    execArgv: ["--import", "tsx"],
    env: { ...process.env, DATABASE_URL: url },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  procs.add(p);
  p.on("exit", () => procs.delete(p));
  return p;
}

beforeAll(async () => {
  ({ container, pool, store, url } = await startDb());
  await pool.query(`CREATE TABLE side_effects (id bigserial PRIMARY KEY, run_id uuid, seq int, key text)`);
});

afterAll(async () => {
  for (const p of procs) p.kill("SIGKILL");
  await pool?.end();
  await container?.stop();
});

describe("chaos: random SIGKILL of worker processes", () => {
  it(`completes all ${RUNS} runs with no lost runs and no duplicate side effects`, async () => {
    const runIds: string[] = [];
    for (let i = 0; i < RUNS; i++) runIds.push((await store.createRun({ projectId: PROJECT_ID, workflow: "chaos" })).id);

    for (let i = 0; i < WORKERS; i++) spawnWorker();

    let kills = 0;
    const killer = setInterval(() => {
      const alive = [...procs];
      if (alive.length === 0) return;
      const victim = alive[Math.floor(Math.random() * alive.length)]!;
      victim.kill("SIGKILL");
      kills++;
      spawnWorker();
    }, 400);

    try {
      await waitFor(
        async () => {
          const { rows } = await pool.query(
            `SELECT count(*)::int AS n FROM runs WHERE workflow = 'chaos' AND status = 'completed'`,
          );
          return rows[0].n === RUNS;
        },
        240_000,
        250,
      );
    } finally {
      clearInterval(killer);
    }

    const statuses = await pool.query(`SELECT status, count(*)::int AS n FROM runs WHERE workflow='chaos' GROUP BY 1`);
    const dupes = await pool.query(
      `SELECT run_id, seq, count(*)::int AS n FROM side_effects GROUP BY 1, 2 HAVING count(*) > 1`,
    );
    const total = await pool.query(`SELECT count(*)::int AS n FROM side_effects`);
    const reExecuted = await pool.query(`SELECT count(*)::int AS n FROM steps WHERE attempt > 1`);

    console.log(
      JSON.stringify({ runs: RUNS, kills, statuses: statuses.rows, sideEffects: total.rows[0].n, stepsRetriedAfterCrash: reExecuted.rows[0].n }),
    );
    expect(kills).toBeGreaterThan(0);
    expect(statuses.rows).toEqual([{ status: "completed", n: RUNS }]);
    expect(dupes.rows).toEqual([]);
    expect(total.rows[0].n).toBe(RUNS * 5);
  }, 300_000);
});
