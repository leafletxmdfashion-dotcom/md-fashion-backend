import { prisma, Prisma, transaction } from "../../db/prisma";
import { FACTORY_TIME_ZONE, factoryToday, monthAt } from "../../lib/business-date";
import type { Calendar } from "../../lib/calendar";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { columnFilters, contains, orderBy, page, where } from "../../lib/list-query";
import { activeAtSeason, throughSeason } from "../../lib/season-query";
import { compareSizes } from "../../lib/sizes";
import { canCorrect } from "../../lib/can-correct";
import { recordAudit } from "../audit/audit.service";
import type { AuthContext, ClientMeta } from "../sessions/session.types";
import { notReplaced } from "./godown-blockers";
import {
  DISPATCH_COLUMNS,
  LOT_COLUMNS,
  MOVEMENT_COLUMNS,
  type AdjustInput,
  type DispatchInput,
  type DispatchListQuery,
  type FinishedLotQuery,
  type MovementListQuery,
  type StockQuery,
} from "./godown.schema";

// The godown: finished goods per item and size. Packing puts pieces in (packing.service),
// dispatches send them out, a counted adjustment corrects them. godown_movements is the
// ledger; godown_stock is its trigger-kept projection, whose CHECK keeps stock ≥ 0 and
// whose rows are locked (in item, size order) before anything goes out.

type Tx = Prisma.TransactionClient;

export const dispatchNumber = (number: number) => `DS-${String(number).padStart(4, "0")}`;

export const importNumber = (number: number) => `IM-${String(number).padStart(4, "0")}`;

const pcs = (count: number) => `${count.toLocaleString("en-IN")} piece${count === 1 ? "" : "s"}`;

function fieldError(path: string, message: string): AppError {
  return new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });
}

function audit(actor: AuthContext, meta: ClientMeta) {
  return { actorUserId: actor.user.id, sessionId: actor.sessionId, meta };
}

function numberOf(text: string, prefix: string): number | null {
  const match = new RegExp(`^(?:${prefix}-?)?0*(\\d{1,9})$`, "i").exec(text.trim());

  return match ? Number(match[1]) : null;
}

/** Net pieces in and out per item and size: reversals cancel what they undo. */
const NET = Prisma.raw(`
  COALESCE(sum(m.qty_in) FILTER (WHERE m.type IN ('PACKED_IN', 'ADJUST_IN', 'IMPORT_IN')), 0)
    - COALESCE(sum(m.qty_out) FILTER (WHERE m.type IN ('PACKING_REVERSAL', 'IMPORT_REVERSAL')), 0)`);

const NET_OUT = Prisma.raw(`
  COALESCE(sum(m.qty_out) FILTER (WHERE m.type IN ('DISPATCH', 'ADJUST_OUT')), 0)
    - COALESCE(sum(m.qty_in) FILTER (WHERE m.type = 'DISPATCH_REVERSAL'), 0)`);

/** Per lot: cut, waiting for stitching, with teams, Good, rejected, rework pending and packed. */
const LOT_FLOW = Prisma.sql`
  WITH cut AS (
    SELECT lot_id, sum(made)::int AS cut, sum(unissued)::int AS unissued FROM lot_made_pieces GROUP BY 1
  ), iss AS (
    SELECT i.lot_id, sum(l.quantity - l.received)::int AS wip
    FROM stitching_issue_lines l JOIN stitching_issues i ON i.id = l.issue_id AND i.status = 'POSTED' GROUP BY 1
  ), rec AS (
    SELECT r.lot_id, sum(rl.good)::int AS good, sum(rl.reject)::int AS reject
    FROM stitching_receipt_lines rl JOIN stitching_receipts r ON r.id = rl.receipt_id AND r.status = 'POSTED' GROUP BY 1
  ), rw AS (
    SELECT lot_id, sum(recovered)::int AS recovered, sum(failed)::int AS failed,
           sum(quantity - recovered - failed)::int AS pending
    FROM rework_items WHERE status <> 'CANCELLED' GROUP BY 1
  ), pk AS (
    SELECT lot_id, sum(pieces)::int AS packed, max(pack_date) AS last_packed
    FROM packing_entries WHERE status = 'POSTED' GROUP BY 1
  )
  SELECT c.lot_id, c.cut, c.unissued, COALESCE(iss.wip, 0) AS wip,
         (COALESCE(rec.good, 0) + COALESCE(rw.recovered, 0))::int AS good,
         (COALESCE(rec.reject, 0) + COALESCE(rw.failed, 0))::int AS reject,
         COALESCE(rw.pending, 0) AS rework, COALESCE(pk.packed, 0) AS packed, pk.last_packed
  FROM cut c
  LEFT JOIN iss ON iss.lot_id = c.lot_id
  LEFT JOIN rec ON rec.lot_id = c.lot_id
  LEFT JOIN rw ON rw.lot_id = c.lot_id
  LEFT JOIN pk ON pk.lot_id = c.lot_id`;

