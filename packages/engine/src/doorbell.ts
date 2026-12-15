import { Queue, Worker as BullWorker, type ConnectionOptions } from "bullmq";
import type { Logger } from "./types.js";

export const DOORBELL_QUEUE = "agentos-wake";

/** Something that can say "run X may be ready now (or in delayMs)". */
export interface Doorbell {
  ring(runId: string, delayMs?: number): Promise<void>;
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
  private readonly queue: Queue;
  constructor(connection: ConnectionOptions = redisConnection()) {
    this.queue = new Queue(DOORBELL_QUEUE, { connection });
  }
  async ring(runId: string, delayMs = 0): Promise<void> {
    await this.queue.add(
      "wake",
      { runId },
      { delay: Math.max(0, delayMs), removeOnComplete: 1000, removeOnFail: 1000, attempts: 1 },
    );
  }
  async close(): Promise<void> {
    await this.queue.close();
  }
}

/** Subscribe a worker to the doorbell: each job makes it skip its idle wait and claim. */
export function listenDoorbell(
  onRing: (runId: string) => void,
  connection: ConnectionOptions = redisConnection(),
  log?: Logger,
): { close(): Promise<void> } {
  const bw = new BullWorker(
    DOORBELL_QUEUE,
    async (job) => {
      onRing(job.data.runId as string);
    },
    { connection, concurrency: 50 },
  );
  bw.on("error", (err) => log?.warn({ err: err.message }, "doorbell error (falling back to polling)"));
  return { close: () => bw.close() };
}

export const noopDoorbell: Doorbell = { ring: async () => {}, close: async () => {} };
