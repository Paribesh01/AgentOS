import { Queue, Worker as BullWorker, type ConnectionOptions } from "bullmq";
import { DEFAULT_QUEUE, assertQueueName, type Logger } from "./types.js";

export const DOORBELL_QUEUE = "agentos-wake";

/**
 * One Redis queue per run queue: a BullMQ job goes to a single listener, so a
 * shared queue could hand a "support" wake-up to a worker that can't run it.
 */
export function doorbellQueueName(queue: string = DEFAULT_QUEUE): string {
  return queue === DEFAULT_QUEUE ? DOORBELL_QUEUE : `${DOORBELL_QUEUE}-${assertQueueName(queue)}`;
}

/** Something that can say "run X (on `queue`) may be ready now (or in delayMs)". */
export interface Doorbell {
  ring(runId: string, delayMs?: number, queue?: string): Promise<void>;
  close(): Promise<void>;
}

export function redisConnection(url = process.env.REDIS_URL ?? "redis://localhost:6380"): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    password: u.password || undefined,
    username: u.username || undefined,
    maxRetriesPerRequest: null,
  };
}

/**
 * BullMQ is only the doorbell. Postgres is the truth: if Redis loses a job,
 * the worker's poll loop (the sweeper) still finds the run.
 */
export class BullDoorbell implements Doorbell {
  private readonly queues = new Map<string, Queue>();
  constructor(private readonly connection: ConnectionOptions = redisConnection()) {}
  async ring(runId: string, delayMs = 0, queue: string = DEFAULT_QUEUE): Promise<void> {
    const name = doorbellQueueName(queue);
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.connection });
      this.queues.set(name, q);
    }
    await q.add(
      "wake",
      { runId },
      { delay: Math.max(0, delayMs), removeOnComplete: 1000, removeOnFail: 1000, attempts: 1 },
    );
  }
  async close(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
    this.queues.clear();
  }
}

/** Subscribe a worker to the doorbells of its queues: each job makes it skip its idle wait and claim. */
export function listenDoorbell(
  onRing: (runId: string) => void,
  connection: ConnectionOptions = redisConnection(),
  log?: Logger,
  queues: string[] = [DEFAULT_QUEUE],
): { close(): Promise<void> } {
  const workers = [...new Set(queues)].map((queue) => {
    const bw = new BullWorker(
      doorbellQueueName(queue),
      async (job) => {
        onRing(job.data.runId as string);
      },
      { connection, concurrency: 50 },
    );
    bw.on("error", (err) => log?.warn({ err: err.message, queue }, "doorbell error (falling back to polling)"));
    return bw;
  });
  return {
    close: async () => {
      await Promise.all(workers.map((w) => w.close()));
    },
  };
}

export const noopDoorbell: Doorbell = { ring: async () => {}, close: async () => {} };