/** Rebuild production at the cutoff; live projections change when later work is reversed. */
function historicalLotFlow(asOf: string, seasonId?: string) {
  const active = seasonId
    ? activeAtSeason("reversed_at", seasonId)
    : Prisma.sql`(reversed_at IS NULL OR (reversed_at AT TIME ZONE ${FACTORY_TIME_ZONE})::date > ${asOf}::date)`;
  const finalized = seasonId
    ? Prisma.sql`b.finalized_at <= COALESCE((SELECT closed_at FROM seasons WHERE id = ${seasonId}::uuid), 'infinity'::timestamptz)`
    : Prisma.sql`(b.finalized_at AT TIME ZONE ${FACTORY_TIME_ZONE})::date <= ${asOf}::date`;
  return Prisma.sql`
    WITH moves AS (
      SELECT o.lot_id, b.cutting_date AS day, b.season_id, b.reversed_at,
             o.accepted_quantity AS made, 0 AS issued, 0 AS received, 0 AS good, 0 AS reject,
             0 AS rework, 0 AS resolved, 0 AS recovered, 0 AS failed, 0 AS packed
      FROM cutting_outputs o JOIN cutting_batches b ON b.id = o.batch_id
      WHERE b.status IN ('FINALIZED', 'REVERSED') AND ${finalized}
      UNION ALL
      SELECT e.lot_id, e.entry_date, e.season_id, e.reversed_at, l.quantity, 0, 0, 0, 0, 0, 0, 0, 0, 0
      FROM wastage_entry_lines l JOIN wastage_entries e ON e.id = l.entry_id
      UNION ALL
      SELECT i.lot_id, i.issue_date, i.season_id, i.reversed_at, 0, il.quantity, 0, 0, 0, 0, 0, 0, 0, 0
      FROM stitching_issue_lines il JOIN stitching_issues i ON i.id = il.issue_id
      UNION ALL
      SELECT r.lot_id, r.receipt_date, r.season_id, r.reversed_at, 0, 0, rl.received, rl.good, rl.reject, rl.rework, 0, 0, 0, 0
      FROM stitching_receipt_lines rl JOIN stitching_receipts r ON r.id = rl.receipt_id
      UNION ALL
      SELECT ri.lot_id, rr.resolved_on, rr.season_id, r.reversed_at, 0, 0, 0, 0, 0, 0,
             rr.recovered + rr.failed, rr.recovered, rr.failed, 0
      FROM rework_resolutions rr JOIN rework_items ri ON ri.id = rr.rework_id
      JOIN stitching_receipts r ON r.id = ri.receipt_id
      UNION ALL
      SELECT e.lot_id, e.pack_date, e.season_id, e.reversed_at, 0, 0, 0, 0, 0, 0, 0, 0, 0, e.pieces
      FROM packing_entries e
    )
    SELECT lot_id, sum(made)::int AS cut, sum(made - issued)::int AS unissued,
           sum(issued - received)::int AS wip, sum(good + recovered)::int AS good,
           sum(reject + failed)::int AS reject, sum(rework - resolved)::int AS rework,
           sum(packed)::int AS packed, max(day) FILTER (WHERE packed > 0) AS last_packed
    FROM moves WHERE day <= ${asOf}::date AND ${throughSeason("season_id", seasonId)} AND ${active}
    GROUP BY lot_id`;
}

/**
 * Locks the stock rows of these item sizes, in a fixed order, and returns their balances.
 * Missing rows are created at zero first, so even a size's first movement is serialized.
 */
export async function lockStock(tx: Tx, keys: { articleId: string; sizeLabel: string }[]) {
  const pairs = keys.map((key) => Prisma.sql`(${key.articleId}::uuid, ${key.sizeLabel}::text)`);

  await tx.$executeRaw`
    INSERT INTO godown_stock (article_id, size_label)
    SELECT v.article_id, v.size_label FROM (VALUES ${Prisma.join(pairs)}) AS v (article_id, size_label)
    JOIN articles a ON a.id = v.article_id
    ORDER BY 1, 2
    ON CONFLICT (article_id, size_label) DO NOTHING`;

  const rows = await tx.$queryRaw<{ article_id: string; size_label: string; balance: number }[]>`
    SELECT article_id, size_label, balance FROM godown_stock
    WHERE (article_id, size_label) IN (${Prisma.join(pairs)})
    ORDER BY article_id, size_label FOR UPDATE`;

  return new Map(rows.map((row) => [`${row.article_id}|${row.size_label}`, row.balance]));
}

/**
 * Each size as the item already spells it ("xl" → "XL"), so pieces added from outside cutting
 * (imports, wastage) join the item's existing stock rather than starting a look-alike size.
 * Godown stock is preferred, then the sizes of the item's lots; an unknown size stays as typed.
 */
export async function itemSizeLabels(tx: Tx, keys: { articleId: string; sizeLabel: string }[]): Promise<string[]> {
  const articleIds = [...new Set(keys.map((key) => key.articleId))];
  const rows = await tx.$queryRaw<{ article_id: string; size_label: string }[]>`
    SELECT article_id, size_label FROM (
      SELECT article_id, size_label, 0 AS rank, balance FROM godown_stock WHERE article_id = ANY(${articleIds}::uuid[])
      UNION ALL
      SELECT l.article_id, m.size_label, 1 AS rank, 0 AS balance FROM lot_made_pieces m
      JOIN production_lots l ON l.id = m.lot_id WHERE l.article_id = ANY(${articleIds}::uuid[])
    ) s ORDER BY rank, balance DESC, size_label`;
  const known = new Map<string, string>();

  for (const row of rows) {
    const key = `${row.article_id}|${row.size_label.trim().toLowerCase()}`;

    if (!known.has(key)) known.set(key, row.size_label);
  }

  return keys.map((key) => known.get(`${key.articleId}|${key.sizeLabel.trim().toLowerCase()}`) ?? key.sizeLabel);
}

/** What one item size in the godown is worth at cost. */
export interface SizeValue {
  articleId: string;
  sizeLabel: string;
  balance: number;
  /** Weighted average cost per piece; null when nothing that came in carries a cost (counted in only). */
  avgCost: string | null;
  /** balance × average cost, rounded to the paisa; null with no average. */
  value: string | null;
  /** Some lot behind it is not completed yet: its cost per piece can still move. */
  provisional: boolean;
}

/**
 * Godown stock at cost, per item and size: the weighted average of what came in. A packed piece
 * costs its lot's cost per packed piece (every cost booked on the lot ÷ pieces packed, as on the
 * Costing page, so the whole lot's cost lands on its packed pieces); an imported piece costs its
 * bill rate. Reversed packing and imports drop out. Counted-in pieces take the same average, and
 * pieces sent out leave at it, so value = pieces in stock × average.
 */
