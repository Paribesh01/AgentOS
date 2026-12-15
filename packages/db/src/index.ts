import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";

export * from "./generated/prisma/client.js";

export const DEFAULT_DATABASE_URL = "postgresql://agentos:agentos@localhost:5544/agentos";

export function databaseUrl(): string {
  return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

/** Raw pg pool: the engine uses raw SQL for its hot path (claim, fencing, transactions). */
export function createPool(connectionString = databaseUrl(), max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString, max });
  // An idle client can be terminated by the server (restart, failover). Without a
  // listener that is an uncaught 'error' event and kills the process; the pool
  // already discards the broken client and opens a new one on the next query.
  pool.on("error", (err) => {
    console.warn(`[agentos/db] idle client error: ${err.message}`);
  });
  return pool;
}

/** Prisma client for the API and the dashboard queries. */
export function createPrisma(connectionString = databaseUrl()): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}

export { pg };
export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

/** Project used by the CLI, seeds and single-tenant local setups. */
export const DEFAULT_PROJECT_ID = "00000000-0000-0000-0000-000000000001";
