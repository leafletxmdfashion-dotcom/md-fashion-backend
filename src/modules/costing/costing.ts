import { randomUUID } from "node:crypto";

import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";

import { prisma, Prisma, transaction } from "../../db/prisma";
import { businessDate, calendarAt, factoryToday, monthKeySql } from "../../lib/business-date";
import { lastMonths, type Calendar } from "../../lib/calendar";
import { allRows, sendCsv } from "../../lib/csv-export";
import { errors } from "../../lib/errors";
import {
  columnFilters,
  columnQueryFields,
  contains,
  orderBy,
  page,
  type ColumnQuery,
  type ColumnSpecs,
} from "../../lib/list-query";
import { actorOf, calendarOf, clientMeta } from "../../lib/request";
import { activeAtSeason, throughSeason } from "../../lib/season-query";
import { recordAudit } from "../audit/audit.service";
import { requireAuth } from "../auth/auth.middleware";
import { requirePermission } from "../permissions/permission.middleware";
import type { AuthContext, ClientMeta } from "../sessions/session.types";

// Manufacturing costing per lot. Costs from fabric, cutting, stitching and packing are posted by
// those documents (lot_costs) and are locked here; accessories, printing/embroidery/washing and
// other direct costs are added by hand with what they are for. Nothing is edited: removing a
// hand-added cost posts a reversal. Cost per piece = total ÷ packed (finished Good) pieces:
// provisional while the lot runs, final once it is completed, not available with none packed.
//
// Completing a lot fixes its cost: it is allowed once no work that adds cost is still open (no
// open cutting, nothing with a Jogadi or in rework, no rate pending, something packed). A completed
// lot takes no more postings (stitching, packing, costs: see assertLotOpenForWork) until reopened.

type Db = Prisma.TransactionClient | typeof prisma;

export const MANUAL_KINDS = ["ACCESSORIES", "PROCESSING", "OTHER_DIRECT"] as const;

/** Cost groups as the cost sheet shows them, in order. */
export const COST_GROUPS = [
  { key: "FABRIC", label: "Fabric", kinds: ["FABRIC_CONSUMED", "FABRIC_WASTAGE"] },
  { key: "CUTTING", label: "Cutting", kinds: ["CUTTING_LABOUR"] },
  { key: "STITCHING", label: "Stitching", kinds: ["STITCHING_LABOUR"] },
  { key: "PACKING", label: "Packing", kinds: ["PACKING_LABOUR"] },
  { key: "ACCESSORIES", label: "Accessories", kinds: ["ACCESSORIES"] },
  { key: "PROCESSING", label: "Printing / washing", kinds: ["PROCESSING"] },
  { key: "OTHER_DIRECT", label: "Other direct", kinds: ["OTHER_DIRECT"] },
] as const;

type GroupKey = (typeof COST_GROUPS)[number]["key"];

const KIND_LABEL: Record<string, string> = {
  FABRIC_CONSUMED: "Fabric consumed",
  FABRIC_WASTAGE: "Fabric wastage",
  CUTTING_LABOUR: "Cutting labour",
  STITCHING_LABOUR: "Stitching labour",
  PACKING_LABOUR: "Packing labour",
  ACCESSORIES: "Accessories",
  PROCESSING: "Printing / embroidery / washing",
  OTHER_DIRECT: "Other direct cost",
};

const pad = (prefix: string, number: number) => `${prefix}-${String(number).padStart(4, "0")}`;

const money = (value: string | number | Prisma.Decimal) => new Prisma.Decimal(value).toFixed(2);

/** "44.730000" → "44.73", "3" → "3". */
const qty = (value: string) => new Prisma.Decimal(value).toDecimalPlaces(3).toString();

const pcs = (count: number) => `${count.toLocaleString("en-IN")} piece${count === 1 ? "" : "s"}`;

const LOT_STATUSES = ["DRAFT", "ACTIVE", "COMPLETED", "CANCELLED"] as const;

/** One SQL column per cost group, summed from a lot's costs (alias c). */
const GROUP_SUMS = Prisma.raw(
  COST_GROUPS.map(
    (group) =>
      `COALESCE(sum(c.amount) FILTER (WHERE c.kind IN (${group.kinds.map((kind) => `'${kind}'`).join(", ")})), 0) AS g_${group.key.toLowerCase()}`,
  ).join(",\n           "),
);

/** Per lot: costs by kind and by group, pieces at each stage, cost per packed piece. */
const postingThrough = (alias: string, dateColumn: string, seasonId?: string) => seasonId
  ? Prisma.sql`AND ${throughSeason(`${alias}.season_id`, seasonId)} AND ${Prisma.raw(`${alias}.${dateColumn}`)} <= COALESCE((SELECT end_date FROM seasons WHERE id = ${seasonId}::uuid), 'infinity'::date)`
  : Prisma.empty;
const costThrough = (alias: string, seasonId?: string) => postingThrough(alias, "entry_date", seasonId);