export async function stockValues(articleIds?: string[], asOf?: string, seasonId?: string): Promise<Map<string, SizeValue>> {
  if (articleIds?.length === 0) return new Map();

  // As of a day: only what came in by then, and the balance the ledger had then.
  const packedBy = asOf ? Prisma.sql`AND pe.pack_date <= ${asOf}::date AND ${throughSeason("pe.season_id", seasonId)}` : Prisma.empty;
  const boughtBy = asOf ? Prisma.sql`AND v.import_date <= ${asOf}::date AND ${throughSeason("v.season_id", seasonId)}` : Prisma.empty;
  const stock = asOf
    ? Prisma.sql`(SELECT article_id, size_label, sum(qty_in - qty_out)::int AS balance FROM godown_movements
                  WHERE movement_date <= ${asOf}::date AND ${throughSeason("season_id", seasonId)} GROUP BY 1, 2)`
    : Prisma.sql`godown_stock`;

  const only = articleIds
    ? Prisma.sql`WHERE s.article_id IN (${Prisma.join(articleIds.map((id) => Prisma.sql`${id}::uuid`))})`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<
    {
      article_id: string;
      size_label: string;
      balance: number;
      qty_in: string;
      value_in: string;
      provisional: boolean;
    }[]
  >`
    WITH lot AS (
      SELECT l.id, l.status,
             COALESCE((SELECT sum(amount) FROM lot_costs WHERE lot_id = l.id ${asOf ? Prisma.sql`AND entry_date <= ${asOf}::date AND ${throughSeason("season_id", seasonId)}` : Prisma.empty}), 0) AS total,
             (SELECT sum(pieces) FROM packing_entries WHERE lot_id = l.id AND ${activeAtSeason("reversed_at", seasonId)} ${asOf ? Prisma.sql`AND pack_date <= ${asOf}::date AND ${throughSeason("season_id", seasonId)}` : Prisma.empty}) AS packed
      FROM production_lots l
    ), made AS (
      SELECT gm.article_id, pl.size_label, sum(pl.quantity) AS qty,
             sum(pl.quantity * lot.total / lot.packed) AS value, bool_or(lot.status <> 'COMPLETED') AS provisional
      FROM packing_lines pl
      JOIN packing_entries pe ON pe.id = pl.entry_id AND ${activeAtSeason("pe.reversed_at", seasonId)} ${packedBy}
      JOIN lot ON lot.id = pe.lot_id
      -- The item the pieces were packed in as (an item merge moves it), from the godown ledger.
      JOIN LATERAL (SELECT article_id FROM godown_movements
                    WHERE packing_entry_id = pe.id AND type = 'PACKED_IN' AND size_label = pl.size_label LIMIT 1) gm ON true
      GROUP BY 1, 2
    ), bought AS (
      SELECT il.article_id, il.size_label, sum(il.quantity) AS qty, sum(il.amount) AS value
      FROM vendor_import_lines il JOIN vendor_imports v ON v.id = il.import_id AND ${activeAtSeason("v.reversed_at", seasonId)} ${boughtBy}
      GROUP BY 1, 2
    )
    SELECT s.article_id, s.size_label, s.balance,
           (COALESCE(m.qty, 0) + COALESCE(b.qty, 0))::text AS qty_in,
           (COALESCE(m.value, 0) + COALESCE(b.value, 0))::text AS value_in,
           COALESCE(m.provisional, false) AS provisional
    FROM ${stock} s
    LEFT JOIN made m ON m.article_id = s.article_id AND m.size_label = s.size_label
    LEFT JOIN bought b ON b.article_id = s.article_id AND b.size_label = s.size_label
    ${only}`;

  return new Map(
    rows.map((row) => {
      const qty = new Prisma.Decimal(row.qty_in);
      const valueIn = new Prisma.Decimal(row.value_in);
      const priced = qty.gt(0);

      return [
        `${row.article_id}|${row.size_label}`,
        {
          articleId: row.article_id,
          sizeLabel: row.size_label,
          balance: row.balance,
          avgCost: priced ? valueIn.dividedBy(qty).toDecimalPlaces(2).toFixed(2) : null,
          // Multiply before dividing, then round once: the value is exact to the paisa.
          value: priced
            ? valueIn.times(row.balance).dividedBy(qty).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2)
            : null,
          provisional: row.provisional,
        },
      ];
    }),
  );
}

/** A live dispatch, as Edit and Delete work on it. */
export interface DispatchDoc {
  id: string;
  number: number;
  revision: number;
  date: string;
  party: string;
  challan: string | null;
  notes: string | null;
  pieces: number;
  createdById: string;
  createdAt: Date;
  lines: { articleId: string; name: string; sizeLabel: string; quantity: number }[];
}

export async function loadDispatch(tx: Tx, id: string, lock: boolean): Promise<DispatchDoc | null> {
  const [row] = lock
    ? await tx.$queryRaw<{ status: string }[]>`SELECT status FROM dispatches WHERE id = ${id}::uuid FOR UPDATE`
    : await tx.$queryRaw<{ status: string }[]>`SELECT status FROM dispatches WHERE id = ${id}::uuid`;

  if (!row || row.status !== "POSTED") return null;

  const dispatch = await tx.dispatch.findUniqueOrThrow({
    where: { id },
    include: {
      movements: { where: { type: "DISPATCH" }, orderBy: { seq: "asc" }, include: { article: { select: { name: true } } } },
    },
  });

  return {
    id,
    number: dispatch.number,
    revision: dispatch.revision,
    date: dispatch.dispatchDate.toISOString().slice(0, 10),
    party: dispatch.party,
    challan: dispatch.challan,
    notes: dispatch.notes,
    pieces: dispatch.pieces,
    createdById: dispatch.createdById,
    createdAt: dispatch.createdAt,
    lines: dispatch.movements.map((move) => ({
      articleId: move.articleId,
      name: move.article.name,
      sizeLabel: move.sizeLabel,
      quantity: move.qtyOut,
    })),
  };
}

