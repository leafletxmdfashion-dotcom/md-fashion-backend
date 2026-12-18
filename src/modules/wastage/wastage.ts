import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";

import { prisma, Prisma, transaction } from "../../db/prisma";
import { businessDate } from "../../lib/business-date";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { idempotencyKey, once } from "../../lib/idempotency";
import { contains, page } from "../../lib/list-query";
import { actorOf, can, clientMeta } from "../../lib/request";
import { articleService } from "../articles/article.service";
import { recordAudit } from "../audit/audit.service";
import { requireAuth } from "../auth/auth.middleware";
import { articleRef } from "../cutting/cutting.schema";
import { requirePermission } from "../permissions/permission.middleware";
import { itemSizeLabels } from "../godown/godown.service";
import type { AuthContext, ClientMeta } from "../sessions/session.types";
import { ratePerPiece } from "../stitching/stitching.schema";
import { correctionService, deleteSchema } from "../corrections/corrections";
import { registerCorrection, type CorrectionHandler } from "../corrections/registry";
import { receiptRefsOfLot } from "../stitching/stitching.corrections";
import { createIssues, issueNumber, wastageNumber } from "../stitching/stitching.service";
import { describeSource, lockSource, wastageSourceRef } from "./source-ref";
import { wastageSourceRoutes } from "./wastage-sources";

// Items made from wastage. The factory does not weigh or cost its wastage: an entry only lists
// what was made, item by item and size by size, and who stitches it. Each item becomes a new lot
// (W-0001…) with no fabric, whose pieces go straight to a Jogadi team or one karigar; from then on
// it is an ordinary lot (receive, rework, packing, godown, costing), and its cost is the work done
// on it. One form may list several items: each gets its own entry and lot, posted together.
// An entry is edited through its issue (Stitching keeps the entry and its lot in step) and deleted
// like any other record: receipts stop the delete; otherwise its lot is cancelled and the issue undone.

type Tx = Prisma.TransactionClient;

const lotNumberOf = (number: number) => `W-${String(number).padStart(4, "0")}`;

function fieldError(path: string, message: string): AppError {
  return new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });
}

function audit(actor: AuthContext, meta: ClientMeta) {
  return { actorUserId: actor.user.id, sessionId: actor.sessionId, meta };
}

const money = (value: string | Prisma.Decimal) => new Prisma.Decimal(value).toFixed(2);

/** Matches the item picker: names equal ignoring case, spacing and punctuation. */
const nameKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "");

// ── Schemas ────────────────────────────────────────────────────────────────

const legacyCreateSchema = z
  .strictObject({
    entryDate: businessDate,
    /** What the items were made from. Left out: not recorded (as on older entries). */
    source: wastageSourceRef.optional(),
    operation: z.string().trim().min(1, "Enter the work, e.g. Full stitching.").max(60, "Keep it under 60 characters."),
    /** Blank = rate pending, as on any stitching issue. */
    rate: ratePerPiece.nullish().transform((value) => value ?? null),
    teamId: z.uuid("Choose a Jogadi team or a karigar.").optional(),
    karigarId: z.uuid("Choose a Jogadi team or a karigar.").optional(),
    notes: z
      .string()
      .trim()
      .max(500, "Keep notes under 500 characters.")
      .nullish()
      .transform((value) => value || null),
    /** The items made: one row per item and size. Rows of one item become one lot. */
    lines: z
      .array(
        z.strictObject({
          article: articleRef,
          sizeLabel: z.string().trim().min(1, "Enter the size.").max(20, "Keep the size under 20 characters."),
          quantity: z
            .number({ error: "Enter the pieces." })
            .int("Use whole pieces.")
            .min(1, "Enter at least 1 piece.")
            .max(1_000_000, "Too many pieces."),
        }),
      )
      .min(1, "Add at least one item with its pieces.")
      .max(200, "Add at most 200 rows."),
  })
  .superRefine((input, ctx) => {
    if (Boolean(input.teamId) === Boolean(input.karigarId)) {
      ctx.addIssue({ code: "custom", path: ["teamId"], message: "Choose a Jogadi team or a karigar." });
    }

    const seen = new Set<string>();

    input.lines.forEach((line, index) => {
      const item = "id" in line.article ? line.article.id : nameKey(line.article.name);
      const key = `${item}|${line.sizeLabel.toLowerCase()}`;

      if (seen.has(key))
        ctx.addIssue({ code: "custom", path: ["lines", index, "sizeLabel"], message: "Listed twice." });

      seen.add(key);
    });
  });

