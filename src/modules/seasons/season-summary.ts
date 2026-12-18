import { prisma, Prisma } from "../../db/prisma";
import { activeAtSeason, billedAtSeason, rateAtSeason } from "../../lib/season-query";
import { CATEGORY_LABEL, label } from "../../lib/labels";
import type { Permission } from "../permissions/permission.types";

// A season's work, area by area, for its summary page: purchases, the fabric ledger, cutting,
// stitching, rework and rejects, packing, the godown, people's balances and costs. Everything is
// read from postings dated inside the season (closed seasons are locked, so these never change).
// Each "other" column is the rest of the movement (closing − opening − named flows), so every row
// always adds up. A section is null when the user may not see it; money is null without its right.

type Can = (permission: Permission) => boolean;

/** Every query casts its columns to text, int or float8, so a cell is one of these. */
type Cell = string | number | null;

type Row = Record<string, Cell>;

const num = (value: Cell | undefined) => (value === null || value === undefined ? 0 : Number(value));

const round = (value: number) => Math.round(value * 1000) / 1000;

/** Postgres numerics arrive as strings: every column except the text ones becomes a number. */
const numbers = (rows: Row[], text: string[]) =>
  rows.map(
    (row) =>
      // SAFETY: each column is either named in `text` (kept as the string it is) or turned into a
      // number just above, so the row holds exactly those two kinds of value.
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, text.includes(key) || value === null ? value : num(value)]),
      ) as Record<string, number> & Record<string, string>,
  );

const unit = (value: Cell | undefined) => (value === "METER" ? "m" : "kg");