/** Puts a dispatch's pieces back, dated on the dispatch, and marks it deleted (reason optional). */
async function cancelDispatch(tx: Tx, actor: AuthContext, doc: DispatchDoc, reason: string | null) {
  await lockStock(tx, doc.lines);
  await tx.godownMovement.createMany({
    data: doc.lines.map((line) => ({
      articleId: line.articleId,
      sizeLabel: line.sizeLabel,
      movementDate: new Date(doc.date),
      type: "DISPATCH_REVERSAL",
      qtyIn: line.quantity,
      dispatchId: doc.id,
      reason,
      createdById: actor.user.id,
    })),
  });
  await tx.dispatch.update({
    where: { id: doc.id },
    data: { status: "REVERSED", reversedAt: new Date(), reversedById: actor.user.id, reversalReason: reason },
  });
}

export async function removeDispatch(
  tx: Tx,
  actor: AuthContext,
  doc: DispatchDoc,
  reason: string | null,
  ctx: { chainId: string | null; meta: ClientMeta },
) {
  await cancelDispatch(tx, actor, doc, reason);
  await recordAudit(tx, {
    type: "DISPATCH_DELETED",
    ...audit(actor, ctx.meta),
    metadata: { dispatchId: doc.id, number: dispatchNumber(doc.number), pieces: doc.pieces, reason, chainId: ctx.chainId },
  });
}

async function correctableDispatch(tx: Tx, actor: AuthContext, id: string): Promise<DispatchDoc> {
  const doc = await loadDispatch(tx, id, true);

  if (!doc) {
    const exists = await tx.dispatch.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw errors.notFound("Dispatch");
    throw errors.conflict("This dispatch was changed or deleted since you opened it. Reload to see the current one.");
  }
  if (!canCorrect(actor, "godown.manage", doc)) throw errors.forbidden();

  return doc;
}

const lineKey = (lines: { articleId: string; sizeLabel: string; quantity: number }[]) =>
  lines
    .map((line) => `${line.articleId}|${line.sizeLabel}|${line.quantity}`)
    .sort()
    .join(",");