const lotRows = (seasonId?: string) => Prisma.sql`
  SELECT l.id, l.lot_number, l.article_name, l.article_code, l.status, l.source, l.production_date, l.season_id,
         l.created_at, f.name AS fabric_name,
         lower(l.lot_number || ' ' || l.article_name || ' ' || l.article_code) AS haystack,
         COALESCE(c.total, 0) AS total, COALESCE(k.by_kind, '{}'::jsonb) AS by_kind,
         c.g_fabric, c.g_cutting, c.g_stitching, c.g_packing, c.g_accessories, c.g_processing, c.g_other_direct,
         (c.g_cutting + c.g_stitching + c.g_packing) AS labour,
         (c.g_accessories + c.g_processing + c.g_other_direct) AS other,
         COALESCE(o.cut, 0)::int AS cut,
         COALESCE(g.good, 0)::int AS good,
         COALESCE(p.packed, 0)::int AS packed,
         CASE WHEN COALESCE(p.packed, 0) > 0 THEN round(COALESCE(c.total, 0) / p.packed, 2) END AS per_piece
  FROM production_lots l
  LEFT JOIN fabrics f ON f.id = l.fabric_id
  LEFT JOIN LATERAL (
    SELECT sum(c.amount) AS total,
           ${GROUP_SUMS}
    FROM lot_costs c WHERE c.lot_id = l.id ${costThrough("c", seasonId)}
  ) c ON true
  LEFT JOIN LATERAL (
    SELECT jsonb_object_agg(x.kind, x.amount) AS by_kind
    FROM (SELECT c2.kind, sum(c2.amount) AS amount FROM lot_costs c2 WHERE c2.lot_id = l.id ${costThrough("c2", seasonId)} GROUP BY c2.kind) x
  ) k ON true
  LEFT JOIN LATERAL (
    ${seasonId ? Prisma.sql`
      SELECT (SELECT COALESCE(sum(o.accepted_quantity), 0) FROM cutting_outputs o JOIN cutting_batches b ON b.id = o.batch_id
        WHERE o.lot_id = l.id AND b.status IN ('FINALIZED', 'REVERSED') AND ${activeAtSeason("b.reversed_at", seasonId)} ${postingThrough("b", "cutting_date", seasonId)})
        + (SELECT COALESCE(sum(wl.quantity), 0) FROM wastage_entry_lines wl JOIN wastage_entries w ON w.id = wl.entry_id
        WHERE w.lot_id = l.id AND ${activeAtSeason("w.reversed_at", seasonId)} ${postingThrough("w", "entry_date", seasonId)}) AS cut`
      : Prisma.sql`SELECT sum(m.made) AS cut FROM lot_made_pieces m WHERE m.lot_id = l.id`}
  ) o ON true
  LEFT JOIN LATERAL (
    ${seasonId ? Prisma.sql`
      SELECT (SELECT COALESCE(sum(r.good), 0) FROM stitching_receipts r WHERE r.lot_id = l.id
        AND ${activeAtSeason("r.reversed_at", seasonId)} ${postingThrough("r", "receipt_date", seasonId)})
        + (SELECT COALESCE(sum(rr.recovered), 0) FROM rework_resolutions rr
          JOIN rework_items ri ON ri.id = rr.rework_id JOIN stitching_receipts r ON r.id = ri.receipt_id
          WHERE ri.lot_id = l.id AND ${activeAtSeason("r.reversed_at", seasonId)} ${postingThrough("rr", "resolved_on", seasonId)}) AS good`
      : Prisma.sql`SELECT (SELECT COALESCE(sum(good), 0) FROM stitching_receipts WHERE lot_id = l.id AND status = 'POSTED')
         + (SELECT COALESCE(sum(recovered), 0) FROM rework_items WHERE lot_id = l.id AND status <> 'CANCELLED') AS good`}
  ) g ON true
  LEFT JOIN LATERAL (
    SELECT sum(p.pieces) AS packed FROM packing_entries p WHERE p.lot_id = l.id
      AND ${activeAtSeason("p.reversed_at", seasonId)} ${postingThrough("p", "pack_date", seasonId)}
  ) p ON true`;

/** The list's columns: keys match the frontend table, so the same URL drives list, stats and export. */
export const COST_COLUMNS: ColumnSpecs = {
  lot: { type: "text", sql: "t.haystack", sortSql: "lower(t.lot_number)" },
  status: { type: "enum", sql: "t.status", values: LOT_STATUSES },
  source: { type: "enum", sql: "t.source", values: ["CUTTING", "WASTAGE"] },
  date: { type: "date", sql: "t.production_date", seasonSql: "t.season_id", carried: "t.status = 'ACTIVE'" },
  packed: { type: "number", sql: "t.packed" },
  fabric: { type: "number", sql: "t.g_fabric" },
  labour: { type: "number", sql: "t.labour" },
  other: { type: "number", sql: "t.other" },
  total: { type: "number", sql: "t.total" },
  perPiece: { type: "number", sql: "t.per_piece" },
};

