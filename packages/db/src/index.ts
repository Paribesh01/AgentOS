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
  return new pg.Pool({ connectionString, max });
}

/** Prisma client for the API and the dashboard queries. */
export function createPrisma(connectionString = databaseUrl()): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}

export { pg };
export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;
