# Load test: 1,000 runs while workers are killed at random

## What it does

1. `chaos.sh` starts 4 worker processes (concurrency 5 each, 5s lease, 1.5s heartbeat) and every 3 seconds
   sends `SIGKILL` to a random worker and starts a replacement.
2. `start-runs.js` (k6, 20 virtual users) starts 1,000 `bench` runs through `POST /runs`, each with an
   `Idempotency-Key`.
3. The test waits until no `bench` run is unfinished, stops the chaos and runs `report.ts`, which reads
   the result straight from Postgres.

A `bench` run has 5 steps: three 50 ms "work" steps and two exactly-once effects (`ctx.once`) that
commit their idempotency key to `processed_keys` in the same transaction as the effect.

```bash
pnpm db:up && pnpm build
(cd apps/api && pnpm start) &
DURATION=600 ./loadtest/chaos.sh &
docker run --rm -i --add-host=host.docker.internal:host-gateway \
  -e API=http://host.docker.internal:4000 -e KEY=dev-key -e RUNS=1000 \
  grafana/k6 run - < loadtest/start-runs.js
# when every run has finished:
touch /tmp/agentos-chaos/stop
pnpm --filter @agentos/loadtest report <start timestamp>
```

Report fields:

- `stepLatencyMs`: step start to finish, completed steps.
- `stepOverheadMs`: gap between one step finishing and the next starting. This is pure engine + database
  cost, since the workflow does nothing between steps.
- `queueWaitMs`: run created to first step started. It is large by design here: 1,000 runs arrive in
  under 10 seconds and only 20 can execute at once.
- `effectsMissing`: effect steps whose key is not in the ledger. `processed_keys` is keyed by the
  idempotency key, so an effect cannot be recorded twice; a missing key would mean a lost effect.

## Results

MacBook (8 cores), Postgres 16 and Redis 7 in Docker, Node 25. Every run in every test completed:
**0 lost runs, 0 missing or duplicate effects**, with 10–17 workers killed per test.

### Bottleneck: LISTEN/NOTIFY serialized every commit

Sampling `pg_stat_activity` during a load test showed most active sessions waiting on
`Lock:object` at `COMMIT` (147 of ~190 samples). Each step transaction called `pg_notify` for the
dashboard's live updates, and a transaction that has issued NOTIFY takes Postgres's global
notification-queue lock at commit. Every step commit in every worker queued behind that lock.

Fix: step transactions no longer notify. The store queues "run X has new events" (coalesced per run,
latest seq only) and sends one batched `pg_notify` statement every 50 ms after commit. Readers
always query `run_events` by `seq > last`, so coalescing loses nothing. A worker that crashes inside
that 50 ms window drops a notification. That costs a delayed UI update, never data: the SSE endpoint
re-reads every 5 seconds as a fallback. The old behaviour is still available as
`AGENTOS_NOTIFY_MODE=inline`.

Two back-to-back pairs, same machine and settings:

| Metric | inline NOTIFY (before) | batched NOTIFY (after) |
| --- | --- | --- |
| Throughput (runs/min) | 1,320 · 1,542 | 1,696 · 2,508 |
| p95 step latency | 165 ms · 134 ms | 128 ms · 79 ms |
| p95 step overhead (engine + DB) | 124 ms · 100 ms | 70 ms · 32 ms |
| p95 `POST /runs` latency (k6) | 422 ms · 279 ms | 111 ms · 95 ms |
| Workers killed | 17 · 15 | 14 · 10 |
| Lost runs / missing effects | 0 / 0 | 0 / 0 |

Chaos makes single runs noisy (the number of kills varies, and each kill costs up to a 5 s lease
before takeover), so treat these as ranges, not exact figures.

### What would be next

- Run capacity is the limit now: 4 workers × 5 concurrent runs. Queue wait drops linearly with more
  slots until Postgres is the limit again.
- Claim batching: one claim query per free slot. Claiming N runs per query cuts claim round trips.
- `IO:WALSync` at commit is the next visible wait. `synchronous_commit = off` would trade a few
  milliseconds of durability for throughput; this project keeps it on.