const groupedCreateSchema = z
  .strictObject({
    entryDate: businessDate,
    /** What the items were made from. Left out: not recorded (as on older entries). */
    source: wastageSourceRef.optional(),
    operation: z.string().trim().min(1).max(60),
    teamId: z.uuid().optional(),
    karigarId: z.uuid().optional(),
    notes: z
      .string()
      .trim()
      .max(500)
      .nullish()
      .transform((value) => value || null),
    items: z
      .array(
        z.strictObject({
          article: articleRef,
          rate: ratePerPiece.nullish().transform((value) => value ?? null),
          sizes: z
            .array(
              z.strictObject({
                sizeLabel: z.string().trim().min(1).max(20),
                quantity: z.number().int().min(1).max(1_000_000),
              }),
            )
            .min(1)
            .max(200),
        }),
      )
      .min(1)
      .max(200),
  })
  .superRefine((input, ctx) => {
    if (Boolean(input.teamId) === Boolean(input.karigarId)) {
      ctx.addIssue({ code: "custom", path: ["teamId"], message: "Choose a Jogadi team or a karigar." });
    }
    if (input.items.reduce((sum, item) => sum + item.sizes.length, 0) > 200) {
      ctx.addIssue({ code: "custom", path: ["items"], message: "Add at most 200 rows." });
    }
  });

const normalizedLegacySchema = legacyCreateSchema.transform((input) => ({
  ...input,
  lines: input.lines.map((line) => ({
    ...line,
    rate: input.rate,
    groupIndex: null as number | null,
    sizeIndex: null as number | null,
  })),
}));
const normalizedGroupedSchema = groupedCreateSchema.transform((input) => ({
  entryDate: input.entryDate,
  source: input.source,
  operation: input.operation,
  teamId: input.teamId,
  karigarId: input.karigarId,
  notes: input.notes,
  lines: input.items.flatMap((item, groupIndex) =>
    item.sizes.map((size, sizeIndex) => ({
      ...size,
      article: item.article,
      rate: item.rate,
      groupIndex,
      sizeIndex,
    })),
  ),
}));