const listPage = {
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};

export const lotListSchema = z.object({ ...listPage, ...columnQueryFields(COST_COLUMNS) });

type LotListQuery = z.infer<typeof lotListSchema> & ColumnQuery;

export const addCostSchema = z.strictObject({
  kind: z.enum(MANUAL_KINDS, { error: "Choose what the cost is." }),
  amount: z
    .number({ error: "Enter the amount." })
    .positive("Enter an amount above zero.")
    .max(99_999_999, "Amount is too large.")
    .multipleOf(0.01, "Use at most 2 decimals (paisa)."),
  entryDate: businessDate,
  note: z.string().trim().min(3, "Say what it is for (at least 3 characters).").max(300),
  reference: z
    .string()
    .trim()
    .max(60, "Keep the reference under 60 characters.")
    .nullish()
    .transform((value) => value || null),
});

export const removeSchema = z.strictObject({
  reason: z.string().trim().min(3, "Give a reason (at least 3 characters).").max(300),
});

const reopenSchema = z.strictObject({
  reason: z.string().trim().min(3, "Give a reason (at least 3 characters).").max(300),
});

const idSchema = z.object({ id: z.uuid() });

interface LotRow {
  id: string;
  lot_number: string;
  article_name: string;
  article_code: string;
  status: string;
  source: string;
  production_date: Date;
  /** Null for a lot made from wastage. */
  fabric_name: string | null;
  total: Prisma.Decimal | string;
  by_kind: Record<string, string | number>;
  g_fabric: Prisma.Decimal;
  labour: Prisma.Decimal;
  other: Prisma.Decimal;
  cut: number;
  good: number;
  packed: number;
  per_piece: Prisma.Decimal | null;
}

function summary(row: LotRow) {
  const total = new Prisma.Decimal(row.total);
  const groups = COST_GROUPS.map((group) => ({
    key: group.key,
    label: group.label,
    amount: money(group.kinds.reduce((sum, kind) => sum.plus(row.by_kind[kind] ?? 0), new Prisma.Decimal(0))),
  }));

  return {
    id: row.id,
    lotNumber: row.lot_number,
    article: { code: row.article_code, name: row.article_name },
    fabricName: row.fabric_name,
    source: row.source as "CUTTING" | "WASTAGE",
    productionDate: row.production_date.toISOString().slice(0, 10),
    status: row.status,
    total: money(total),
    groups,
    /** Fabric, labour (cutting + stitching + packing) and other (added by hand), for the list. */
    split: { fabric: money(row.g_fabric), labour: money(row.labour), other: money(row.other) },
    pieces: { cut: row.cut, good: row.good, packed: row.packed },
    /** Null with nothing packed yet: never 0 and never a division by zero. */
    perPiece: row.packed > 0 ? total.dividedBy(row.packed).toFixed(2) : null,
    /** Final once the lot is completed; until then the figure moves as work and costs post. */
    final: row.status === "COMPLETED",
  };
}

async function lotSummary(id: string, seasonId?: string) {
  const [row] = await prisma.$queryRaw<LotRow[]>`SELECT * FROM (${lotRows(seasonId)}) t WHERE t.id = ${id}::uuid`;

  if (!row) throw errors.notFound("Lot");

  return summary(row);
}

// ── Lists, stats and charts over the same filters ──────────────────────────

/** Conditions for the list, its stats and its export. Without a status filter, cancelled lots are left out. */
function lotFilter(query: LotListQuery, options: { withStatus: boolean } = { withStatus: true }) {
  const filters = options.withStatus ? query : { ...query, status: undefined };
  const clauses = columnFilters(COST_COLUMNS, filters);

  if (options.withStatus && !(Array.isArray(query.status) && query.status.length > 0)) {
    const seasonId = typeof query.seasonId === "string" ? query.seasonId : undefined;
    clauses.push(seasonId
      ? Prisma.sql`(t.status <> 'CANCELLED' OR EXISTS (
          SELECT 1 FROM wastage_entries w JOIN seasons s ON s.id = ${seasonId}::uuid AND s.status = 'CLOSED'
          WHERE w.lot_id = t.id AND w.status = 'REVERSED' AND ${activeAtSeason("w.reversed_at", seasonId)}
        ))`
      : Prisma.sql`t.status <> 'CANCELLED'`);
  }

  if (query.search) clauses.push(Prisma.sql`t.haystack LIKE ${contains(query.search)}`);

  return clauses.length ? Prisma.sql`WHERE ${Prisma.join(clauses, " AND ")}` : Prisma.empty;
}

