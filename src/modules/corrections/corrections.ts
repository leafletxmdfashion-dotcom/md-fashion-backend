import { createHash, randomUUID } from "node:crypto";

import { Router, type RequestHandler } from "express";
import { z } from "zod";

import { transaction, type Db } from "../../db/prisma";
import { canCorrect } from "../../lib/can-correct";
import { errors } from "../../lib/errors";
import { actorOf, clientMeta } from "../../lib/request";
import { recordAudit } from "../audit/audit.service";
import { requireAuth } from "../auth/auth.middleware";
import type { AuthContext, ClientMeta } from "../sessions/session.types";
import { correctionHandler, type CorrectionHandler, type RecordRef } from "./registry";

// Delete previews and Undo everything, across areas. Each area's handler (registry.ts) knows its own
// records; this engine walks what depends on what, orders it so dependents go before what they depend
// on, and runs the whole undo in one transaction with one log event naming every entry.

const MAX_CHAIN = 200;

interface Node {
  handler: CorrectionHandler;
  doc: unknown;
  ref: RecordRef;
}

function handlerFor(kind: string): CorrectionHandler {
  const handler = correctionHandler(kind);

  if (!handler) throw errors.notFound("Record");

  return handler;
}

async function nodeOf(tx: Db, kind: string, id: string, lock: boolean): Promise<Node> {
  const handler = handlerFor(kind);
  const doc = await handler.load(tx, id, lock);

  if (!doc) throw errors.notFound("Record");

  return { handler, doc, ref: handler.ref(doc) };
}

/**
 * An entry from an area that cannot delete through here: it shows in the chain as a hard blocker,
 * so Undo everything stops and the person deletes it from its own page.
 */
function manualNode(ref: RecordRef): Node {
  const handler: CorrectionHandler = {
    kind: ref.kind,
    permission: "corrections.cascade",
    load: () => Promise.resolve(ref),
    ref: () => ref,
    createdById: () => "",
    dependents: () => Promise.resolve([]),
    hardBlock: () => Promise.resolve("Delete it from its own page first."),
    effects: () => Promise.resolve([]),
    remove: () => Promise.reject(errors.conflict("Delete it from its own page first.")),
  };

  return { handler, doc: ref, ref };
}

const newestFirst = (a: RecordRef, b: RecordRef) => b.postedAt.getTime() - a.postedAt.getTime();

/** Everything built on the root, dependents before what they depend on (siblings newest first). */
async function walk(tx: Db, root: Node, lock: boolean): Promise<Node[]> {
  const seen = new Set([`${root.ref.kind}:${root.ref.id}`]);
  const order: Node[] = [];

  async function visit(node: Node): Promise<void> {
    const children = (await node.handler.dependents(tx, node.doc)).sort(newestFirst);

    for (const child of children) {
      const key = `${child.kind}:${child.id}`;

      if (seen.has(key)) continue;
      seen.add(key);

      if (seen.size - 1 > MAX_CHAIN) {
        throw errors.conflict(`Too many linked entries (over ${MAX_CHAIN}). Undo the newest ones first.`);
      }

      const childNode = correctionHandler(child.kind)
        ? await nodeOf(tx, child.kind, child.id, lock)
        : manualNode(child);

      await visit(childNode);
      order.push(childNode);
    }
  }

  await visit(root);

  return order;
}

function tokenOf(root: RecordRef, chain: Node[]): string {
  const items = [...chain.map((node) => node.ref), root].map((ref) => [ref.kind, ref.id]);

  return createHash("sha256").update(JSON.stringify(items)).digest("hex");
}

async function hardBlockers(tx: Db, nodes: Node[]) {
  const found = [];

  for (const node of nodes) {
    const reason = await node.handler.hardBlock(tx, node.doc);

    if (reason) found.push({ ...node.ref, reason });
  }

  return found;
}

function assertMayCorrect(actor: AuthContext, node: Node): void {
  const { handler, doc } = node;
  const allowed = canCorrect(
    actor,
    handler.permission,
    { createdById: handler.createdById(doc) },
    {
      money: handler.money ?? false,
    },
  );

  if (!allowed) throw errors.forbidden();
}