export const godownService = {
  /**
   * Every item (design) with lots or godown stock, all its lots added together: how many are
   * still in production, waiting to pack, packed, dispatched and in the godown, with each
   * size's net in, out and balance. The Godown screen lists these; one item opens its page.
   */
  /** Stock per item, with this month's in and out (the month in the user's calendar). */
  async stock(query: StockQuery, calendar: Calendar = "AD") {
    const asOf = query.asOf;
    // As of a past day: items that had godown stock moving by then.
    const clauses: Prisma.Sql[] = [
      asOf ? Prisma.sql`s.article_id IS NOT NULL` : Prisma.sql`(f.article_id IS NOT NULL OR s.article_id IS NOT NULL)`,
    ];
    const movedBy = asOf ? Prisma.sql`WHERE m.movement_date <= ${asOf}::date AND ${throughSeason("m.season_id", query.seasonId)}` : Prisma.empty;

    if (query.search) clauses.push(Prisma.sql`a.search_text LIKE ${contains(query.search)}`);

    if (query.articleId) clauses.push(Prisma.sql`a.id = ${query.articleId}::uuid`);

    if (query.inStock === "true") clauses.push(Prisma.sql`COALESCE(s.balance, 0) > 0`);

    const end = asOf ?? factoryToday();
    const month = query.from ?? monthAt(calendar, end).from;

    const items = Prisma.sql`
      WITH f AS (
        SELECT l.article_id, count(*)::int AS lots, sum(x.cut)::int AS cut, sum(x.good)::int AS good,
               sum(x.reject)::int AS reject, sum(x.packed)::int AS packed,
               sum(x.unissued + x.wip + x.rework)::int AS in_production
        FROM (${asOf ? historicalLotFlow(asOf, query.seasonId) : LOT_FLOW}) x
        JOIN production_lots l ON l.id = x.lot_id ${asOf ? Prisma.empty : Prisma.sql`AND l.status <> 'CANCELLED'`} GROUP BY 1
      ), mv AS (
        SELECT m.article_id, (${NET_OUT})::int AS out,
               (COALESCE(sum(m.qty_out) FILTER (WHERE m.type = 'DISPATCH'), 0)
                 - COALESCE(sum(m.qty_in) FILTER (WHERE m.type = 'DISPATCH_REVERSAL'), 0))::int AS dispatched,
               (COALESCE(sum(m.qty_in) FILTER (WHERE m.type = 'IMPORT_IN'), 0)
                 - COALESCE(sum(m.qty_out) FILTER (WHERE m.type = 'IMPORT_REVERSAL'), 0))::int AS imported
        FROM godown_movements m ${movedBy} GROUP BY 1
      ), s AS (
        ${
          asOf
            ? Prisma.sql`SELECT m.article_id, sum(m.qty_in - m.qty_out)::int AS balance, max(m.created_at) AS last_movement_at
                         FROM godown_movements m ${movedBy} GROUP BY 1`
            : Prisma.sql`SELECT article_id, sum(balance)::int AS balance, max(last_movement_at) AS last_movement_at
                         FROM godown_stock GROUP BY 1`
        }
      )
      SELECT a.id, a.code, a.name, COALESCE(f.lots, 0) AS lots, COALESCE(f.cut, 0) AS cut,
             COALESCE(f.good, 0) AS good, COALESCE(f.reject, 0) AS reject, COALESCE(f.packed, 0) AS packed,
             COALESCE(f.in_production, 0) AS in_production, COALESCE(mv.dispatched, 0) AS dispatched,
             COALESCE(mv.imported, 0) AS imported,
             COALESCE(s.balance, 0) AS balance, s.last_movement_at
      FROM articles a
      LEFT JOIN f ON f.article_id = a.id
      LEFT JOIN mv ON mv.article_id = a.id
      LEFT JOIN s ON s.article_id = a.id
      ${where(clauses)}`;

    const [rows, [count], [summary]] = await Promise.all([
      prisma.$queryRaw<
        {
          id: string;
          code: string;
          name: string;
          lots: number;
          cut: number;
          good: number;
          reject: number;
          packed: number;
          in_production: number;
          dispatched: number;
          imported: number;
          balance: number;
          last_movement_at: Date | null;
        }[]
      >`${items} ORDER BY a.name, a.code ${page(query)}`,
      prisma.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total FROM (${items}) i`,
      prisma.$queryRaw<{ items: number; pieces: number; sizes: number; in_month: number; out_month: number }[]>`
        WITH g AS (${
          asOf
            ? Prisma.sql`SELECT article_id, size_label, sum(qty_in - qty_out) AS balance FROM godown_movements
                         WHERE movement_date <= ${asOf}::date AND ${throughSeason("season_id", query.seasonId)} GROUP BY 1, 2`
            : Prisma.sql`SELECT article_id, size_label, balance FROM godown_stock`
        })
        SELECT (SELECT count(DISTINCT article_id)::int FROM g WHERE balance > 0) AS items,
               (SELECT COALESCE(sum(balance), 0)::int FROM g) AS pieces,
               (SELECT count(*)::int FROM g WHERE balance > 0) AS sizes,
               (${NET})::int AS in_month, (${NET_OUT})::int AS out_month
        FROM godown_movements m WHERE m.movement_date BETWEEN ${month}::date AND ${end}::date
        ${query.seasonId ? Prisma.sql`AND m.season_id = ${query.seasonId}::uuid` : Prisma.empty}`,
    ]);

    const sizes = rows.length
      ? await prisma.$queryRaw<{ article_id: string; size_label: string; in: number; out: number; balance: number }[]>`
          SELECT m.article_id, m.size_label, (${NET})::int AS in, (${NET_OUT})::int AS out,
                 (sum(m.qty_in) - sum(m.qty_out))::int AS balance
          FROM godown_movements m WHERE m.article_id IN (${Prisma.join(rows.map((row) => Prisma.sql`${row.id}::uuid`))})
          ${asOf ? Prisma.sql`AND m.movement_date <= ${asOf}::date AND ${throughSeason("m.season_id", query.seasonId)}` : Prisma.empty}
          GROUP BY 1, 2`
      : [];
    const values = await stockValues(
      rows.map((row) => row.id),
      asOf,
      query.seasonId,
    );

    return {
      items: rows.map((row) => {
        const own = sizes
          .filter((size) => size.article_id === row.id)
          .sort((a, b) => compareSizes(a.size_label, b.size_label))
          .map((size) => {
            const cost = values.get(`${row.id}|${size.size_label}`);

            return {
              size: size.size_label,
              in: size.in,
              out: size.out,
              balance: size.balance,
              avgCost: cost?.avgCost ?? null,
              value: size.balance === 0 ? "0.00" : (cost?.value ?? null),
            };
          });
        const priced = own.filter((size) => size.value !== null);
        // Null when no size has a cost to go by (only counted in), or once the route hides money.
        const value =
          priced.length > 0
            ? priced.reduce((sum, size) => sum.plus(size.value ?? 0), new Prisma.Decimal(0)).toFixed(2)
            : null;

        return {
          article: { id: row.id, code: row.code, name: row.name },
          sizes: own,
          lots: row.lots,
          cut: row.cut,
          good: row.good,
          reject: row.reject,
          inProduction: row.in_production,
          /** Good pieces not packed yet. */
          toPack: Math.max(0, row.good - row.packed),
          packed: row.packed,
          /** Pieces bought from other vendors (net of reversed imports). */
          imported: row.imported,
          dispatched: row.dispatched,
          in: own.reduce((sum, size) => sum + size.in, 0),
          out: own.reduce((sum, size) => sum + size.out, 0),
          balance: row.balance,
          /** Stock at cost: the sum of its sizes' values (each to the paisa). */
          value,
          /** Pieces in stock with no cost to value them at (only ever counted in). */
          unvalued: own.filter((size) => size.value === null).reduce((sum, size) => sum + size.balance, 0),
          /** A lot behind its cost is still open, so the value can still move. */
          provisional: own.some((size) => size.balance > 0 && values.get(`${row.id}|${size.size}`)?.provisional),
          lastMovementAt: row.last_movement_at,
        };
      }),
      total: count!.total,
      summary: {
        items: summary?.items ?? 0,
        pieces: summary?.pieces ?? 0,
        sizes: summary?.sizes ?? 0,
        inThisMonth: summary?.in_month ?? 0,
        outThisMonth: summary?.out_month ?? 0,
      },
    };
  },

  async movements(query: MovementListQuery) {
    const clauses = columnFilters(MOVEMENT_COLUMNS, query);

    if (query.search) {
      const pattern = contains(query.search);

      clauses.push(Prisma.sql`(a.search_text LIKE ${pattern} OR lower(COALESCE(d.party, vi.vendor, '')) LIKE ${pattern}
        OR lower(COALESCE(l.lot_number, '')) LIKE ${pattern} OR lower(COALESCE(m.reason, '')) LIKE ${pattern})`);
    }

    if (query.articleId) clauses.push(Prisma.sql`m.article_id = ${query.articleId}::uuid`);

    const filter = where(clauses);
    const from = Prisma.sql`
      FROM godown_movements m
      JOIN articles a ON a.id = m.article_id
      JOIN users u ON u.id = m.created_by
      LEFT JOIN production_lots l ON l.id = m.lot_id
      LEFT JOIN packing_entries pe ON pe.id = m.packing_entry_id
      LEFT JOIN dispatches d ON d.id = m.dispatch_id
      LEFT JOIN vendor_imports vi ON vi.id = m.import_id`;

    const [rows, [summary]] = await Promise.all([
      prisma.$queryRaw<
        {
          id: string;
          movement_date: string;
          type: string;
          article_id: string;
          article_name: string;
          article_code: string;
          size_label: string;
          qty_in: number;
          qty_out: number;
          lot_number: string | null;
          packing_number: number | null;
          packer_name: string | null;
          dispatch_id: string | null;
          dispatch_number: number | null;
          party: string | null;
          import_id: string | null;
          import_number: number | null;
          vendor: string | null;
          reason: string | null;
          created_by: string;
        }[]
      >`
        SELECT m.id, m.movement_date::text AS movement_date, m.type, a.id AS article_id, a.name AS article_name,
               a.code AS article_code, m.size_label, m.qty_in, m.qty_out, l.lot_number, pe.number AS packing_number,
               pe.packer_name, d.id AS dispatch_id, d.number AS dispatch_number, d.party, vi.id AS import_id,
               vi.number AS import_number, vi.vendor, m.reason, u.name AS created_by
        ${from} ${filter} ${orderBy(MOVEMENT_COLUMNS, query, "m.movement_date DESC", "m.seq DESC")} ${page(query)}`,
      prisma.$queryRaw<{ total: number; in: number; out: number }[]>`
        SELECT count(*)::int AS total, COALESCE(sum(m.qty_in), 0)::int AS in, COALESCE(sum(m.qty_out), 0)::int AS out
        ${from} ${filter}`,
    ]);

    return {
      movements: rows.map((row) => ({
        id: row.id,
        date: row.movement_date,
        type: row.type,
        article: { id: row.article_id, name: row.article_name, code: row.article_code },
        sizeLabel: row.size_label,
        direction: row.qty_in > 0 ? "IN" : "OUT",
        quantity: row.qty_in + row.qty_out,
        lotNumber: row.lot_number,
        reference:
          row.packing_number !== null
            ? `PK-${String(row.packing_number).padStart(4, "0")}${row.packer_name ? ` · ${row.packer_name}` : ""}`
            : row.dispatch_number !== null
              ? `${dispatchNumber(row.dispatch_number)} · ${row.party}`
              : row.import_number !== null
                ? `${importNumber(row.import_number)} · ${row.vendor}`
                : null,
        dispatchId: row.dispatch_id,
        importId: row.import_id,
        reason: row.reason,
        createdBy: row.created_by,
      })),
      total: summary!.total,
      summary: { in: summary!.in, out: summary!.out },
    };
  },

  async listDispatches(query: DispatchListQuery) {
    const clauses = columnFilters(DISPATCH_COLUMNS, query);

    clauses.push(query.deleted ? notReplaced("d", "dispatches") : Prisma.sql`d.status = 'POSTED'`);

    if (query.search) {
      const pattern = contains(query.search);

      clauses.push(Prisma.sql`(lower(d.party) LIKE ${pattern} OR lower(COALESCE(d.challan, '')) LIKE ${pattern}
        OR d.number = ${numberOf(query.search, "ds")}::int)`);
    }

    const filter = where(clauses);

    const [rows, [summary]] = await Promise.all([
      prisma.$queryRaw<
        {
          id: string;
          number: number;
          dispatch_date: string;
          party: string;
          challan: string | null;
          pieces: number;
          status: string;
          items: string;
          created_by: string;
          created_by_id: string;
        }[]
      >`
        SELECT d.id, d.number, d.dispatch_date::text AS dispatch_date, d.party, d.challan, d.pieces, d.status,
               (SELECT string_agg(DISTINCT a.name, ', ') FROM godown_movements m JOIN articles a ON a.id = m.article_id
                WHERE m.dispatch_id = d.id AND m.type = 'DISPATCH') AS items,
               u.name AS created_by, d.created_by AS created_by_id
        FROM dispatches d JOIN users u ON u.id = d.created_by
        ${filter} ${orderBy(DISPATCH_COLUMNS, query, "d.dispatch_date DESC", "d.number DESC")} ${page(query)}`,
      prisma.$queryRaw<{ total: number; posted: number; pieces: number; parties: number }[]>`
        SELECT count(*)::int AS total, count(*) FILTER (WHERE d.status = 'POSTED')::int AS posted,
               COALESCE(sum(d.pieces) FILTER (WHERE d.status = 'POSTED'), 0)::int AS pieces,
               count(DISTINCT lower(d.party)) FILTER (WHERE d.status = 'POSTED')::int AS parties
        FROM dispatches d ${filter}`,
    ]);

    return {
      dispatches: rows.map((row) => ({
        id: row.id,
        number: row.number,
        date: row.dispatch_date,
        party: row.party,
        challan: row.challan,
        pieces: row.pieces,
        status: row.status,
        items: row.items,
        createdBy: row.created_by,
        createdById: row.created_by_id,
      })),
      total: summary!.total,
      summary: { dispatches: summary!.posted, pieces: summary!.pieces, parties: summary!.parties },
    };
  },

  async getDispatch(id: string) {
    const dispatch = await prisma.dispatch.findUnique({
      where: { id },
      include: {
        movements: {
          where: { type: "DISPATCH" },
          orderBy: { seq: "asc" },
          include: { article: { select: { id: true, code: true, name: true } } },
        },
        createdBy: { select: { name: true } },
        reversedBy: { select: { name: true } },
      },
      relationLoadStrategy: "join",
    });

    if (!dispatch) throw errors.notFound("Dispatch");

    const replacedBy = await prisma.dispatch.findUnique({ where: { replacesId: id }, select: { id: true } });

    return {
      id: dispatch.id,
      number: dispatch.number,
      revision: dispatch.revision,
      replacesId: dispatch.replacesId,
      replacedById: replacedBy?.id ?? null,
      createdById: dispatch.createdById,
      status: dispatch.status,
      date: dispatch.dispatchDate.toISOString().slice(0, 10),
      party: dispatch.party,
      challan: dispatch.challan,
      notes: dispatch.notes,
      pieces: dispatch.pieces,
      lines: dispatch.movements.map((move) => ({
        article: move.article,
        sizeLabel: move.sizeLabel,
        quantity: move.qtyOut,
      })),
      createdBy: dispatch.createdBy.name,
      createdAt: dispatch.createdAt,
      reversal: dispatch.reversedAt
        ? { at: dispatch.reversedAt, by: dispatch.reversedBy?.name ?? null, reason: dispatch.reversalReason }
        : null,
    };
  },

  async dispatch(actor: AuthContext, input: DispatchInput, meta: ClientMeta) {
    const id = await transaction(async (tx) => {
      const balances = await lockStock(tx, input.lines);
      const articles = await tx.article.findMany({
        where: { id: { in: [...new Set(input.lines.map((line) => line.articleId))] } },
        select: { id: true, name: true },
      });
      const nameOf = new Map(articles.map((article) => [article.id, article.name]));

      input.lines.forEach((line, index) => {
        const name = nameOf.get(line.articleId);

        if (!name) throw fieldError(`lines.${index}.articleId`, "This item no longer exists. Reload and try again.");

        const balance = balances.get(`${line.articleId}|${line.sizeLabel}`) ?? 0;

        if (line.quantity > balance) {
          throw fieldError(
            `lines.${index}.quantity`,
            balance === 0
              ? `No ${name} ${line.sizeLabel} pieces are in the godown.`
              : `Only ${pcs(balance)} of ${name} ${line.sizeLabel} are in the godown.`,
          );
        }
      });

      const date = new Date(input.dispatchDate);
      const pieces = input.lines.reduce((sum, line) => sum + line.quantity, 0);

      const dispatch = await tx.dispatch.create({
        data: {
          dispatchDate: date,
          party: input.party,
          challan: input.challan,
          notes: input.notes,
          pieces,
          createdById: actor.user.id,
        },
        select: { id: true },
      });

      await tx.godownMovement.createMany({
        data: input.lines.map((line) => ({
          articleId: line.articleId,
          sizeLabel: line.sizeLabel,
          movementDate: date,
          type: "DISPATCH",
          qtyOut: line.quantity,
          dispatchId: dispatch.id,
          createdById: actor.user.id,
        })),
      });
      await recordAudit(tx, {
        type: "DISPATCH_POSTED",
        ...audit(actor, meta),
        metadata: { dispatchId: dispatch.id, party: input.party, pieces },
      });

      return dispatch.id;
    });

    return this.getDispatch(id);
  },

  async removeDispatch(actor: AuthContext, id: string, reason: string | null, meta: ClientMeta) {
    await transaction(async (tx) => {
      const doc = await correctableDispatch(tx, actor, id);
      await removeDispatch(tx, actor, doc, reason, { chainId: null, meta });
    });
  },

  /**
   * Fixes a dispatch. Party, challan and notes alone change in place; a new date or new lines replace
   * it (same number, next revision): its pieces go back on its own date and the corrected ones go out.
   */
  async editDispatch(actor: AuthContext, id: string, input: DispatchInput, meta: ClientMeta) {
    const newId = await transaction(async (tx) => {
      const old = await correctableDispatch(tx, actor, id);
      const before = { date: old.date, party: old.party, challan: old.challan, notes: old.notes, pieces: old.pieces };

      if (old.date === input.dispatchDate && lineKey(old.lines) === lineKey(input.lines)) {
        await tx.dispatch.update({
          where: { id },
          data: { party: input.party, challan: input.challan, notes: input.notes },
        });
        await recordAudit(tx, {
          type: "DISPATCH_EDITED",
          ...audit(actor, meta),
          metadata: { dispatchId: id, before, after: { party: input.party, challan: input.challan, notes: input.notes } },
        });
        return id;
      }

      // Stock rows of every size either version touches, before anything is written.
      const balances = await lockStock(tx, [...old.lines, ...input.lines]);
      const articles = await tx.article.findMany({
        where: { id: { in: [...new Set(input.lines.map((line) => line.articleId))] } },
        select: { id: true, name: true },
      });
      const nameOf = new Map(articles.map((article) => [article.id, article.name]));
      const back = (line: { articleId: string; sizeLabel: string }) =>
        old.lines
          .filter((item) => item.articleId === line.articleId && item.sizeLabel === line.sizeLabel)
          .reduce((sum, item) => sum + item.quantity, 0);

      input.lines.forEach((line, index) => {
        const name = nameOf.get(line.articleId);
        if (!name) throw fieldError(`lines.${index}.articleId`, "This item no longer exists. Reload and try again.");
        const available = (balances.get(`${line.articleId}|${line.sizeLabel}`) ?? 0) + back(line);
        if (line.quantity > available) {
          throw fieldError(
            `lines.${index}.quantity`,
            available === 0
              ? `No ${name} ${line.sizeLabel} pieces are in the godown.`
              : `Only ${pcs(available)} of ${name} ${line.sizeLabel} can go (with this dispatch's own pieces back).`,
          );
        }
      });

      await cancelDispatch(tx, actor, old, null);

      const date = new Date(input.dispatchDate);
      const pieces = input.lines.reduce((sum, line) => sum + line.quantity, 0);
      const next = await tx.dispatch.create({
        data: {
          number: old.number,
          revision: old.revision + 1,
          replacesId: old.id,
          dispatchDate: date,
          party: input.party,
          challan: input.challan,
          notes: input.notes,
          pieces,
          createdById: actor.user.id,
        },
        select: { id: true },
      });

      await tx.godownMovement.createMany({
        data: input.lines.map((line) => ({
          articleId: line.articleId,
          sizeLabel: line.sizeLabel,
          movementDate: date,
          type: "DISPATCH",
          qtyOut: line.quantity,
          dispatchId: next.id,
          createdById: actor.user.id,
        })),
      });
      await recordAudit(tx, {
        type: "DISPATCH_EDITED",
        ...audit(actor, meta),
        metadata: {
          dispatchId: next.id,
          replacesId: old.id,
          before,
          after: { date: input.dispatchDate, party: input.party, challan: input.challan, notes: input.notes, pieces },
        },
      });

      return next.id;
    });

    return this.getDispatch(newId);
  },

  async reverseDispatch(actor: AuthContext, id: string, reason: string, meta: ClientMeta) {
    await transaction(async (tx) => {
      const [dispatch] = await tx.$queryRaw<{ number: number; status: string }[]>`
        SELECT number, status FROM dispatches WHERE id = ${id}::uuid FOR UPDATE`;

      if (!dispatch) throw errors.notFound("Dispatch");

      if (dispatch.status === "REVERSED") {
        throw errors.conflict(`${dispatchNumber(dispatch.number)} has already been reversed.`);
      }

      const lines = await tx.godownMovement.findMany({ where: { dispatchId: id, type: "DISPATCH" } });
      const date = new Date(factoryToday());

      // Same lock order as dispatch and item merge: stock rows before anything is written.
      await lockStock(tx, lines);

      await tx.godownMovement.createMany({
        data: lines.map((line) => ({
          articleId: line.articleId,
          sizeLabel: line.sizeLabel,
          movementDate: date,
          type: "DISPATCH_REVERSAL",
          qtyIn: line.qtyOut,
          dispatchId: id,
          reason,
          createdById: actor.user.id,
        })),
      });
      await tx.dispatch.update({
        where: { id },
        data: { status: "REVERSED", reversedAt: new Date(), reversedById: actor.user.id, reversalReason: reason },
      });
      await recordAudit(tx, { type: "DISPATCH_REVERSED", ...audit(actor, meta), metadata: { dispatchId: id, reason } });
    });

    return this.getDispatch(id);
  },

  /** Sets one item size to the quantity counted in the godown, posting the difference. */
  async adjust(actor: AuthContext, input: AdjustInput, meta: ClientMeta) {
    return transaction(async (tx) => {
      const article = await tx.article.findUnique({ where: { id: input.articleId }, select: { name: true } });

      if (!article) throw fieldError("articleId", "Choose the item.");

      const balances = await lockStock(tx, [input]);
      const balance = balances.get(`${input.articleId}|${input.sizeLabel}`) ?? 0;
      const difference = input.counted - balance;

      if (difference === 0) {
        throw fieldError(
          "counted",
          `${pcs(balance)} of ${article.name} ${input.sizeLabel} are already recorded. Nothing to change.`,
        );
      }

      await tx.godownMovement.create({
        data: {
          articleId: input.articleId,
          sizeLabel: input.sizeLabel,
          movementDate: new Date(input.date),
          type: difference > 0 ? "ADJUST_IN" : "ADJUST_OUT",
          qtyIn: Math.max(difference, 0),
          qtyOut: Math.max(-difference, 0),
          reason: input.reason,
          createdById: actor.user.id,
        },
      });
      await recordAudit(tx, {
        type: "GODOWN_ADJUSTED",
        ...audit(actor, meta),
        metadata: { articleId: input.articleId, sizeLabel: input.sizeLabel, from: balance, to: input.counted },
      });

      return {
        article: { id: input.articleId, name: article.name },
        sizeLabel: input.sizeLabel,
        from: balance,
        to: input.counted,
      };
    });
  },

  /** Parties goods were sent to, most recent first, for the dispatch form. */
  async parties() {
    const rows = await prisma.$queryRaw<{ party: string }[]>`
      SELECT party FROM (SELECT DISTINCT ON (lower(party)) party, created_at FROM dispatches ORDER BY lower(party), created_at DESC) p
      ORDER BY created_at DESC LIMIT 50`;

    return rows.map((row) => row.party);
  },

  /** Finished goods per lot: from cutting through stitching to packing. */
  async finishedLots(query: FinishedLotQuery) {
    const clauses = columnFilters(LOT_COLUMNS, query);

    if (query.search) clauses.push(Prisma.sql`l.search_text LIKE ${contains(query.search)}`);

    if (query.articleId) clauses.push(Prisma.sql`l.article_id = ${query.articleId}::uuid`);

    const filter = where(clauses);
    const from = Prisma.sql`FROM (${LOT_FLOW}) x JOIN production_lots l ON l.id = x.lot_id`;

    const [rows, [summary]] = await Promise.all([
      prisma.$queryRaw<
        {
          id: string;
          lot_number: string;
          article_id: string;
          article_name: string;
          production_date: string;
          status: string;
          cut: number;
          unissued: number;
          wip: number;
          good: number;
          reject: number;
          rework: number;
          packed: number;
          last_packed: string | null;
        }[]
      >`
        SELECT l.id, l.lot_number, l.article_id, l.article_name, l.production_date::text AS production_date, l.status,
               x.cut, x.unissued, x.wip, x.good, x.reject, x.rework, x.packed, x.last_packed::text AS last_packed
        ${from} ${filter} ${orderBy(LOT_COLUMNS, query, "l.production_date DESC", "l.lot_key")} ${page(query)}`,
      prisma.$queryRaw<
        {
          total: number;
          cut: number;
          good: number;
          reject: number;
          packed: number;
          to_pack: number;
          in_production: number;
        }[]
      >`
        SELECT count(*)::int AS total, COALESCE(sum(x.cut), 0)::int AS cut, COALESCE(sum(x.good), 0)::int AS good,
               COALESCE(sum(x.reject), 0)::int AS reject, COALESCE(sum(x.packed), 0)::int AS packed,
               COALESCE(sum(x.good - x.packed), 0)::int AS to_pack,
               COALESCE(sum(x.unissued + x.wip + x.rework), 0)::int AS in_production
        ${from} ${filter}`,
    ]);

    return {
      lots: rows.map((row) => ({
        id: row.id,
        lotNumber: row.lot_number,
        article: { id: row.article_id, name: row.article_name },
        articleName: row.article_name,
        productionDate: row.production_date,
        status: row.status,
        cut: row.cut,
        unissued: row.unissued,
        wip: row.wip,
        good: row.good,
        reject: row.reject,
        rework: row.rework,
        packed: row.packed,
        toPack: row.good - row.packed,
        lastPacked: row.last_packed,
        stage: row.unissued + row.wip + row.rework > 0 ? "production" : row.good > row.packed ? "packing" : "done",
      })),
      total: summary!.total,
      summary: {
        lots: summary!.total,
        cut: summary!.cut,
        good: summary!.good,
        reject: summary!.reject,
        packed: summary!.packed,
        toPack: summary!.to_pack,
        inProduction: summary!.in_production,
      },
    };
  },
};