async function list(query: LotListQuery) {
  const filter = lotFilter(query);
  const seasonId = typeof query.seasonId === "string" ? query.seasonId : undefined;
  const order = orderBy(COST_COLUMNS, query, "(t.status = 'COMPLETED'), t.created_at DESC", "t.id");
  const [rows, [count]] = await Promise.all([
    prisma.$queryRaw<LotRow[]>`SELECT * FROM (${lotRows(seasonId)}) t ${filter} ${order} ${page(query)}`,
    prisma.$queryRaw<{ total: number; cost: string }[]>`
      SELECT count(*)::int AS total, COALESCE(sum(t.total), 0)::text AS cost FROM (${lotRows(seasonId)}) t ${filter}`,
  ]);

  return { lots: rows.map(summary), total: count!.total, totalCost: money(count!.cost) };
}

/**
 * Stats and charts for the lots matching the list's filters: totals, cost by group, lots by status
 * (for the tabs, ignoring the status filter) and cost posted per month over the last 12 months.
 */
async function overview(query: LotListQuery, userCalendar: Calendar) {
  const filter = lotFilter(query);
  const seasonId = typeof query.seasonId === "string" ? query.seasonId : undefined;
  // The trend ends at the end of the date filter (a past season), else today.
  const today = typeof query.dateTo === "string" && query.dateTo < factoryToday() ? query.dateTo : factoryToday();
  // The 12 months (in the user's calendar) ending with today's.
  const calendar = calendarAt(userCalendar, today);
  const periods = lastMonths(today, 12, calendar);
  const from = periods[0]!.from;
  const [[totals], statuses, months] = await Promise.all([
    prisma.$queryRaw<
      {
        lots: number;
        completed: number;
        unpacked: number;
        cost: string;
        cut: number;
        good: number;
        packed: number;
        costed: string;
        fabric: string;
        cutting: string;
        stitching: string;
        packing: string;
        accessories: string;
        processing: string;
        other_direct: string;
      }[]
    >`
      SELECT count(*)::int AS lots,
             count(*) FILTER (WHERE t.status = 'COMPLETED')::int AS completed,
             count(*) FILTER (WHERE t.packed = 0)::int AS unpacked,
             COALESCE(sum(t.total), 0)::text AS cost,
             COALESCE(sum(t.cut), 0)::int AS cut, COALESCE(sum(t.good), 0)::int AS good,
             COALESCE(sum(t.packed), 0)::int AS packed,
             COALESCE(sum(t.total) FILTER (WHERE t.packed > 0), 0)::text AS costed,
             COALESCE(sum(t.g_fabric), 0)::text AS fabric, COALESCE(sum(t.g_cutting), 0)::text AS cutting,
             COALESCE(sum(t.g_stitching), 0)::text AS stitching, COALESCE(sum(t.g_packing), 0)::text AS packing,
             COALESCE(sum(t.g_accessories), 0)::text AS accessories,
             COALESCE(sum(t.g_processing), 0)::text AS processing,
             COALESCE(sum(t.g_other_direct), 0)::text AS other_direct
      FROM (${lotRows(seasonId)}) t ${filter}`,
    prisma.$queryRaw<{ status: string; lots: number }[]>`
      SELECT t.status, count(*)::int AS lots FROM (${lotRows(seasonId)}) t ${lotFilter(query, { withStatus: false })}
      GROUP BY t.status`,
    prisma.$queryRaw<({ month: string } & Record<string, string>)[]>`
      SELECT ${monthKeySql(Prisma.sql`c.entry_date`, periods)} AS month,
             ${Prisma.raw(
               COST_GROUPS.map(
                 (group) =>
                   `COALESCE(sum(c.amount) FILTER (WHERE c.kind IN (${group.kinds.map((kind) => `'${kind}'`).join(", ")})), 0)::text AS ${group.key.toLowerCase()}`,
               ).join(", "),
             )}
      FROM lot_costs c
      WHERE c.entry_date >= ${from}::date ${costThrough("c", seasonId)} AND c.lot_id IN (SELECT t.id FROM (${lotRows(seasonId)}) t ${filter})
      GROUP BY 1 ORDER BY 1`,
  ]);
  const t = totals!;
  const groupAmount: Record<GroupKey, string> = {
    FABRIC: t.fabric,
    CUTTING: t.cutting,
    STITCHING: t.stitching,
    PACKING: t.packing,
    ACCESSORIES: t.accessories,
    PROCESSING: t.processing,
    OTHER_DIRECT: t.other_direct,
  };
  const byMonth = new Map(months.map((row) => [row.month, row]));
  const trend = periods.map(({ key: month }) => {
    const row = byMonth.get(month);
    const groups = Object.fromEntries(
      COST_GROUPS.map((group) => [group.key, money(row?.[group.key.toLowerCase()] ?? 0)]),
    ) as Record<GroupKey, string>;

    return {
      month,
      groups,
      total: money(Object.values(groups).reduce((sum, amount) => sum.plus(amount), new Prisma.Decimal(0))),
    };
  });

  return {
    lots: t.lots,
    completed: t.completed,
    /** Lots whose figures can still move (not completed). */
    provisional: t.lots - t.completed,
    /** Lots with nothing packed yet: no cost per piece. */
    unpacked: t.unpacked,
    totalCost: money(t.cost),
    pieces: { cut: t.cut, good: t.good, packed: t.packed },
    /** Cost of the lots that have packed pieces ÷ those pieces; null with none packed. */
    avgPerPiece: t.packed > 0 ? new Prisma.Decimal(t.costed).dividedBy(t.packed).toFixed(2) : null,
    groups: COST_GROUPS.map((group) => ({ key: group.key, label: group.label, amount: money(groupAmount[group.key]) })),
    /** Lots per status with every other filter applied: the counts on the status tabs. */
    statuses: Object.fromEntries(
      LOT_STATUSES.map((status) => [status, statuses.find((row) => row.status === status)?.lots ?? 0]),
    ) as Record<(typeof LOT_STATUSES)[number], number>,
    trend,
    /** The calendar the trend's month keys are in (the user's). */
    calendar,
  };
}

