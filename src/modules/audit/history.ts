import { Router, type RequestHandler } from "express";
import { z } from "zod";

import { prisma, Prisma } from "../../db/prisma";
import { errors } from "../../lib/errors";
import { can } from "../../lib/request";
import { requireAuth } from "../auth/auth.middleware";
import type { Permission } from "../permissions/permission.types";
import { FROM, SELECT, toEvent, type Row } from "./audit.routes";

// The Activity panel of a detail page: every audit event about one record, for anyone who can view
// that area. Device details stay in the audit log (audit.view); prices only with costing.view.

interface RecordKind {
  /** Metadata key naming the record in its events. */
  key: string;
  permission: Permission;
  /** Event types that belong on this record's timeline (prefix match), so an id never reveals another area. */
  types: string[];
  /** Documents edited by revision (same number, new id): the timeline spans every revision. */
  table?: string;
}

export const RECORD_KINDS = {
  fabric: { key: "fabricId", permission: "fabric.view", types: ["FABRIC_"] },
  inward: {
    key: "inwardId",
    permission: "fabric.view",
    types: ["FABRIC_INWARD_", "FABRIC_BILL_"],
    table: "fabric_inwards",
  },
  cuttingBatch: { key: "batchId", permission: "production.view", types: ["CUTTING_"], table: "cutting_batches" },
  stitchingIssue: { key: "issueId", permission: "stitching.view", types: ["STITCHING_"] },
  stitchingReceipt: { key: "receiptId", permission: "stitching.view", types: ["STITCHING_"], table: "stitching_receipts" },
  rework: { key: "reworkId", permission: "stitching.view", types: ["REWORK_"] },
  wastageEntry: { key: "entryId", permission: "stitching.view", types: ["WASTAGE_"] },
  packingEntry: { key: "entryId", permission: "packing.view", types: ["PACKING_"] },
  dispatch: { key: "dispatchId", permission: "godown.view", types: ["DISPATCH_"], table: "dispatches" },
  import: { key: "importId", permission: "godown.view", types: ["IMPORT_"], table: "vendor_imports" },
  article: { key: "articleId", permission: "godown.view", types: ["ARTICLE", "GODOWN_"] },
  ledgerEntry: { key: "entryId", permission: "payments.view", types: ["LEDGER_ENTRY_"] },
} satisfies Record<string, RecordKind>;

export type RecordKindName = keyof typeof RECORD_KINDS;

const MONEY_KEY = /rate|amount|cost|earning|price|pay|value|balance/i;

/** Drops money from event details, at any depth (before/after of an edit included). */
export function withoutMoney(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMoney);
  if (value === null || typeof value !== "object") return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !MONEY_KEY.test(key))
      .map(([key, inner]) => [key, withoutMoney(inner)]),
  );
}

/** Every revision's id of the record (just the id for areas without revisions). */
async function versionsOf(kind: RecordKindName, id: string): Promise<string[]> {
  const { table } = RECORD_KINDS[kind] as RecordKind;
  if (!table) return [id];

  // SAFETY: `table` comes from RECORD_KINDS above, never from the request.
  const name = Prisma.raw(table);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM ${name} WHERE number = (SELECT number FROM ${name} WHERE id = ${id}::uuid)`;

  return rows.length ? rows.map((row) => row.id) : [id];
}

export const historyService = {
  /** Newest first. `ids` are every version of the record (an edited record keeps its earlier ids). */
  async events(kind: RecordKindName, ids: string[], showMoney: boolean) {
    const { key, types } = RECORD_KINDS[kind];
    // An edit that posts a new record names the one it replaced.
    const named = Prisma.join(
      ids.flatMap((id) => [
        Prisma.sql`e.metadata @> ${JSON.stringify({ [key]: id })}::jsonb`,
        Prisma.sql`e.metadata @> ${JSON.stringify({ replacesId: id })}::jsonb`,
      ]),
      " OR ",
    );
    const undone = Prisma.join(
      ids.map((id) => Prisma.sql`e.metadata @> ${JSON.stringify({ items: [{ kind, id }] })}::jsonb`),
      " OR ",
    );
    const typed = Prisma.join(
      types.map((type) => Prisma.sql`e.event_type LIKE ${`${type}%`}`),
      " OR ",
    );

    const rows = await prisma.$queryRaw<Row[]>`
      ${SELECT} ${FROM}
      WHERE ((${named}) AND (${typed})) OR (e.event_type = 'CHAIN_UNDONE' AND (${undone}))
      ORDER BY e.created_at DESC, e.id
      LIMIT 500`;

    return rows.map((row) => {
      const { id, at, type, label, category, severity, actor, reason, metadata } = toEvent(row);

      return {
        id,
        at,
        type,
        label,
        category,
        severity,
        actor: actor && { name: actor.name, roleName: actor.roleName },
        reason,
        metadata: showMoney ? metadata : (withoutMoney(metadata) as Record<string, unknown>),
      };
    });
  },
};

const paramsSchema = z.object({
  kind: z.enum(Object.keys(RECORD_KINDS) as [RecordKindName, ...RecordKindName[]]),
  id: z.uuid(),
});

export function historyRoutes(): Router {
  const router = Router();

  router.use(requireAuth);
  router.get("/:kind/:id", (async (req, res) => {
    const params = paramsSchema.safeParse(req.params);

    if (!params.success) throw errors.badRequest("Unknown record.");

    const { kind, id } = params.data;

    if (!can(req, RECORD_KINDS[kind].permission)) throw errors.forbidden();

    res.json({
      success: true,
      data: { events: await historyService.events(kind, await versionsOf(kind, id), can(req, "costing.view")) },
    });
  }) satisfies RequestHandler);

  return router;
}
