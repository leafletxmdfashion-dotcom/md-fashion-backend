import { createHash } from "node:crypto";

import type { Request } from "express";
import { z } from "zod";

import type { Prisma } from "../db/prisma";
import { errors } from "./errors";

export const IDEMPOTENCY_HEADER = "Idempotency-Key";

const keySchema = z.string().trim().min(8).max(100).optional();

/** The key a client sent with a posting, if any (one per submission; a retry sends the same one). */
export const idempotencyKey = (req: Request) => keySchema.parse(req.get(IDEMPOTENCY_HEADER) || undefined);

/**
 * Runs a posting once per key. The key, who sent it, what it was for and what was sent are stored
 * in the posting's own transaction with its result: a retry after a lost reply gets that result
 * and posts nothing; the same key with different content is refused. Two at once: the second
 * waits on the first's row, then reads its result. Without a key the posting just runs.
 */
export async function once<T extends object>(
  tx: Prisma.TransactionClient,
  request: { key: string | undefined; actorId: string; scope: string; body: unknown },
  run: () => Promise<T>,
): Promise<T> {
  const { key, actorId, scope } = request;

  if (!key) return run();

  const hash = createHash("sha256").update(JSON.stringify(request.body)).digest("hex");
  const inserted = await tx.$executeRaw`
    INSERT INTO idempotency_keys (actor_id, scope, key, request_hash)
    VALUES (${actorId}::uuid, ${scope}, ${key}, ${hash}) ON CONFLICT DO NOTHING`;

  if (inserted === 0) {
    const [row] = await tx.$queryRaw<{ request_hash: string; result: T | null }[]>`
      SELECT request_hash, result FROM idempotency_keys
      WHERE actor_id = ${actorId}::uuid AND scope = ${scope} AND key = ${key}`;

    if (!row?.result || row.request_hash !== hash) {
      throw errors.conflict("This was already sent with different details. Reload and try again.");
    }

    return row.result;
  }

  const result = await run();

  await tx.$executeRaw`
    UPDATE idempotency_keys SET result = ${JSON.stringify(result)}::jsonb
    WHERE actor_id = ${actorId}::uuid AND scope = ${scope} AND key = ${key}`;

  return result;
}
