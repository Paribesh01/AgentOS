import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";
import { databaseUrl } from "./pool.js";

export * from "./generated/prisma/client.js";
export * from "./pool.js";

/** Prisma client for the API and the dashboard queries. */
export function createPrisma(connectionString = databaseUrl()): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}