export const createSchema = z.unknown().transform((value, ctx) => {
  const grouped = typeof value === "object" && value !== null && "items" in value;
  const result = (grouped ? normalizedGroupedSchema : normalizedLegacySchema).safeParse(value);
  if (!result.success) {
    for (const issue of result.error.issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
    return z.NEVER;
  }
  return result.data;
});

export type CreateInput = z.infer<typeof createSchema>;

const STATUSES = ["POSTED", "REVERSED"] as const;

export const listSchema = z.object({
  search: z.string().trim().max(100).optional(),
  seasonId: z.uuid().optional(),
  status: z.enum(STATUSES).optional(),
  /** Where a live entry's pieces are: still with the team, back and waiting to pack, or all packed. */
  stage: z.enum(["WITH_TEAM", "TO_PACK", "DONE"]).optional(),
  ratePending: z.enum(["1"]).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const reverseSchema = z.strictObject({
  reason: z.string().trim().min(3, "Give a reason (at least 3 characters).").max(500),
});

const idSchema = z.object({ id: z.uuid() });

// ── Entries ────────────────────────────────────────────────────────────────

interface EntryRow {
  id: string;
  number: number;
  entry_date: string;
  status: string;
  pieces: number;
  notes: string | null;
  lot_id: string;
  lot_number: string;
  lot_status: string;
  article_id: string;
  article_code: string;
  article_name: string;
  issue_id: string | null;
  issue_number: number | null;
  team_name: string | null;
  operation: string | null;
  rate: string | null;
  received: number;
  good: number;
  packed: number;
  created_by: string;
  created_at: Date;
  reversed_at: Date | null;
  reversed_by: string | null;
  reversal_reason: string | null;
  source_movement_id: string | null;
  source_fabric_id: string | null;
}

// How far a lot's pieces have gone; `l` is the entry's lot.
const RECEIVED = Prisma.sql`COALESCE((SELECT sum(r.received) FROM stitching_issue_lines r
  JOIN stitching_issues si ON si.id = r.issue_id AND si.status = 'POSTED' WHERE si.lot_id = l.id), 0)`;
const GOOD = Prisma.sql`((SELECT COALESCE(sum(good), 0) FROM stitching_receipts WHERE lot_id = l.id AND status = 'POSTED')
  + (SELECT COALESCE(sum(recovered), 0) FROM rework_items WHERE lot_id = l.id AND status <> 'CANCELLED'))`;
const PACKED = Prisma.sql`(SELECT COALESCE(sum(pieces), 0) FROM packing_entries WHERE lot_id = l.id AND status = 'POSTED')`;
const RATE_PENDING = Prisma.sql`(e.status = 'POSTED' AND EXISTS (
  SELECT 1 FROM stitching_issues si WHERE si.lot_id = l.id AND si.status = 'POSTED' AND si.rate IS NULL))`;

const ENTRY_SELECT = Prisma.sql`
  SELECT e.id, e.number, e.entry_date::text AS entry_date, e.status, e.pieces, e.notes,
         l.id AS lot_id, l.lot_number, l.status AS lot_status, l.article_id, l.article_code, l.article_name,
         i.id AS issue_id, i.number AS issue_number, i.team_name, i.operation, i.rate::text AS rate,
         ${RECEIVED}::int AS received, ${GOOD}::int AS good, ${PACKED}::int AS packed,
         cu.name AS created_by, e.created_at, e.reversed_at, ru.name AS reversed_by, e.reversal_reason,
         e.source_movement_id, e.source_fabric_id
  FROM wastage_entries e
  JOIN production_lots l ON l.id = e.lot_id
  JOIN users cu ON cu.id = e.created_by
  LEFT JOIN users ru ON ru.id = e.reversed_by
  LEFT JOIN LATERAL (
    SELECT si.id, si.number, si.team_name, si.operation, si.rate FROM stitching_issues si
    WHERE si.lot_id = l.id ORDER BY si.number LIMIT 1
  ) i ON true`;

async function entryDto(row: EntryRow, showMoney: boolean) {
  return {
    /** The offcut or fabric the items were made from; null when none was recorded. */
    source: await describeSource(prisma, { movementId: row.source_movement_id, fabricId: row.source_fabric_id }),
    id: row.id,
    number: row.number,
    code: wastageNumber(row.number),
    date: row.entry_date,
    status: row.status as (typeof STATUSES)[number],
    lot: { id: row.lot_id, lotNumber: row.lot_number, status: row.lot_status },
    article: { id: row.article_id, code: row.article_code, name: row.article_name },
    pieces: row.pieces,
    issue: row.issue_id
      ? {
          id: row.issue_id,
          number: row.issue_number!,
          code: issueNumber(row.issue_number!),
          teamName: row.team_name!,
          operation: row.operation!,
          rate: showMoney ? (row.rate === null ? null : money(row.rate)) : null,
          ratePending: row.rate === null,
        }
      : null,
    progress: { received: row.received, good: row.good, packed: row.packed },
    notes: row.notes,
    /** Reversible until anything has been received back. */
    reversible: row.status === "POSTED" && row.received === 0,
    createdBy: row.created_by,
    createdAt: row.created_at,
    reversal: row.reversed_at ? { at: row.reversed_at, by: row.reversed_by, reason: row.reversal_reason } : null,
  };
}

/** "WU-3", "wu0003", "3" → 3. */
function numberOf(text: string): number | null {
  const match = /^(?:wu-?)?0*(\d{1,9})$/i.exec(text.trim());

  return match ? Number(match[1]) : null;
}

async function list(query: z.infer<typeof listSchema>, showMoney: boolean) {
  const clauses: Prisma.Sql[] = [Prisma.sql`true`];

  if (query.seasonId) clauses.push(Prisma.sql`e.season_id = ${query.seasonId}::uuid`);

  if (query.status) clauses.push(Prisma.sql`e.status = ${query.status}`);

  if (query.stage === "WITH_TEAM") clauses.push(Prisma.sql`e.status = 'POSTED' AND ${RECEIVED} < e.pieces`);

  if (query.stage === "TO_PACK") {
    clauses.push(Prisma.sql`e.status = 'POSTED' AND ${RECEIVED} >= e.pieces AND ${PACKED} < ${GOOD}`);
  }

  if (query.stage === "DONE") {
    clauses.push(Prisma.sql`e.status = 'POSTED' AND ${RECEIVED} >= e.pieces AND ${PACKED} >= ${GOOD}`);
  }

  if (query.ratePending) clauses.push(RATE_PENDING);

  if (query.search) {
    const pattern = contains(query.search);
    const number = numberOf(query.search);
    // "SI-12" finds the entry by the issue its pieces went out on.
    const issue = /^si-?0*(\d{1,9})$/i.exec(query.search.trim());

    // Item and lot (search_text), who stitches it (team or any worker on it), the work, WU- and SI-numbers.
    clauses.push(Prisma.sql`(l.search_text LIKE ${pattern}
      OR EXISTS (SELECT 1 FROM stitching_issues si WHERE si.lot_id = l.id
                 AND (lower(si.team_name) LIKE ${pattern} OR lower(si.operation) LIKE ${pattern}
                      ${issue ? Prisma.sql`OR si.number = ${Number(issue[1])}` : Prisma.empty}
                      OR EXISTS (SELECT 1 FROM stitching_issue_members m
                                 WHERE m.issue_id = si.id AND lower(m.karigar_name) LIKE ${pattern})))
      ${number === null ? Prisma.empty : Prisma.sql`OR e.number = ${number}`})`);
  }

  const filter = Prisma.sql`WHERE ${Prisma.join(clauses, " AND ")}`;
  const [rows, [count]] = await Promise.all([
    prisma.$queryRaw<EntryRow[]>`${ENTRY_SELECT} ${filter} ORDER BY e.entry_date DESC, e.number DESC ${page(query)}`,
    prisma.$queryRaw<{ total: number; pieces: number; items: number; with_team: number; rate_pending: number }[]>`
      SELECT count(*)::int AS total,
             COALESCE(sum(GREATEST(e.pieces - ${RECEIVED}, 0)) FILTER (WHERE e.status = 'POSTED'), 0)::int AS with_team,
             count(*) FILTER (WHERE ${RATE_PENDING})::int AS rate_pending,
             COALESCE(sum(e.pieces) FILTER (WHERE e.status = 'POSTED'), 0)::int AS pieces,
             count(DISTINCT l.article_id) FILTER (WHERE e.status = 'POSTED')::int AS items
      FROM wastage_entries e JOIN production_lots l ON l.id = e.lot_id ${filter}`,
  ]);

  return {
    entries: await Promise.all(rows.map((row) => entryDto(row, showMoney))),
    total: count!.total,
    /** Pieces made by the posted entries matching the search, and how many different items. */
    pieces: count!.pieces,
    items: count!.items,
    /** Of those: pieces the teams still hold, and entries whose rate is still to be set. */
    withTeam: count!.with_team,
    ratePending: count!.rate_pending,
  };
}

async function get(id: string, showMoney: boolean) {
  const [row] = await prisma.$queryRaw<EntryRow[]>`${ENTRY_SELECT} WHERE e.id = ${id}::uuid`;

  if (!row) throw errors.notFound("Wastage entry");

  const lines = await prisma.wastageEntryLine.findMany({
    where: { entryId: id },
    orderBy: { position: "asc" },
    select: { sizeLabel: true, quantity: true },
  });

  return {
    ...(await entryDto(row, showMoney)),
    lines: lines.map((line) => ({ size: line.sizeLabel, quantity: line.quantity })),
  };
}

/** Posts one entry: a new lot for one item, issued at once. Returns the entry id. */
async function postEntry(
  tx: Tx,
  actor: AuthContext,
  meta: ClientMeta,
  input: CreateInput,
  article: { id: string; code: string; name: string },
  lines: { sizeLabel: string; quantity: number }[],
  rate: number | null,
  source: { movementId: string | null; fabricId: string } | null,
) {
  const pieces = lines.reduce((sum, line) => sum + line.quantity, 0);
  const [{ number }] = (await tx.$queryRaw<{ number: number }[]>`
    SELECT nextval(pg_get_serial_sequence('wastage_entries', 'number'))::int AS number`) as [{ number: number }];
  const lotNumber = lotNumberOf(number);

  if (await tx.productionLot.findFirst({ where: { lotKey: lotNumber.toLowerCase() }, select: { id: true } })) {
    throw errors.conflict(`Lot number ${lotNumber} is already used. Rename that lot, then try again.`);
  }

  const date = new Date(input.entryDate);
  const lot = await tx.productionLot.create({
    data: {
      lotNumber,
      articleId: article.id,
      articleCode: article.code,
      articleName: article.name,
      productionDate: date,
      targetQuantity: pieces,
      status: "ACTIVE",
      source: "WASTAGE",
      notes: input.notes,
      createdById: actor.user.id,
    },
    select: { id: true },
  });
  const entry = await tx.wastageEntry.create({
    data: {
      number,
      lotId: lot.id,
      entryDate: date,
      pieces,
      notes: input.notes,
      sourceMovementId: source?.movementId ?? null,
      sourceFabricId: source && !source.movementId ? source.fabricId : null,
      createdById: actor.user.id,
      lines: {
        createMany: {
          data: lines.map((line, position) => ({ sizeLabel: line.sizeLabel, position, quantity: line.quantity })),
        },
      },
    },
    select: { id: true },
  });
  const [issueId] = await createIssues(
    tx,
    actor,
    meta,
    { id: lot.id, lot_number: lotNumber },
    {
      operation: input.operation,
      rate,
      issueDate: input.entryDate,
      notes: input.notes,
      teams: [
        {
          ...(input.teamId ? { teamId: input.teamId } : { karigarId: input.karigarId }),
          lines: lines.map((line) => ({ colour: "", sizeLabel: line.sizeLabel, quantity: line.quantity })),
        },
      ],
    },
    false,
  );

  await recordAudit(tx, {
    type: "WASTAGE_ENTRY_POSTED",
    ...audit(actor, meta),
    metadata: { entryId: entry.id, lotId: lot.id, lotNumber, articleId: article.id, pieces, issueId: issueId ?? null },
  });

  return entry.id;
}

/** Posts every item listed, in the order first listed; all or nothing. */
async function create(actor: AuthContext, input: CreateInput, meta: ClientMeta, key?: string) {
  const { ids } = await transaction((tx) =>
    once(tx, { key, actorId: actor.user.id, scope: "wastage-entry", body: input }, async () => {
    const source = input.source ? await lockSource(tx, input.source) : null;

    // Items first (found by name or added), so rows naming one item resolve to it once.
    const articles: { id: string; code: string; name: string }[] = [];

    for (const [index, line] of input.lines.entries()) {
      try {
        articles.push(await articleService.resolve(tx, actor, line.article, null, meta));
      } catch (caught) {
        if (caught instanceof AppError && caught.details?.article) {
          const path = line.groupIndex === null ? `lines.${index}.article` : `items.${line.groupIndex}.article`;
          throw fieldError(path, caught.details.article[0] ?? "Choose the item.");
        }

        throw caught;
      }
    }

    // Each size as the item already spells it, so the pieces later join its stock ("xl" → "XL").
    const sizes = await itemSizeLabels(
      tx,
      input.lines.map((line, index) => ({ articleId: articles[index]!.id, sizeLabel: line.sizeLabel })),
    );
    const groups = new Map<
      string,
      {
        article: (typeof articles)[number];
        rate: number | null;
        groupIndex: number | null;
        lines: { sizeLabel: string; quantity: number }[];
      }
    >();
    const seen = new Set<string>();

    input.lines.forEach((line, index) => {
      const article = articles[index]!;
      const key = `${article.id}|${sizes[index]!.toLowerCase()}`;

      if (seen.has(key)) {
        const path =
          line.groupIndex === null
            ? `lines.${index}.sizeLabel`
            : `items.${line.groupIndex}.sizes.${line.sizeIndex}.sizeLabel`;
        throw fieldError(path, "Listed twice.");
      }

      seen.add(key);

      const group = groups.get(article.id) ?? { article, rate: line.rate, groupIndex: line.groupIndex, lines: [] };

      if (group.groupIndex !== line.groupIndex) {
        throw fieldError(`items.${line.groupIndex}.article`, "Already listed above. Add these sizes there.");
      }

      group.lines.push({ sizeLabel: sizes[index]!, quantity: line.quantity });
      groups.set(article.id, group);
    });

    const ids: string[] = [];

    for (const group of groups.values()) {
      ids.push(await postEntry(tx, actor, meta, input, group.article, group.lines, group.rate, source));
    }

    return { ids };
    }),
  );

  const showMoney = actor.user.permissions.has("costing.view");

  return Promise.all(ids.map((id) => get(id, showMoney)));
}

interface EntryDoc {
  id: string;
  number: number;
  lot_id: string;
  lot_number: string;
  article_name: string;
  team_name: string | null;
  pieces: number;
  created_by: string;
  created_at: Date;
}

/** Cancels the entry's lot and undoes its issue. The caller has checked nothing has come back. */
async function removeEntry(tx: Tx, actor: AuthContext, doc: EntryDoc, reason: string, meta: ClientMeta) {
  const code = wastageNumber(doc.number);
  const now = new Date();

  await tx.stitchingIssue.updateMany({
    where: { lotId: doc.lot_id, status: "POSTED" },
    data: { status: "REVERSED", reversedAt: now, reversedById: actor.user.id, reversalReason: `${code}: ${reason}` },
  });
  await tx.wastageEntry.update({
    where: { id: doc.id },
    data: { status: "REVERSED", reversedAt: now, reversedById: actor.user.id, reversalReason: reason },
  });
  await tx.productionLot.update({ where: { id: doc.lot_id }, data: { status: "CANCELLED" } });
  await recordAudit(tx, {
    type: "WASTAGE_ENTRY_REVERSED",
    ...audit(actor, meta),
    metadata: { entryId: doc.id, lotId: doc.lot_id, reason },
  });
}

/** An item made from wastage: its receipts stop a delete; deleting it cancels its lot and undoes its issue. */
export const wastageCorrection: CorrectionHandler<EntryDoc> = {
  kind: "wastage-entry",
  permission: "stitching.reverse",
  async load(tx, id, lock) {
    const [doc] = await tx.$queryRaw<EntryDoc[]>`
      SELECT e.id, e.number, e.lot_id, l.lot_number, l.article_name, e.pieces, e.created_by, e.created_at,
             (SELECT si.team_name FROM stitching_issues si WHERE si.lot_id = l.id ORDER BY si.number LIMIT 1) AS team_name
      FROM wastage_entries e JOIN production_lots l ON l.id = e.lot_id
      WHERE e.id = ${id}::uuid AND e.status = 'POSTED' ${lock ? Prisma.sql`FOR UPDATE OF l, e` : Prisma.empty}`;

    return doc ?? null;
  },
  ref: (doc) => ({
    kind: "wastage-entry",
    id: doc.id,
    number: wastageNumber(doc.number),
    label: `${wastageNumber(doc.number)} · ${doc.article_name} · ${doc.lot_number} · ${doc.pieces.toLocaleString("en-IN")} pcs`,
    href: `/stitching?tab=wastage&entry=${doc.id}`,
    postedAt: doc.created_at,
  }),
  createdById: (doc) => doc.created_by,
  dependents: (tx, doc) => receiptRefsOfLot(tx, doc.lot_id),
  async hardBlock(tx, doc) {
    const [state] = await tx.$queryRaw<{ costs: number }[]>`
      SELECT count(*)::int AS costs FROM lot_costs c WHERE c.lot_id = ${doc.lot_id}::uuid
        -- Pay posted by its receipts goes when they are deleted: only costs added by hand stop it.
        AND NOT EXISTS (SELECT 1 FROM stitching_receipts sr WHERE sr.lot_id = c.lot_id AND sr.status = 'POSTED')
        AND c.reversal_of IS NULL AND NOT EXISTS (SELECT 1 FROM lot_costs r WHERE r.reversal_of = c.id)`;

    return state!.costs > 0 ? `${doc.lot_number} has costs added on the Costing page. Remove them first.` : null;
  },
  effects: (_tx, doc) =>
    Promise.resolve([
      `Lot ${doc.lot_number} (${doc.pieces.toLocaleString("en-IN")} pcs of ${doc.article_name}) is cancelled`,
      ...(doc.team_name ? [`Its issue to ${doc.team_name} is undone: nothing is left with them`] : []),
    ]),
  remove: (tx, actor, doc, reason, ctx) => removeEntry(tx, actor, doc, reason ?? "Deleted", ctx.meta),
};

/** The older Reverse call: the same delete, with its reason required. */
async function reverse(actor: AuthContext, id: string, reason: string, meta: ClientMeta) {
  await transaction(async (tx: Tx) => {
    const [found] = await tx.$queryRaw<{ number: number; status: string; lot_number: string }[]>`
      SELECT e.number, e.status, l.lot_number FROM wastage_entries e JOIN production_lots l ON l.id = e.lot_id
      WHERE e.id = ${id}::uuid`;

    if (!found) throw errors.notFound("Wastage entry");

    if (found.status === "REVERSED") throw errors.conflict(`${wastageNumber(found.number)} has already been reversed.`);

    const doc = (await wastageCorrection.load(tx, id, true))!;

    if ((await wastageCorrection.dependents(tx, doc)).length > 0) {
      throw errors.conflict(`Pieces of ${found.lot_number} have been received. Reverse those receipts first.`);
    }

    const blocked = await wastageCorrection.hardBlock(tx, doc);

    if (blocked) throw errors.conflict(blocked);

    await removeEntry(tx, actor, doc, reason, meta);
  });

  return get(id, actor.user.permissions.has("costing.view"));
}

export const wastageService = { list, get, create, reverse };

// ── Routes ─────────────────────────────────────────────────────────────────

const idOf = (req: Request) => idSchema.parse(req.params).id;

export function wastageRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  const view = requirePermission("stitching.view");
  const showMoney = (req: Request) => can(req, "costing.view");

  wastageSourceRoutes(router);
  registerCorrection(wastageCorrection);

  router.get("/entries", view, (async (req, res) => {
    res.json({ success: true, data: await list(listSchema.parse(req.query), showMoney(req)) });
  }) satisfies RequestHandler);

  router.get("/entries/:id", view, (async (req, res) => {
    res.json({ success: true, data: { entry: await get(idOf(req), showMoney(req)) } });
  }) satisfies RequestHandler);

  router.post("/entries", requirePermission("stitching.issue"), (async (req, res) => {
    const entries = await create(actorOf(req), createSchema.parse(req.body), clientMeta(req), idempotencyKey(req));

    res.status(201).json({ success: true, data: { entries } });
  }) satisfies RequestHandler);

  router.post("/entries/:id/reverse", requirePermission("stitching.reverse"), (async (req, res) => {
    const { reason } = reverseSchema.parse(req.body);

    res.json({ success: true, data: { entry: await reverse(actorOf(req), idOf(req), reason, clientMeta(req)) } });
  }) satisfies RequestHandler);

  // DELETE: stitching.reverse, or "Fix own entries" by the person who entered it (checked inside).
  // Refused with the receipts to deal with first when pieces have come back.
  router.delete("/entries/:id", (async (req, res) => {
    const { reason } = deleteSchema.parse(req.body ?? {});
    const deleted = await correctionService.remove(actorOf(req), "wastage-entry", idOf(req), reason, clientMeta(req));

    res.json({ success: true, data: { deleted } });
  }) satisfies RequestHandler);

  return router;
}