// ── One lot ────────────────────────────────────────────────────────────────

interface LineRow {
  id: string;
  kind: string;
  entry_date: string;
  quantity: string;
  rate: string;
  amount: string;
  note: string | null;
  reference: string | null;
  reversal_of: string | null;
  reversed: boolean;
  created_by: string;
  created_at: Date;
  batch_number: number | null;
  receipt_number: number | null;
  receipt_team: string | null;
  rework_number: number | null;
  packing_number: number | null;
  packing_who: string | null;
  rate_change: boolean;
  original_note: string | null;
}

/** Where an automatic cost came from, e.g. "CUT-0004" or "SR-0012 · Team Ram". */
function sourceOf(row: LineRow): string | null {
  if (row.batch_number) return pad("CUT", row.batch_number);

  if (row.receipt_number) return `${pad("SR", row.receipt_number)}${row.receipt_team ? ` · ${row.receipt_team}` : ""}`;

  if (row.rework_number) return `${pad("RW", row.rework_number)} recovered`;

  if (row.packing_number) return `${pad("PK", row.packing_number)}${row.packing_who ? ` · ${row.packing_who}` : ""}`;

  return row.rate_change ? "Rate change" : null;
}

/** Every cost line of a lot with where it came from, oldest first. */
async function lines(lotId: string, seasonId?: string) {
  const rows = await prisma.$queryRaw<LineRow[]>`
    SELECT c.id, c.kind, c.entry_date::text AS entry_date, c.quantity::text AS quantity, c.rate::text AS rate,
           c.amount::text AS amount, c.note, c.reference, c.reversal_of,
           EXISTS (SELECT 1 FROM lot_costs r WHERE r.reversal_of = c.id ${costThrough("r", seasonId)}) AS reversed,
           u.name AS created_by, c.created_at,
           b.number AS batch_number, sr.number AS receipt_number, si.team_name AS receipt_team,
           ri.number AS rework_number, pe.number AS packing_number,
           COALESCE(pe.team_name, pe.packer_name, 'No packing pay') AS packing_who, (rc.id IS NOT NULL) AS rate_change,
           o.note AS original_note
    FROM lot_costs c
    JOIN users u ON u.id = c.created_by
    LEFT JOIN cutting_batches b ON b.id = c.batch_id
    LEFT JOIN stitching_receipts sr ON sr.id = c.source_id
    LEFT JOIN stitching_issues si ON si.id = sr.issue_id
    LEFT JOIN rework_resolutions rr ON rr.id = c.source_id
    LEFT JOIN rework_items ri ON ri.id = rr.rework_id
    LEFT JOIN packing_entries pe ON pe.id = c.source_id
    LEFT JOIN rate_changes rc ON rc.id = c.source_id
    LEFT JOIN lot_costs o ON o.id = c.reversal_of
    WHERE c.lot_id = ${lotId}::uuid ${costThrough("c", seasonId)}
    ORDER BY c.entry_date, c.seq`;

  return rows.map((row) => {
    const manual = (MANUAL_KINDS as readonly string[]).includes(row.kind);
    const quantity = qty(row.quantity);

    return {
      id: row.id,
      kind: row.kind,
      group: COST_GROUPS.find((group) => (group.kinds as readonly string[]).includes(row.kind))?.key ?? null,
      label: KIND_LABEL[row.kind] ?? row.kind,
      date: row.entry_date,
      /** What it is: the typed note, or the document it came from with quantity × rate. */
      description: manual
        ? (row.note ?? row.original_note ?? "")
        : [sourceOf(row), quantity !== "0" ? `${quantity} @ Rs ${money(row.rate)}` : null].filter(Boolean).join(" · "),
      reference: row.reference,
      amount: money(row.amount),
      source: manual ? ("MANUAL" as const) : ("AUTO" as const),
      reversal: row.reversal_of !== null,
      reversed: row.reversed,
      removable: !seasonId && manual && row.reversal_of === null && !row.reversed,
      createdBy: row.created_by,
      createdAt: row.created_at,
    };
  });
}

