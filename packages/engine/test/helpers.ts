import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { createPool, type Pool } from "@agentos/db";
import { Store } from "../src/index.js";

export const PROJECT_ID = "00000000-0000-0000-0000-000000000001";
const migrationsDir = fileURLToPath(new URL("../../db/prisma/migrations", import.meta.url));

/** Start a real Postgres and apply the Prisma migrations to it. */
export async function startDb(): Promise<{ container: StartedPostgreSqlContainer; pool: Pool; store: Store; url: string }> {
  const container = await new PostgreSqlContainer("postgres:16-alpine").start();
  const url = container.getConnectionUri();
  const pool = createPool(url, 30);
  for (const dir of readdirSync(migrationsDir).filter((d) => /^\d/.test(d)).sort()) {
    await pool.query(readFileSync(join(migrationsDir, dir, "migration.sql"), "utf8"));
  }
  const store = new Store(pool);
  await store.ensureProject(PROJECT_ID);
  return { container, pool, store, url };
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 30_000, everyMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
