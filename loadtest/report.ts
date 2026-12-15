// Usage: tsx --env-file=.env loadtest/report.ts [since ISO timestamp]
// Reads the outcome of a load test straight from Postgres.
import { createPool } from "@agentos/db";

const since = process.argv[2] ?? new Date(Date.now() - 3600_000).toISOString();
const pool = createPool();
const q = async <T>(sql: string) => (await pool.query(sql, [since])).rows as T[];

const [runs] = await q<{ total: number; completed: number; other: number; first: Date; last: Date }>(`
  SELECT count(*)::int AS total,
         count(*) FILTER (WHERE status = 'completed')::int AS completed,
         count(*) FILTER (WHERE status <> 'completed')::int AS other,
         min(created_at) AS first, max(finished_at) AS last
    FROM runs WHERE workflow = 'bench' AND created_at >= $1`);
const [steps] = await q<{ p50: number; p95: number; p99: number; n: number; retried: number }>(`
  SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95,
         percentile_cont(0.99) WITHIN GROUP (ORDER BY ms) AS p99,
         count(*)::int AS n, count(*) FILTER (WHERE attempt > 1)::int AS retried
    FROM (SELECT EXTRACT(EPOCH FROM s.finished_at - s.started_at) * 1000 AS ms, s.attempt
            FROM steps s JOIN runs r ON r.id = s.run_id
           WHERE r.workflow = 'bench' AND r.created_at >= $1 AND s.status = 'completed') x`);
// Step overhead: gap between one step finishing and the next one starting (engine + DB cost).
const [gap] = await q<{ p50: number; p95: number }>(`
  SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95
    FROM (SELECT EXTRACT(EPOCH FROM b.started_at - a.finished_at) * 1000 AS ms
            FROM steps a JOIN steps b ON b.run_id = a.run_id AND b.seq = a.seq + 1 AND b.attempt = 1 AND a.attempt = 1
            JOIN runs r ON r.id = a.run_id WHERE r.workflow = 'bench' AND r.created_at >= $1) x`);
const [wait] = await q<{ p50: number; p95: number }>(`
  SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95
    FROM (SELECT EXTRACT(EPOCH FROM min(s.started_at) - r.created_at) * 1000 AS ms
            FROM runs r JOIN steps s ON s.run_id = r.id WHERE r.workflow = 'bench' AND r.created_at >= $1 GROUP BY r.id) x`);
const [dupes] = await q<{ effects: number; ledger: number; missing: number }>(`
  SELECT count(*)::int AS effects,
         count(k.key)::int AS ledger,
         count(*) FILTER (WHERE k.key IS NULL)::int AS missing
    FROM steps s JOIN runs r ON r.id = s.run_id
    LEFT JOIN processed_keys k ON k.key = s.idempotency_key
   WHERE r.workflow = 'bench' AND r.created_at >= $1 AND s.type = 'effect'`);

const minutes = (new Date(runs!.last).getTime() - new Date(runs!.first).getTime()) / 60_000;
const r1 = (n: number | null) => (n == null ? null : Math.round(n * 10) / 10);
console.log(
  JSON.stringify(
    {
      runs: runs!.total,
      completed: runs!.completed,
      lostOrUnfinished: runs!.other,
      wallClockSeconds: Math.round(minutes * 60),
      runsPerMinute: Math.round(runs!.completed / minutes),
      stepLatencyMs: { p50: r1(steps!.p50), p95: r1(steps!.p95), p99: r1(steps!.p99) },
      stepOverheadMs: { p50: r1(gap!.p50), p95: r1(gap!.p95) },
      queueWaitMs: { p50: r1(wait!.p50), p95: r1(wait!.p95) },
      stepsReExecutedAfterCrash: steps!.retried,
      effectSteps: dupes!.effects,
      effectsInLedger: dupes!.ledger,
      // processed_keys is keyed by idempotency key, so a second application is impossible to record;
      // a step whose effect is missing from the ledger would be the failure mode.
      effectsMissing: dupes!.missing,
    },
    null,
    2,
  ),
);
await pool.end();
