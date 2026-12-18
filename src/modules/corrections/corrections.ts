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
import { factoryToday } from "../../lib/business-date";
import { AppError, ErrorCode } from "../../lib/errors";
import { correctionHandler, endedSeasonOf, type CorrectionHandler, type RecordRef, type RemoveContext } from "./registry";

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

/**
 * Lock order for every correction: the shared season lock first (season start/end take it
 * exclusively, so a correction never straddles a close), then the records, parents before
 * children (lot → issue → receipt; lot → packing entry; lot → cutting), peers in chain order.
 * Postings take the same shared lock in their season trigger.
 */
const seasonGate = (tx: Db) => tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('seasons'))`;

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

/** The ended season the record belongs to (its name), for areas that can be corrected after a close. */
const endedSeason = (tx: Db, node: Node) =>
  node.handler.seasonTable ? endedSeasonOf(tx, node.handler.seasonTable, node.ref.id) : Promise.resolve(null);

/** The season today's postings land in, or null when none is open for today. */
async function openSeason(tx: Db): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ name: string }[]>`
    SELECT s.name FROM seasons s
    WHERE s.status = 'OPEN' AND season_lock_message(${factoryToday()}::date) IS NULL
    ORDER BY s.start_date DESC LIMIT 1`;

  return row?.name ?? null;
}

/**
 * Why each of these cannot be deleted here. With `together` (Undo everything), an entry of an
 * ended season also stops it: closed records are corrected one at a time, each with its reason.
 */
async function hardBlockers(tx: Db, nodes: Node[], together = false) {
  const found = [];

  for (const node of nodes) {
    const reason =
      (await node.handler.hardBlock(tx, node.doc)) ??
      (together && (await endedSeason(tx, node))
        ? "It belongs to an ended season. Correct it on its own, with Correct in current season."
        : null);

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
      const ended = await endedSeason(tx, root);
      // The root alone decides a plain delete; Undo everything also stops at any closed record.
      const hard = await hardBlockers(tx, [root]);
      const chainHard = await hardBlockers(tx, chain, true);
      const effects = await root.handler.effects(tx, root.doc, showMoney);
      const chainEffects: string[] = [];

      for (const node of [...chain, root]) chainEffects.push(...(await node.handler.effects(tx, node.doc, showMoney)));

      return {
        record: root.ref,
        deletable: blockers.length === 0 && hard.length === 0,
        effects,
        blockers,
        hardBlockers: [...chainHard, ...hard],
        // Its season has ended: the delete is posted today, as a correction in the open season
        // (null when none is open), and needs a reason and the area's own Edit & delete permission.
        seasonCorrection: ended
          ? { season: ended, openSeason: await openSeason(tx), allowed: actor.user.permissions.has(root.handler.permission) }
          : null,
        chain: chain.map((node) => node.ref),
        chainEffects,
        chainToken: tokenOf(root.ref, chain),
        // Undo everything needs its own permission, and the right to delete every entry in the chain.
        canUndoChain:
          actor.user.permissions.has("corrections.cascade") &&
          !ended &&
          chain.every(
            (node) =>
              !correctionHandler(node.ref.kind) ||
              canCorrect(actor, node.handler.permission, { createdById: node.handler.createdById(node.doc) }, {
                money: node.handler.money ?? false,
              }),
          ),
      };
    });
  },

  /**
   * Deletes one record by itself: refused, with the entries to deal with first, when anything is
   * built on it. Returns what was deleted. The caller's transaction, so a route can add to it.
   */
  async remove(
    actor: AuthContext,
    kind: string,
    id: string,
    reason: string | null,
    meta: ClientMeta,
    options: { currentSeason?: boolean | undefined } = {},
  ) {
    return transaction(async (tx) => {
      await seasonGate(tx);

      const root = await nodeOf(tx, kind, id, true);

      assertMayCorrect(actor, root);

      const ctx: RemoveContext = { chainId: null, meta };
      const ended = await endedSeason(tx, root);

      if (ended) {
        if (!options.currentSeason) {
          throw errors.conflict(
            `${root.ref.number} belongs to the ended season ${ended}. Use Correct in current season.`,
          );
        }

        // A closed record is not a "fix my own entry": it takes the area's own permission.
        if (!actor.user.permissions.has(root.handler.permission)) throw errors.forbidden();

        if (!reason || reason.length < 3) {
          const message = "Say why this closed record is being corrected.";

          throw new AppError(400, ErrorCode.VALIDATION_ERROR, message, { reason: [message] });
        }

        const into = await openSeason(tx);

        if (!into) throw errors.conflict("No season is open today. Start a season first, then correct this record.");

        ctx.seasonCorrection = { fromSeason: ended, intoSeason: into };
      }

      const [hard] = await hardBlockers(tx, [root]);

      if (hard) throw errors.conflict(`${root.ref.number} cannot be deleted. ${hard.reason}`);

      const blockers = (await root.handler.dependents(tx, root.doc)).sort(newestFirst);

      if (blockers.length > 0) {
        throw errors.blocked(
          `${root.ref.number} has later entries built on it. Delete them first, or use Undo everything.`,
          blockers.map(({ kind: itemKind, id: itemId, label, href }) => ({ kind: itemKind, id: itemId, label, href })),
        );
      }

      await root.handler.remove(tx, actor, root.doc, reason, ctx);

      if (ctx.seasonCorrection) {
        await recordAudit(tx, {
          type: "SEASON_CORRECTION_POSTED",
          actorUserId: actor.user.id,
          sessionId: actor.sessionId,
          meta,
          metadata: {
            kind: root.ref.kind,
            id: root.ref.id,
            number: root.ref.number,
            reason,
            ...ctx.seasonCorrection,
            postedOn: factoryToday(),
            items: [{ kind: root.ref.kind, id: root.ref.id, number: root.ref.number }],
          },
        });
      }

      return root.ref;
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
      await seasonGate(tx);

      const root = await nodeOf(tx, kind, id, true);

      assertMayCorrect(actor, root);

      const chain = await walk(tx, root, true);

      // Undo everything is not a way round an area's own Edit & delete permission.
      for (const node of chain) {
        if (correctionHandler(node.ref.kind)) assertMayCorrect(actor, node);
      }

      if (tokenOf(root.ref, chain) !== token) {
        throw errors.conflict("Something changed since you opened this. Review the list again.");
      }

      const hard = await hardBlockers(tx, [...chain, root], true);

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

/**
 * Body of an area's own DELETE route: the reason is optional, except for a record of an ended
 * season, which is only corrected when `currentSeason` says so (and then needs its reason).
 */
export const deleteSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .max(500, "Keep the reason under 500 characters.")
    .nullish()
    .transform((value) => value || null),
  currentSeason: z.boolean().optional(),
});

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