export const correctionService = {
  /** What deleting the record changes, what stops it, and (for Undo everything) the whole chain. */
  async impact(actor: AuthContext, kind: string, id: string) {
    return transaction(async (tx) => {
      const root = await nodeOf(tx, kind, id, false);

      assertMayCorrect(actor, root);

      const showMoney = actor.user.permissions.has("costing.view");
      const blockers = (await root.handler.dependents(tx, root.doc)).sort(newestFirst);
      const chain = await walk(tx, root, false);
      const hard = await hardBlockers(tx, [...chain, root]);
      const effects = await root.handler.effects(tx, root.doc, showMoney);
      const chainEffects: string[] = [];

      for (const node of [...chain, root]) chainEffects.push(...(await node.handler.effects(tx, node.doc, showMoney)));

      return {
        record: root.ref,
        deletable: blockers.length === 0 && hard.length === 0,
        effects,
        blockers,
        hardBlockers: hard,
        chain: chain.map((node) => node.ref),
        chainEffects,
        chainToken: tokenOf(root.ref, chain),
        canUndoChain: actor.user.permissions.has("corrections.cascade"),
      };
    });
  },

  /** Deletes the record and everything built on it, if the chain is still the one the person reviewed. */
  async undoChain(
    actor: AuthContext,
    kind: string,
    id: string,
    token: string,
    reason: string | null,
    meta: ClientMeta,
  ): Promise<{ count: number }> {
    if (!actor.user.permissions.has("corrections.cascade")) throw errors.forbidden();

    return transaction(async (tx) => {
      const root = await nodeOf(tx, kind, id, true);

      assertMayCorrect(actor, root);

      const chain = await walk(tx, root, true);

      if (tokenOf(root.ref, chain) !== token) {
        throw errors.conflict("Something changed since you opened this. Review the list again.");
      }

      const hard = await hardBlockers(tx, [...chain, root]);

      if (hard.length) {
        throw errors.blocked(
          "Some of these entries cannot be undone.",
          hard.map(({ kind: itemKind, id: itemId, label, href }) => ({ kind: itemKind, id: itemId, label, href })),
        );
      }

      const chainId = randomUUID();
      const items = [...chain, root];

      for (const node of items) {
        // Reload: an earlier delete in this chain may have changed what this one sees.
        const fresh = await node.handler.load(tx, node.ref.id, true);

        if (!fresh) throw errors.conflict("Something changed since you opened this. Review the list again.");

        await node.handler.remove(tx, actor, fresh, reason, { chainId, meta });
      }

      await recordAudit(tx, {
        type: "CHAIN_UNDONE",
        actorUserId: actor.user.id,
        sessionId: actor.sessionId,
        meta,
        metadata: {
          chainId,
          rootKind: root.ref.kind,
          rootId: root.ref.id,
          rootNumber: root.ref.number,
          count: items.length,
          reason,
          items: items.map((node) => ({ kind: node.ref.kind, id: node.ref.id, number: node.ref.number })),
        },
      });

      return { count: items.length };
    });
  },
};

const paramsSchema = z.object({ kind: z.string().min(1).max(40), id: z.uuid() });
const undoSchema = z.strictObject({
  token: z.string().regex(/^[0-9a-f]{64}$/, "Review the list again."),
  reason: z
    .string()
    .trim()
    .max(500, "Keep the reason under 500 characters.")
    .nullish()
    .transform((value) => value || null),
});

export function correctionRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  router.get("/:kind/:id/impact", (async (req, res) => {
    const { kind, id } = paramsSchema.parse(req.params);

    res.json({ success: true, data: await correctionService.impact(actorOf(req), kind, id) });
  }) satisfies RequestHandler);

  router.post("/:kind/:id/undo-chain", (async (req, res) => {
    const { kind, id } = paramsSchema.parse(req.params);
    const { token, reason } = undoSchema.parse(req.body);

    res.json({
      success: true,
      data: await correctionService.undoChain(actorOf(req), kind, id, token, reason, clientMeta(req)),
    });
  }) satisfies RequestHandler);

  return router;
}