export async function seasonSections(seasonId: string, from: string, to: string, can: Can) {
  const seasonColumn = (column: string) => Prisma.raw(column.includes(".") ? `${column.split(".")[0]}.season_id` : "season_id");
  const inSeason = (column: string) => Prisma.sql`${seasonColumn(column)} = ${seasonId}::uuid AND ${Prisma.raw(column)} BETWEEN ${from}::date AND ${to}::date`;
  const beforeSeason = (column: string) => Prisma.sql`(
    ${seasonColumn(column)} IN (SELECT id FROM seasons WHERE number < (SELECT number FROM seasons WHERE id = ${seasonId}::uuid))
    OR (${seasonColumn(column)} IS NULL AND ${Prisma.raw(column)} < ${from}::date))`;
  const throughSeason = (column: string) => Prisma.sql`(
    ${seasonColumn(column)} IN (SELECT id FROM seasons WHERE number <= (SELECT number FROM seasons WHERE id = ${seasonId}::uuid))
    OR (${seasonColumn(column)} IS NULL AND ${Prisma.raw(column)} < ${from}::date))
    AND ${Prisma.raw(column)} <= ${to}::date`;
  const cost = can("costing.view");
  const pay = can("payments.view");
  const fabricView = can("fabric.view");
  const production = can("production.view");
  const stitchingView = can("stitching.view");

  const [
    purchases,
    fabric,
    cuttingItems,
    cuttingMasters,
    stitching,
    quality,
    reasons,
    packing,
    godown,
    people,
    costs,
    carried,
  ] = await Promise.all([
      fabricView
        ? prisma.$queryRaw<Row[]>`
            SELECT f.name AS fabric, f.unit, count(*)::int AS purchases, count(DISTINCT i.supplier)::int AS suppliers,
                   sum(i.quantity)::float8 AS quantity, sum(i.amount) FILTER (WHERE ${billedAtSeason("i", seasonId)})::float8 AS amount,
                   (count(*) FILTER (WHERE NOT ${billedAtSeason("i", seasonId)}))::int AS "pendingBills"
            FROM fabric_inwards i JOIN fabrics f ON f.id = i.fabric_id
            WHERE ${activeAtSeason("i.reversed_at", seasonId)} AND ${inSeason("i.inward_date")}
            GROUP BY f.id ORDER BY sum(i.quantity) DESC`
        : null,
      fabricView
        ? prisma.$queryRaw<Row[]>`
            SELECT f.name AS fabric, f.unit,
                   COALESCE(sum(m.qty_in - m.qty_out) FILTER (WHERE ${beforeSeason("m.movement_date")}), 0)::float8 AS opening,
                   COALESCE(sum(m.qty_in - m.qty_out) FILTER (WHERE m.type LIKE 'PURCHASE%' AND ${inSeason("m.movement_date")}), 0)::float8 AS bought,
                   COALESCE(-sum(m.qty_in - m.qty_out) FILTER (WHERE m.type LIKE 'CUTTING%' AND ${inSeason("m.movement_date")}), 0)::float8 AS "toCutting",
                   COALESCE(sum(m.qty_in - m.qty_out), 0)::float8 AS closing
            FROM fabrics f JOIN fabric_movements m ON m.fabric_id = f.id
            WHERE ${throughSeason("m.movement_date")}
            GROUP BY f.id
            HAVING bool_or(${inSeason("m.movement_date")}) OR sum(m.qty_in - m.qty_out) <> 0
            ORDER BY f.name`
        : null,
      production
        ? prisma.$queryRaw<Row[]>`
            SELECT l.article_name AS item, count(*)::int AS cuttings, count(DISTINCT b.lot_id)::int AS lots,
                   sum(b.total_issued_kg)::float8 AS issued, sum(b.total_consumed_kg)::float8 AS used,
                   sum(b.total_wastage_kg)::float8 AS wastage, sum(b.total_accepted_pieces)::int AS pieces
            FROM cutting_batches b JOIN production_lots l ON l.id = b.lot_id
            WHERE b.status IN ('FINALIZED', 'REVERSED') AND ${activeAtSeason("b.reversed_at", seasonId)} AND ${inSeason("b.cutting_date")}
            GROUP BY l.article_name ORDER BY sum(b.total_accepted_pieces) DESC`
        : null,
      production
        ? prisma.$queryRaw<Row[]>`
            SELECT COALESCE(max(k.name), 'Not named') AS master, count(*)::int AS cuttings,
                   sum(b.total_consumed_kg)::float8 AS used, sum(b.total_wastage_kg)::float8 AS wastage,
                   sum(b.total_accepted_pieces)::int AS pieces
            FROM cutting_batches b LEFT JOIN karigars k ON k.id = b.cutting_master_id
            WHERE b.status IN ('FINALIZED', 'REVERSED') AND ${activeAtSeason("b.reversed_at", seasonId)} AND ${inSeason("b.cutting_date")}
            GROUP BY b.cutting_master_id ORDER BY sum(b.total_accepted_pieces) DESC`
        : null,
      stitchingView
        ? prisma.$queryRaw<Row[]>`
            WITH issued AS (
              SELECT COALESCE(i.team_id, i.karigar_id, i.id) AS id, max(i.team_name) AS holder, sum(il.quantity) AS issued
              FROM stitching_issues i JOIN stitching_issue_lines il ON il.issue_id = i.id
              WHERE ${activeAtSeason("i.reversed_at", seasonId)} AND ${inSeason("i.issue_date")}
              GROUP BY 1
            ), back AS (
              SELECT COALESCE(i.team_id, i.karigar_id, i.id) AS id, max(i.team_name) AS holder, sum(t.received) AS received,
                     sum(t.good) AS good, sum(t.rework) AS rework, sum(t.reject) AS reject,
                     COALESCE(sum(r.good * (${rateAtSeason("i", "STITCHING_ISSUE", seasonId)})), 0) AS earned
              FROM stitching_receipts r JOIN stitching_issues i ON i.id = r.issue_id
              JOIN LATERAL (SELECT sum(received) AS received, sum(good) AS good, sum(rework) AS rework,
                                   sum(reject) AS reject
                            FROM stitching_receipt_lines WHERE receipt_id = r.id) t ON true
              WHERE ${activeAtSeason("r.reversed_at", seasonId)} AND ${inSeason("r.receipt_date")}
              GROUP BY 1
            )
            SELECT COALESCE(b.holder, a.holder) AS holder, COALESCE(a.issued, 0)::int AS issued,
                   COALESCE(b.received, 0)::int AS received, COALESCE(b.good, 0)::int AS good,
                   COALESCE(b.rework, 0)::int AS rework, COALESCE(b.reject, 0)::int AS reject,
                   COALESCE(b.earned, 0)::float8 AS earned
            FROM issued a FULL JOIN back b ON b.id = a.id
            ORDER BY 4 DESC, 1`
        : null,
      stitchingView
        ? prisma.$queryRaw<Row[]>`
            WITH lines AS (
              SELECT rl.received, rl.rework, rl.reject FROM stitching_receipt_lines rl
              JOIN stitching_receipts r ON r.id = rl.receipt_id AND ${activeAtSeason("r.reversed_at", seasonId)}
              WHERE ${inSeason("r.receipt_date")}
            ), resolved AS (
              SELECT rr.recovered, rr.failed FROM rework_resolutions rr
              JOIN rework_items ri ON ri.id = rr.rework_id AND ri.status <> 'CANCELLED'
              WHERE ${inSeason("rr.resolved_on")}
            )
            SELECT (SELECT COALESCE(sum(received), 0) FROM lines)::int AS received,
                   (SELECT COALESCE(sum(rework), 0) FROM lines)::int AS "sentToRework",
                   (SELECT COALESCE(sum(reject), 0) FROM lines)::int AS rejected,
                   (SELECT COALESCE(sum(recovered), 0) FROM resolved)::int AS recovered,
                   (SELECT COALESCE(sum(failed), 0) FROM resolved)::int AS failed`
        : null,
      stitchingView
        ? prisma.$queryRaw<Row[]>`
            SELECT stage, reason, sum(pieces)::int AS pieces FROM (
              SELECT 'Stitching receipt' AS stage, COALESCE(rl.reject_reason, 'No reason given') AS reason,
                     rl.reject AS pieces
              FROM stitching_receipt_lines rl JOIN stitching_receipts r ON r.id = rl.receipt_id AND ${activeAtSeason("r.reversed_at", seasonId)}
              WHERE rl.reject > 0 AND ${inSeason("r.receipt_date")}
              UNION ALL
              SELECT 'Rework failed', COALESCE(rr.failed_reason, 'No reason given'), rr.failed
              FROM rework_resolutions rr JOIN rework_items ri ON ri.id = rr.rework_id AND ri.status <> 'CANCELLED'
              WHERE rr.failed > 0 AND ${inSeason("rr.resolved_on")}
            ) x GROUP BY stage, reason ORDER BY 3 DESC LIMIT 10`
        : null,
      can("packing.view")
        ? prisma.$queryRaw<Row[]>`
            SELECT max(COALESCE(e.team_name, e.packer_name, 'No packing pay')) AS team, count(*)::int AS entries,
                   count(DISTINCT e.lot_id)::int AS lots, sum(e.pieces)::int AS pieces,
                   COALESCE(sum(e.pieces * (${rateAtSeason("e", "PACKING_ENTRY", seasonId)})), 0)::float8 AS earned,
                   (count(*) FILTER (WHERE e.pay_mode = 'ASSIGNED' AND (${rateAtSeason("e", "PACKING_ENTRY", seasonId)}) IS NULL))::int AS "ratePending"
            FROM packing_entries e
            WHERE ${activeAtSeason("e.reversed_at", seasonId)} AND ${inSeason("e.pack_date")}
            GROUP BY COALESCE(e.team_id, e.packer_id) ORDER BY 4 DESC`
        : null,
      can("godown.view")
        ? prisma.$queryRaw<Row[]>`
            SELECT a.name AS item, a.code,
                   COALESCE(sum(m.qty_in - m.qty_out) FILTER (WHERE ${beforeSeason("m.movement_date")}), 0)::int AS opening,
                   COALESCE(sum(m.qty_in - m.qty_out) FILTER (WHERE m.type LIKE 'PACK%' AND ${inSeason("m.movement_date")}), 0)::int AS packed,
                   COALESCE(sum(m.qty_in - m.qty_out) FILTER (WHERE m.type LIKE 'IMPORT%' AND ${inSeason("m.movement_date")}), 0)::int AS imported,
                   COALESCE(-sum(m.qty_in - m.qty_out) FILTER (WHERE m.type LIKE 'DISPATCH%' AND ${inSeason("m.movement_date")}), 0)::int AS dispatched,
                   COALESCE(sum(m.qty_in - m.qty_out), 0)::int AS closing
            FROM godown_movements m JOIN articles a ON a.id = m.article_id
            WHERE ${throughSeason("m.movement_date")}
            GROUP BY a.id
            HAVING bool_or(${inSeason("m.movement_date")}) OR sum(m.qty_in - m.qty_out) <> 0
            ORDER BY a.name`
        : null,
      pay
        ? prisma.$queryRaw<Row[]>`
            SELECT k.name AS person, k.category,
                   COALESCE(sum(l.amount) FILTER (WHERE ${beforeSeason("l.entry_date")}), 0)::float8 AS opening,
                   COALESCE(sum(l.amount) FILTER (WHERE l.type IN ('EARNING', 'EARNING_REVERSAL')
                     AND ${inSeason("l.entry_date")}), 0)::float8 AS earned,
                   COALESCE(-sum(l.amount) FILTER (WHERE l.type = 'PAYMENT' AND ${inSeason("l.entry_date")}), 0)::float8 AS paid,
                   COALESCE(sum(l.amount), 0)::float8 AS closing
            FROM karigars k JOIN karigar_ledger l ON l.karigar_id = k.id
            WHERE ${throughSeason("l.entry_date")}
            GROUP BY k.id
            HAVING bool_or(${inSeason("l.entry_date")}) OR sum(l.amount) <> 0
            ORDER BY sum(l.amount) DESC, k.name`
        : null,
      cost
        ? prisma.$queryRaw<Row[]>`
            SELECT kind, sum(amount)::float8 AS amount FROM lot_costs
            WHERE ${inSeason("entry_date")} GROUP BY kind ORDER BY sum(amount) DESC`
        : null,
      production ? carriedWork(seasonId, from, to) : null,
    ]);

  return {
    purchases:
      purchases &&
      numbers(purchases, ["fabric", "unit"]).map((row) => ({
        ...row,
        unit: unit(row.unit),
        amount: cost ? row.amount : null,
      })),
    fabric:
      fabric &&
      numbers(fabric, ["fabric", "unit"]).map((row) => ({
        ...row,
        unit: unit(row.unit),
        other: round(num(row.closing) - num(row.opening) - num(row.bought) + num(row.toCutting)),
      })),
    cutting: cuttingItems && {
      byItem: numbers(cuttingItems, ["item"]),
      byMaster: numbers(cuttingMasters ?? [], ["master"]),
    },
    stitching: stitching && numbers(stitching, ["holder"]).map((row) => ({ ...row, earned: pay ? row.earned : null })),
    quality: quality && { ...numbers(quality, [])[0]!, reasons: numbers(reasons ?? [], ["stage", "reason"]) },
    packing: packing && numbers(packing, ["team"]).map((row) => ({ ...row, earned: pay ? row.earned : null })),
    godown:
      godown &&
      numbers(godown, ["item", "code"]).map((row) => ({
        ...row,
        other: num(row.closing) - num(row.opening) - num(row.packed) - num(row.imported) + num(row.dispatched),
      })),
    payments:
      people &&
      numbers(people, ["person", "category"]).map((row) => ({
        ...row,
        category: label(CATEGORY_LABEL, row.category),
        other: round(num(row.closing) - num(row.opening) - num(row.earned) + num(row.paid)),
      })),
    costs: costs && numbers(costs, ["kind"]),
    carried: carried && numbers(carried, ["lotId", "lot", "item"]),
  };
}