/**
 * Whether a lot can be completed: blockers stop it (work that can still add cost), warnings do not
 * (pieces left over that will not count). Used by the cost sheet and by every way of completing.
 */
export async function completionOf(db: Db, lotId: string) {
  const [state] = await db.$queryRaw<
    {
      lot_number: string;
      status: string;
      open_cuttings: number;
      unissued: number;
      wip: number;
      rework: number;
      stitch_rates: number;
      pack_rates: number;
      cutting_rates: number;
      good: number;
      packed: number;
    }[]
  >`
    SELECT l.lot_number, l.status,
      (SELECT count(*) FROM cutting_batches WHERE lot_id = l.id AND status IN ('DRAFT', 'ISSUED'))::int AS open_cuttings,
      COALESCE((SELECT sum(unissued) FROM lot_made_pieces WHERE lot_id = l.id), 0)::int AS unissued,
      COALESCE((SELECT sum(sl.quantity - sl.received) FROM stitching_issue_lines sl
                JOIN stitching_issues si ON si.id = sl.issue_id AND si.status = 'POSTED' WHERE si.lot_id = l.id), 0)::int AS wip,
      COALESCE((SELECT sum(quantity - recovered - failed) FROM rework_items
                WHERE lot_id = l.id AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')), 0)::int AS rework,
      (SELECT count(*) FROM stitching_issues WHERE lot_id = l.id AND status = 'POSTED' AND rate IS NULL)::int AS stitch_rates,
      (SELECT count(*) FROM packing_entries WHERE lot_id = l.id AND status = 'POSTED' AND pay_mode = 'ASSIGNED' AND rate IS NULL)::int AS pack_rates,
      (SELECT count(*) FROM cutting_batches b WHERE b.lot_id = l.id AND b.status = 'FINALIZED' AND b.season_pay AND b.total_accepted_pieces > 0
         AND b.season_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM lot_costs c WHERE c.batch_id = b.id AND c.kind = 'CUTTING_LABOUR'
                         AND c.reversal_of IS NULL AND NOT EXISTS (SELECT 1 FROM lot_costs r WHERE r.reversal_of = c.id))
      )::int AS cutting_rates,
      ((SELECT COALESCE(sum(good), 0) FROM stitching_receipts WHERE lot_id = l.id AND status = 'POSTED')
        + (SELECT COALESCE(sum(recovered), 0) FROM rework_items WHERE lot_id = l.id AND status <> 'CANCELLED'))::int AS good,
      COALESCE((SELECT sum(pieces) FROM packing_entries WHERE lot_id = l.id AND status = 'POSTED'), 0)::int AS packed
    FROM production_lots l WHERE l.id = ${lotId}::uuid`;

  if (!state) throw errors.notFound("Lot");

  const blockers: string[] = [];
  const warnings: string[] = [];

  if (state.status === "COMPLETED") blockers.push(`${state.lot_number} is already completed.`);
  else if (state.status === "CANCELLED") blockers.push(`${state.lot_number} is cancelled.`);
  else if (state.status === "DRAFT") blockers.push(`${state.lot_number} has not been cut yet.`);

  if (state.open_cuttings > 0) blockers.push("A cutting is still open: finalize or delete it.");

  if (state.wip > 0) blockers.push(`${pcs(state.wip)} still with Jogadi: receive them first.`);

  if (state.rework > 0) blockers.push(`${pcs(state.rework)} still in rework: fix or fail them first.`);

  if (state.stitch_rates + state.pack_rates > 0) {
    blockers.push(
      `${state.stitch_rates + state.pack_rates} ${state.stitch_rates + state.pack_rates === 1 ? "rate is" : "rates are"} still pending (stitching or packing): set them so the pay is in the cost.`,
    );
  }

  if (state.cutting_rates > 0) {
    blockers.push("The cutting rate for this item is not set for its season yet: set it on the Cutting pay page.");
  }

  if (state.packed === 0) blockers.push("Nothing is packed yet, so there is no cost per piece.");

  if (state.unissued > 0) warnings.push(`${pcs(state.unissued)} cut but never given to stitching will not count.`);

  if (state.good > state.packed) {
    warnings.push(`${pcs(state.good - state.packed)} Good but not packed will not count in the cost per piece.`);
  }

  return { canComplete: blockers.length === 0, blockers, warnings };
}

/** Refuses work on a completed lot: its cost is final until it is reopened. */
export function assertLotOpenForWork(lot: { lot_number: string; status: string }): void {
  if (lot.status === "COMPLETED") {
    throw errors.conflict(
      `${lot.lot_number} is completed, so its pieces and cost are final. Reopen it on the Costing page first.`,
    );
  }
}

