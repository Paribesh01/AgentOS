import { createHash } from "node:crypto";
import { DEFAULT_PROJECT_ID, createPool, createPrisma, type Pool, type PrismaClient } from "@agentos/db";
import { BullDoorbell, Store, noopDoorbell, type Doorbell } from "@agentos/engine";
import { McpManager } from "@agentos/runtime";
import { EventsHub } from "./events-hub.js";

export const DEPS = Symbol("DEPS");

export interface Deps {
  pool: Pool;
  prisma: PrismaClient;
  store: Store;
  doorbell: Doorbell;
  mcp: McpManager;
  events: EventsHub;
}

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

export async function createDeps(opts: { databaseUrl?: string; redis?: boolean } = {}): Promise<Deps> {
  const pool = createPool(opts.databaseUrl, Number(process.env.DB_POOL_SIZE ?? 10));
  const prisma = createPrisma(opts.databaseUrl);
  const store = new Store(pool, { notify: process.env.AGENTOS_NOTIFY_MODE === "inline" ? "inline" : "batched" });
  const doorbell = opts.redis === false || process.env.DISABLE_REDIS === "1" ? noopDoorbell : new BullDoorbell();
  const events = new EventsHub(opts.databaseUrl);
  await events.start();

  // Local single-tenant setup: AGENTOS_API_KEY authenticates as the default project.
  const key = process.env.AGENTOS_API_KEY;
  await pool.query(
    `INSERT INTO projects (id, name, api_key_hash) VALUES ($1, 'default', $2)
     ON CONFLICT (id) DO UPDATE SET api_key_hash = EXCLUDED.api_key_hash`,
    [DEFAULT_PROJECT_ID, key ? hashKey(key) : `unset-${DEFAULT_PROJECT_ID}`],
  );
  return { pool, prisma, store, doorbell, mcp: new McpManager(pool), events };
}

export async function closeDeps(d: Deps): Promise<void> {
  await d.store.flushNotifications();
  await d.events.stop();
  await d.mcp.close();
  await d.doorbell.close();
  await d.prisma.$disconnect();
  await d.pool.end();
}
