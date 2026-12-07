import { AsyncLocalStorage } from "node:async_hooks";

import { PrismaPg } from "@prisma/adapter-pg";

import { env } from "../config/env";
import { Prisma, PrismaClient } from "../generated/prisma/client";

export { Prisma };

export const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: env.DATABASE_URL,
    max: env.isTest ? 5 : 10,
    // Opening a connection to a remote (TLS, SCRAM) database costs several round
    // trips, seconds when it is far away, so idle connections are kept for minutes
    // rather than pg's default 10 s, and two are never closed at all.
    min: env.isTest ? 0 : 2,
    idleTimeoutMillis: 300_000,
    keepAlive: true,
    // Fail fast when the database is unreachable or stuck, so requests (and the
    // web app's session check) get a prompt error instead of hanging.
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  }),
});

/** The client or an interactive-transaction client, so repositories can join a transaction. */
export type Db = PrismaClient | Prisma.TransactionClient;

// Work to run once the current transaction has committed (and not at all if it rolls back).
const commitHooks = new AsyncLocalStorage<(() => void)[]>();

export async function transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const hooks: (() => void)[] = [];
  const result = await commitHooks.run(hooks, () => prisma.$transaction(fn, { maxWait: 10_000, timeout: 20_000 }));

  for (const hook of hooks) hook();

  return result;
}

/**
 * Runs `fn` after the surrounding transaction commits, or now outside one. For caches: clearing
 * one before the commit lets a request in between re-read (and re-cache) the old rows.
 */
export function afterCommit(fn: () => void): void {
  const hooks = commitHooks.getStore();

  if (hooks) hooks.push(fn);
  else fn();
}

/** A unique constraint rejected the write (e.g. a duplicate email or fabric code). */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/** Opens a few pooled connections up front, so the first requests after start skip the handshake. */
export async function warmUp(connections = 3): Promise<void> {
  await Promise.all(Array.from({ length: connections }, () => prisma.$queryRaw`SELECT 1`));
}