async function lockCostLot(tx: Prisma.TransactionClient, lotId: string) {
  const [lot] = await tx.$queryRaw<{ status: string; lot_number: string }[]>`
    SELECT status, lot_number FROM production_lots WHERE id = ${lotId}::uuid FOR UPDATE`;

  if (!lot) throw errors.notFound("Lot");

  return lot;
}

async function sheet(lotId: string, seasonId?: string) {
  const [lot, costLines, completion] = await Promise.all([
    lotSummary(lotId, seasonId),
    lines(lotId, seasonId),
    completionOf(prisma, lotId),
  ]);

  return { lot, lines: costLines, completion };
}

async function addCost(actor: AuthContext, lotId: string, input: z.infer<typeof addCostSchema>, meta: ClientMeta) {
  await transaction(async (tx) => {
    const lot = await lockCostLot(tx, lotId);

    if (lot.status === "CANCELLED") throw errors.conflict(`${lot.lot_number} is cancelled.`);

    assertLotOpenForWork(lot);

    const cost = await tx.lotCost.create({
      data: {
        lotId,
        sourceId: randomUUID(),
        kind: input.kind,
        entryDate: new Date(input.entryDate),
        quantity: 1,
        rate: input.amount,
        amount: input.amount,
        note: input.note,
        reference: input.reference,
        createdById: actor.user.id,
      },
      select: { id: true },
    });

    await recordAudit(tx, {
      type: "LOT_COST_ADDED",
      actorUserId: actor.user.id,
      sessionId: actor.sessionId,
      meta,
      metadata: { lotId, costId: cost.id, kind: input.kind, amount: money(input.amount), note: input.note },
    });
  });

  return sheet(lotId);
}

/** Removes a hand-added cost with an opposite row; costs posted by documents follow their documents. */
async function removeCost(actor: AuthContext, id: string, reason: string, meta: ClientMeta) {
  const lotId = await transaction(async (tx) => {
    const found = await tx.lotCost.findUnique({ where: { id }, select: { lotId: true } });

    if (!found) throw errors.notFound("Cost");

    assertLotOpenForWork(await lockCostLot(tx, found.lotId));

    const [cost] = await tx.$queryRaw<
      {
        lot_id: string;
        kind: string;
        amount: string;
        quantity: string;
        rate: string;
        source_id: string;
        reversal_of: string | null;
      }[]
    >`SELECT lot_id, kind, amount::text AS amount, quantity::text AS quantity, rate::text AS rate, source_id,
             reversal_of
      FROM lot_costs WHERE id = ${id}::uuid FOR UPDATE`;

    if (!(MANUAL_KINDS as readonly string[]).includes(cost!.kind) || cost!.reversal_of) {
      throw errors.conflict("Only costs added by hand can be removed here; the rest follow their documents.");
    }

    if (await tx.lotCost.findFirst({ where: { reversalOfId: id }, select: { id: true } })) {
      throw errors.conflict("This cost has already been removed.");
    }

    await tx.lotCost.create({
      data: {
        lotId: cost!.lot_id,
        sourceId: cost!.source_id,
        kind: cost!.kind,
        entryDate: new Date(factoryToday()),
        quantity: new Prisma.Decimal(cost!.quantity).negated(),
        rate: cost!.rate,
        amount: new Prisma.Decimal(cost!.amount).negated(),
        reversalOfId: id,
        note: `Removed: ${reason}`.slice(0, 300),
        createdById: actor.user.id,
      },
    });
    await recordAudit(tx, {
      type: "LOT_COST_REMOVED",
      actorUserId: actor.user.id,
      sessionId: actor.sessionId,
      meta,
      metadata: { lotId: cost!.lot_id, costId: id, kind: cost!.kind, amount: money(cost!.amount), reason },
    });

    return cost!.lot_id;
  });

  return sheet(lotId);
}

/** Completes a lot: its cost per piece becomes final, and it takes no more work until reopened. */
async function complete(actor: AuthContext, lotId: string, meta: ClientMeta) {
  await transaction(async (tx) => {
    await lockCostLot(tx, lotId);

    const check = await completionOf(tx, lotId);

    if (!check.canComplete) throw errors.conflict(check.blockers.join(" "));

    await tx.productionLot.update({ where: { id: lotId }, data: { status: "COMPLETED" } });

    const lot = await lotSummaryTx(tx, lotId);

    await recordAudit(tx, {
      type: "LOT_COMPLETED",
      actorUserId: actor.user.id,
      sessionId: actor.sessionId,
      meta,
      metadata: { lotId, total: lot.total, packed: lot.packed, perPiece: lot.perPiece },
    });
  });

  return sheet(lotId);
}