/**
 * Work in hand on each lot the day before the season started (carried in from the season before)
 * and on its last day (or today): cut but not issued, with Jogadi, in rework, Good waiting to pack.
 * One pass over every dated piece movement; only lots that had work in hand at the start.
 */
function carriedWork(seasonId: string, from: string, to: string) {
  const before = Prisma.sql`(season_id IN (SELECT id FROM seasons WHERE number < (SELECT number FROM seasons WHERE id = ${seasonId}::uuid)) OR (season_id IS NULL AND day < ${from}::date))
    AND (reversed_at IS NULL OR reversed_at > COALESCE(
      (SELECT closed_at FROM seasons WHERE number < (SELECT number FROM seasons WHERE id = ${seasonId}::uuid) ORDER BY number DESC LIMIT 1),
      (SELECT started_at FROM seasons WHERE id = ${seasonId}::uuid)))`;
  const through = Prisma.sql`(season_id IN (SELECT id FROM seasons WHERE number <= (SELECT number FROM seasons WHERE id = ${seasonId}::uuid)) OR (season_id IS NULL AND day < ${from}::date)) AND day <= ${to}::date AND ${activeAtSeason("reversed_at", seasonId)}`;
  return prisma.$queryRaw<Row[]>`
    WITH moves AS (
      SELECT o.lot_id, b.cutting_date AS day, b.season_id, o.accepted_quantity AS made, 0 AS issued, 0 AS received, 0 AS good,
             0 AS rework, 0 AS resolved, 0 AS recovered, 0 AS packed, b.reversed_at
      FROM cutting_outputs o JOIN cutting_batches b ON b.id = o.batch_id AND b.status IN ('FINALIZED', 'REVERSED')
      UNION ALL
      SELECT e.lot_id, e.entry_date, e.season_id, l.quantity, 0, 0, 0, 0, 0, 0, 0, e.reversed_at
      FROM wastage_entry_lines l JOIN wastage_entries e ON e.id = l.entry_id
      UNION ALL
      SELECT i.lot_id, i.issue_date, i.season_id, 0, il.quantity, 0, 0, 0, 0, 0, 0, i.reversed_at
      FROM stitching_issue_lines il JOIN stitching_issues i ON i.id = il.issue_id
      UNION ALL
      SELECT r.lot_id, r.receipt_date, r.season_id, 0, 0, rl.received, rl.good, 0, 0, 0, 0, r.reversed_at
      FROM stitching_receipt_lines rl JOIN stitching_receipts r ON r.id = rl.receipt_id
      UNION ALL
      SELECT ri.lot_id, r.receipt_date, r.season_id, 0, 0, 0, 0, ri.quantity, 0, 0, 0, r.reversed_at
      FROM rework_items ri JOIN stitching_receipts r ON r.id = ri.receipt_id
      UNION ALL
      SELECT ri.lot_id, rr.resolved_on, rr.season_id, 0, 0, 0, 0, 0, rr.recovered + rr.failed, rr.recovered, 0, r.reversed_at
      FROM rework_resolutions rr JOIN rework_items ri ON ri.id = rr.rework_id
      JOIN stitching_receipts r ON r.id = ri.receipt_id
      UNION ALL
      SELECT e.lot_id, e.pack_date, e.season_id, 0, 0, 0, 0, 0, 0, 0, e.pieces, e.reversed_at
      FROM packing_entries e
    ), totals AS (
      SELECT lot_id,
             sum(made - issued) FILTER (WHERE ${before}) AS not_issued,
             sum(issued - received) FILTER (WHERE ${before}) AS with_jogadi,
             sum(rework - resolved) FILTER (WHERE ${before}) AS in_rework,
             sum(good + recovered - packed) FILTER (WHERE ${before}) AS to_pack,
             sum(made - issued) FILTER (WHERE ${through}) AS not_issued_now,
             sum(issued - received) FILTER (WHERE ${through}) AS with_jogadi_now,
             sum(rework - resolved) FILTER (WHERE ${through}) AS in_rework_now,
             sum(good + recovered - packed) FILTER (WHERE ${through}) AS to_pack_now
      FROM moves GROUP BY lot_id
    )
    SELECT * FROM (
      SELECT l.id AS "lotId", l.lot_number AS lot, l.article_name AS item,
             GREATEST(COALESCE(t.not_issued, 0), 0)::int AS "notIssued",
             GREATEST(COALESCE(t.with_jogadi, 0), 0)::int AS "withJogadi",
             GREATEST(COALESCE(t.in_rework, 0), 0)::int AS "inRework",
             GREATEST(COALESCE(t.to_pack, 0), 0)::int AS "toPack",
             (GREATEST(COALESCE(t.not_issued_now, 0), 0) + GREATEST(COALESCE(t.with_jogadi_now, 0), 0)
              + GREATEST(COALESCE(t.in_rework_now, 0), 0) + GREATEST(COALESCE(t.to_pack_now, 0), 0))::int AS "leftNow"
      FROM totals t JOIN production_lots l ON l.id = t.lot_id
    ) x
    WHERE "notIssued" + "withJogadi" + "inRework" + "toPack" > 0
    ORDER BY lot`;
}