async function lotSummaryTx(tx: Prisma.TransactionClient, lotId: string) {
  const [row] = await tx.$queryRaw<{ total: string; packed: number }[]>`
    SELECT COALESCE((SELECT sum(amount) FROM lot_costs WHERE lot_id = ${lotId}::uuid), 0)::text AS total,
           COALESCE((SELECT sum(pieces) FROM packing_entries WHERE lot_id = ${lotId}::uuid AND status = 'POSTED'), 0)::int AS packed`;

  return {
    total: money(row!.total),
    packed: row!.packed,
    perPiece: row!.packed > 0 ? new Prisma.Decimal(row!.total).dividedBy(row!.packed).toFixed(2) : null,
  };
}

/** Reopens a completed lot so work and costs can post again; its cost per piece is provisional again. */
async function reopen(actor: AuthContext, lotId: string, reason: string, meta: ClientMeta) {
  await transaction(async (tx) => {
    const lot = await lockCostLot(tx, lotId);

    if (lot.status !== "COMPLETED") throw errors.conflict(`${lot.lot_number} is not completed.`);

    await tx.productionLot.update({ where: { id: lotId }, data: { status: "ACTIVE" } });
    await recordAudit(tx, {
      type: "LOT_REOPENED",
      actorUserId: actor.user.id,
      sessionId: actor.sessionId,
      meta,
      metadata: { lotId, reason },
    });
  });

  return sheet(lotId);
}

export const costingService = { list, overview, sheet, addCost, removeCost, complete, reopen };

const idOf = (req: Request) => idSchema.parse(req.params).id;

// SAFETY: column params are validated by the schema; their keys are dynamic.
const listQuery = (req: Request) => lotListSchema.parse(req.query) as LotListQuery;

export function costingRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  // The whole module is money.
  const view = requirePermission("costing.view");
  const manage = requirePermission("costing.manage");
  // Completing or reopening a lot is a production decision, as on the lot itself.
  const production = requirePermission("production.manage");

  router.get("/lots", view, (async (req, res) => {
    res.json({ success: true, data: await list(listQuery(req)) });
  }) satisfies RequestHandler);

  router.get("/overview", view, (async (req, res) => {
    res.json({ success: true, data: await overview(listQuery(req), calendarOf(req)) });
  }) satisfies RequestHandler);

  router.get("/lots/export", view, (async (req, res) => {
    const { lots } = await list(allRows(listQuery(req)));
    type Lot = (typeof lots)[number];
    const group = (key: string) => (lot: Lot) => lot.groups.find((item) => item.key === key)?.amount ?? "0.00";

    sendCsv(
      req,
      res,
      "lot-costing",
      [
        { header: "Lot", value: (lot: Lot) => lot.lotNumber },
        { header: "Item / design", value: (lot: Lot) => lot.article.name },
        { header: "Item code", value: (lot: Lot) => lot.article.code },
        { header: "Made from", value: (lot: Lot) => (lot.source === "WASTAGE" ? "Wastage" : (lot.fabricName ?? "")) },
        { header: "Date", value: (lot: Lot) => lot.productionDate },
        { header: "Status", value: (lot: Lot) => lot.status },
        { header: "Cut", value: (lot: Lot) => lot.pieces.cut },
        { header: "Good", value: (lot: Lot) => lot.pieces.good },
        { header: "Packed", value: (lot: Lot) => lot.pieces.packed },
        ...COST_GROUPS.map((item) => ({ header: item.label, value: group(item.key) })),
        { header: "Total cost", value: (lot: Lot) => lot.total },
        { header: "Cost per piece", value: (lot: Lot) => lot.perPiece },
        { header: "Final", value: (lot: Lot) => lot.final },
      ],
      lots,
      (lot) => lot.id,
    );
  }) satisfies RequestHandler);

  router.get("/lots/:id", view, (async (req, res) => {
    const { seasonId } = z.object({ seasonId: z.uuid().optional() }).parse(req.query);
    res.json({ success: true, data: await sheet(idOf(req), seasonId) });
  }) satisfies RequestHandler);

  router.post("/lots/:id/costs", view, manage, (async (req, res) => {
    const data = await addCost(actorOf(req), idOf(req), addCostSchema.parse(req.body), clientMeta(req));

    res.status(201).json({ success: true, data });
  }) satisfies RequestHandler);

  router.post("/lots/:id/complete", view, production, (async (req, res) => {
    res.json({ success: true, data: await complete(actorOf(req), idOf(req), clientMeta(req)) });
  }) satisfies RequestHandler);

  router.post("/lots/:id/reopen", view, production, (async (req, res) => {
    const { reason } = reopenSchema.parse(req.body);

    res.json({ success: true, data: await reopen(actorOf(req), idOf(req), reason, clientMeta(req)) });
  }) satisfies RequestHandler);

  router.post("/costs/:id/remove", view, manage, (async (req, res) => {
    const { reason } = removeSchema.parse(req.body);

    res.json({ success: true, data: await removeCost(actorOf(req), idOf(req), reason, clientMeta(req)) });
  }) satisfies RequestHandler);

  return router;
}
