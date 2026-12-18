import { prisma, Prisma } from "../../db/prisma";
import { liveOffcut } from "../wastage/source-ref";

// Closed-loop checks: the business runs as one loop (fabric → cutting → wastage → stitching →
// rework/reject → packing → godown ← imports → dispatch) and money follows every step. Each check
// compares two figures the system keeps separately (a stored total against the ledger it summarises,
// a document against the movements it posted, a cost against the pay behind it), per lot, fabric,
// item or document. Anything out of step is named, so it can be traced. All checks are over the
// whole history (not a date range): the books must balance at every point.

type Op = "equal" | "atMost";

interface Check {
  key: string;
  area: "Fabric" | "Cutting" | "Wastage" | "Pieces" | "Godown" | "Money";
  check: string;
  unit: "kg" | "pcs" | "Rs";
  /** equal: expected = actual. atMost: actual ≤ expected. */
  op: Op;
  /** Allowed difference per row (kilograms are stored at 3 decimals in the store ledger). */
  tolerance: number;
  /** One row per lot / fabric / item / document: what it should be, and what it is. */
  sql: Prisma.Sql;
}

interface Row {
  label: string;
  expected: string;
  actual: string;
}

const CHECKS: Check[] = [
  {
    key: "fabric-store",
    area: "Fabric",
    check: "Fabric in the store = its ledger (purchases, adjustments, cutting issues and returns)",
    unit: "kg",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT f.name AS label, COALESCE(sum(m.qty_in - m.qty_out), 0)::text AS expected, s.balance::text AS actual
      FROM fabrics f JOIN fabric_stock s ON s.fabric_id = f.id LEFT JOIN fabric_movements m ON m.fabric_id = f.id
      GROUP BY f.id, s.balance`,
  },
  {
    key: "cutting-balance",
    area: "Cutting",
    check: "Fabric issued to each finalized cutting = used + returned + wastage",
    unit: "kg",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'CUT-' || lpad(b.number::text, 4, '0') AS label, b.total_issued_kg::text AS expected,
             (b.total_consumed_kg + b.total_returned_kg + b.total_wastage_kg)::text AS actual
      FROM cutting_batches b WHERE b.status = 'FINALIZED'`,
  },
  {
    key: "cutting-store",
    area: "Cutting",
    check: "Fabric that left the store for each cutting = used + wastage (nothing left once reversed)",
    unit: "kg",
    op: "equal",
    // The store ledger keeps 3 decimals per Thaan movement.
    tolerance: 0.002,
    sql: Prisma.sql`
      SELECT 'CUT-' || lpad(b.number::text, 4, '0') AS label,
             (CASE WHEN b.status = 'FINALIZED' THEN b.total_consumed_kg + b.total_wastage_kg ELSE 0 END)::text AS expected,
             COALESCE((SELECT sum(m.qty_out - m.qty_in) FROM fabric_movements m WHERE m.cutting_batch_id = b.id), 0)::text AS actual
      FROM cutting_batches b WHERE b.status IN ('FINALIZED', 'REVERSED')`,
  },
  {
    key: "wastage-entry-pieces",
    area: "Wastage",
    check: "Each item made from wastage = the pieces listed size by size",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'WU-' || lpad(e.number::text, 4, '0') AS label, e.pieces::text AS expected,
             COALESCE((SELECT sum(quantity) FROM wastage_entry_lines WHERE entry_id = e.id), 0)::text AS actual
      FROM wastage_entries e`,
  },

  {
    key: "pieces-made",
    area: "Pieces",
    check: "Pieces each lot made (cut or from wastage) = still waiting + issued to teams",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT l.lot_number AS label, COALESCE(m.made, 0)::text AS expected,
             (COALESCE(m.unissued, 0) + COALESCE(i.issued, 0))::text AS actual
      FROM production_lots l
      LEFT JOIN (SELECT lot_id, sum(made) AS made, sum(unissued) AS unissued FROM lot_made_pieces GROUP BY 1) m ON m.lot_id = l.id
      LEFT JOIN (SELECT si.lot_id, sum(il.quantity) AS issued FROM stitching_issue_lines il
                 JOIN stitching_issues si ON si.id = il.issue_id AND si.status = 'POSTED' GROUP BY 1) i ON i.lot_id = l.id
      WHERE l.status <> 'CANCELLED'`,
  },
  {
    key: "pieces-received",
    area: "Pieces",
    check: "Pieces each issue shows as received = its posted receipts",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'SI-' || lpad(si.number::text, 4, '0') AS label,
             COALESCE((SELECT sum(rl.received) FROM stitching_receipt_lines rl
                       JOIN stitching_receipts r ON r.id = rl.receipt_id AND r.status = 'POSTED'
                       WHERE r.issue_id = si.id), 0)::text AS expected,
             COALESCE((SELECT sum(received) FROM stitching_issue_lines WHERE issue_id = si.id), 0)::text AS actual
      FROM stitching_issues si`,
  },
  {
    key: "pieces-rework",
    area: "Pieces",
    check: "Pieces each receipt sent for rework = its rework items",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'SR-' || lpad(r.number::text, 4, '0') AS label, sum(rl.rework)::text AS expected,
             COALESCE((SELECT sum(w.quantity) FROM rework_items w
                       WHERE w.receipt_id = r.id AND w.status <> 'CANCELLED'), 0)::text AS actual
      FROM stitching_receipts r JOIN stitching_receipt_lines rl ON rl.receipt_id = r.id
      WHERE r.status = 'POSTED' GROUP BY r.id HAVING sum(rl.rework) > 0`,
  },
  {
    key: "pieces-rework-resolved",
    area: "Pieces",
    check: "Each rework item's fixed and failed pieces = its resolutions",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'RW-' || lpad(w.number::text, 4, '0') AS label,
             COALESCE((SELECT sum(recovered + failed) FROM rework_resolutions WHERE rework_id = w.id), 0)::text AS expected,
             (w.recovered + w.failed)::text AS actual
      FROM rework_items w`,
  },
  {
    key: "pieces-packed",
    area: "Pieces",
    check: "Pieces packed from each lot ≤ its Good pieces (stitched Good + fixed in rework)",
    unit: "pcs",
    op: "atMost",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT l.lot_number AS label,
             ((SELECT COALESCE(sum(good), 0) FROM stitching_receipts WHERE lot_id = l.id AND status = 'POSTED')
               + (SELECT COALESCE(sum(recovered), 0) FROM rework_items WHERE lot_id = l.id AND status <> 'CANCELLED'))::text AS expected,
             (SELECT COALESCE(sum(pieces), 0) FROM packing_entries WHERE lot_id = l.id AND status = 'POSTED')::text AS actual
      FROM production_lots l`,
  },
  {
    key: "stitch-source-outputs",
    area: "Pieces",
    check: "Pieces issues hold from each cut output ≤ what has left that output",
    unit: "pcs",
    op: "atMost",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'CUT-' || lpad(b.number::text, 4, '0') || ' ' || o.colour_name || ' ' || o.size_label AS label,
             (o.accepted_quantity - o.available_for_stitching)::text AS expected,
             COALESCE((SELECT sum(a.quantity) FROM stitching_issue_allocations a
                       JOIN stitching_issue_lines l ON l.id = a.issue_line_id
                       JOIN stitching_issues i ON i.id = l.issue_id AND i.status = 'POSTED'
                       WHERE a.cutting_output_id = o.id), 0)::text AS actual
      FROM cutting_outputs o JOIN cutting_batches b ON b.id = o.batch_id AND b.status = 'FINALIZED'`,
  },
  {
    key: "stitch-source-lines",
    area: "Pieces",
    check: "Each issue line's recorded cut sources ≤ its pieces",
    unit: "pcs",
    op: "atMost",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'SI-' || lpad(i.number::text, 4, '0') || ' ' || l.size_label AS label,
             l.quantity::text AS expected,
             COALESCE((SELECT sum(a.quantity) FROM stitching_issue_allocations a WHERE a.issue_line_id = l.id), 0)::text AS actual
      FROM stitching_issue_lines l JOIN stitching_issues i ON i.id = l.issue_id AND i.status = 'POSTED'`,
  },
  {
    key: "one-live-version",
    area: "Pieces",
    check: "An edited record counts once: at most one live version per number",
    unit: "pcs",
    op: "atMost",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT v.label, '1' AS expected, v.live::text AS actual FROM (
        SELECT 'FI-' || number AS label, count(*) FILTER (WHERE reversed_at IS NULL) AS live FROM fabric_inwards GROUP BY number
        UNION ALL
        SELECT 'CUT-' || number, count(*) FILTER (WHERE reversed_at IS NULL) FROM cutting_batches GROUP BY number
        UNION ALL
        SELECT 'SR-' || number, count(*) FILTER (WHERE reversed_at IS NULL) FROM stitching_receipts GROUP BY number
        UNION ALL
        SELECT 'DSP-' || number, count(*) FILTER (WHERE reversed_at IS NULL) FROM dispatches GROUP BY number
        UNION ALL
        SELECT 'IMP-' || number, count(*) FILTER (WHERE reversed_at IS NULL) FROM vendor_imports GROUP BY number
      ) v`,
  },
  {
    key: "wastage-lineage",
    area: "Pieces",
    check: "Work made from wastage moved no fabric, and the offcut it names still stands",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    // Every live cutting and wastage entry is listed; the count is what is wrong with it (0 = fine).
    sql: Prisma.sql`
      SELECT 'CUT-' || lpad(b.number::text, 4, '0') AS label, '0' AS expected,
             (CASE WHEN b.origin = 'WASTAGE'
                THEN (SELECT count(*) FROM cutting_movements own WHERE own.batch_id = b.id)
                   + (SELECT count(*) FROM cutting_movements m JOIN cutting_batches o ON o.id = m.batch_id
                      WHERE m.id = b.wastage_movement_id AND NOT ${liveOffcut("m", "o")})
                ELSE 0 END)::text AS actual
      FROM cutting_batches b WHERE b.status = 'FINALIZED'
      UNION ALL
      SELECT 'W-' || lpad(e.number::text, 4, '0'), '0',
             (SELECT count(*) FROM cutting_movements m JOIN cutting_batches o ON o.id = m.batch_id
              WHERE m.id = e.source_movement_id AND NOT ${liveOffcut("m", "o")})::text
      FROM wastage_entries e WHERE e.reversed_at IS NULL`,
  },
  {
    key: "packing-lines",
    area: "Pieces",
    check: "Each packing entry's pieces = its sizes",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'PK-' || lpad(e.number::text, 4, '0') AS label, e.pieces::text AS expected,
             COALESCE((SELECT sum(quantity) FROM packing_lines WHERE entry_id = e.id), 0)::text AS actual
      FROM packing_entries e`,
  },
  {
    key: "godown-stock",
    area: "Godown",
    check: "Godown stock of each item and size = its ledger",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT a.name || ' ' || s.size_label AS label,
             COALESCE((SELECT sum(qty_in - qty_out) FROM godown_movements
                       WHERE article_id = s.article_id AND size_label = s.size_label), 0)::text AS expected,
             s.balance::text AS actual
      FROM godown_stock s JOIN articles a ON a.id = s.article_id`,
  },
  {
    key: "godown-packed",
    area: "Godown",
    check: "Pieces each lot packed = pieces it put into the godown",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT l.lot_number AS label,
             (SELECT COALESCE(sum(pieces), 0) FROM packing_entries WHERE lot_id = l.id AND status = 'POSTED')::text AS expected,
             (SELECT COALESCE(sum(m.qty_in - m.qty_out), 0) FROM godown_movements m
              WHERE m.lot_id = l.id AND m.type IN ('PACKED_IN', 'PACKING_REVERSAL'))::text AS actual
      FROM production_lots l`,
  },
  {
    key: "godown-imports",
    area: "Godown",
    check: "Pieces each vendor import brought = its lines = what it put into the godown",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'IM-' || lpad(v.number::text, 4, '0') AS label,
             (CASE WHEN v.status = 'POSTED' THEN v.pieces ELSE 0 END)::text AS expected,
             (SELECT COALESCE(sum(qty_in - qty_out), 0) FROM godown_movements WHERE import_id = v.id)::text AS actual
      FROM vendor_imports v
      UNION ALL
      SELECT 'IM-' || lpad(v.number::text, 4, '0') || ' lines', v.pieces::text,
             (SELECT COALESCE(sum(quantity), 0) FROM vendor_import_lines WHERE import_id = v.id)::text
      FROM vendor_imports v`,
  },
  {
    key: "godown-dispatched",
    area: "Godown",
    check: "Pieces each dispatch sent = what it took out of the godown",
    unit: "pcs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'DS-' || lpad(d.number::text, 4, '0') AS label,
             (CASE WHEN d.status = 'POSTED' THEN d.pieces ELSE 0 END)::text AS expected,
             (SELECT COALESCE(sum(qty_out - qty_in), 0) FROM godown_movements WHERE dispatch_id = d.id)::text AS actual
      FROM dispatches d`,
  },
  {
    key: "money-imports",
    area: "Money",
    check: "Each vendor bill's amount = its lines (pieces × rate)",
    unit: "Rs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'IM-' || lpad(v.number::text, 4, '0') AS label,
             COALESCE((SELECT sum(quantity * rate) FROM vendor_import_lines WHERE import_id = v.id), 0)::text AS expected,
             v.amount::text AS actual
      FROM vendor_imports v`,
  },
  {
    key: "money-fabric",
    area: "Money",
    check: "Fabric cost on each cutting = its fabric cost lines (nothing left once reversed)",
    unit: "Rs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'CUT-' || lpad(b.number::text, 4, '0') AS label,
             (CASE WHEN b.status = 'FINALIZED' THEN COALESCE(b.fabric_cost, 0) ELSE 0 END)::text AS expected,
             COALESCE((SELECT sum(amount) FROM lot_costs WHERE batch_id = b.id
                       AND kind IN ('FABRIC_CONSUMED', 'FABRIC_WASTAGE')), 0)::text AS actual
      FROM cutting_batches b WHERE b.status IN ('FINALIZED', 'REVERSED')`,
  },
  {
    key: "money-cutting-pay",
    area: "Money",
    check: "Cutting labour on lots = cutting masters' earnings (paid per cutting)",
    unit: "Rs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'All cutting' AS label,
             (SELECT COALESCE(sum(amount), 0) FROM karigar_ledger
              WHERE source_type = 'CUTTING' AND type IN ('EARNING', 'EARNING_REVERSAL'))::text AS expected,
             (SELECT COALESCE(sum(c.amount), 0) FROM lot_costs c JOIN cutting_batches b ON b.id = c.batch_id
              WHERE c.kind = 'CUTTING_LABOUR' AND NOT b.season_pay)::text AS actual`,
  },
  {
    key: "money-season-labour",
    area: "Money",
    check: "Cutting labour of a season-paid cutting = its season rate × pieces cut",
    unit: "Rs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'CUT-' || lpad(b.number::text, 4, '0') AS label,
             (CASE WHEN b.status = 'FINALIZED' THEN COALESCE(r.rate * b.total_accepted_pieces, 0) ELSE 0 END)::text AS expected,
             COALESCE((SELECT sum(amount) FROM lot_costs WHERE batch_id = b.id AND kind = 'CUTTING_LABOUR'), 0)::text AS actual
      FROM cutting_batches b
      JOIN production_lots l ON l.id = b.lot_id
      LEFT JOIN seasons s ON s.id = b.season_id
      LEFT JOIN season_rates r ON r.season_id = s.id AND r.article_id = l.article_id
      WHERE b.season_pay AND b.status IN ('FINALIZED', 'REVERSED')`,
  },
  {
    key: "money-season-pay",
    area: "Money",
    check: "Season pay in the ledger = each settled statement's lines (nothing once reopened)",
    unit: "Rs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT s.id::text AS label,
             (CASE WHEN s.status = 'POSTED'
                   THEN (SELECT COALESCE(sum(amount), 0) FROM season_settlement_lines WHERE settlement_id = s.id)
                   ELSE 0 END)::text AS expected,
             (SELECT COALESCE(sum(amount), 0) FROM karigar_ledger
              WHERE source_type = 'SEASON' AND source_id = s.id)::text AS actual
      FROM season_settlements s`,
  },
  {
    key: "money-stitching-pay",
    area: "Money",
    check: "Stitching labour on lots = Jogadi earnings (stitching, rework and rate changes)",
    unit: "Rs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'All stitching' AS label,
             (SELECT COALESCE(sum(k.amount), 0) FROM karigar_ledger k
              LEFT JOIN rate_changes rc ON rc.id = k.source_id AND k.source_type = 'RATE_CHANGE'
              WHERE k.type IN ('EARNING', 'EARNING_REVERSAL')
                AND (k.source_type IN ('STITCHING', 'REWORK') OR rc.source_type = 'STITCHING_ISSUE'))::text AS expected,
             (SELECT COALESCE(sum(amount), 0) FROM lot_costs WHERE kind = 'STITCHING_LABOUR')::text AS actual`,
  },
  {
    key: "money-packing-pay",
    area: "Money",
    check: "Packing labour on lots = packing teams' earnings (with rate changes)",
    unit: "Rs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT 'All packing' AS label,
             (SELECT COALESCE(sum(k.amount), 0) FROM karigar_ledger k
              LEFT JOIN rate_changes rc ON rc.id = k.source_id AND k.source_type = 'RATE_CHANGE'
              WHERE k.type IN ('EARNING', 'EARNING_REVERSAL')
                AND (k.source_type = 'PACKING' OR rc.source_type = 'PACKING_ENTRY'))::text AS expected,
             (SELECT COALESCE(sum(amount), 0) FROM lot_costs WHERE kind = 'PACKING_LABOUR')::text AS actual`,
  },
  {
    key: "money-reversals",
    area: "Money",
    check: "Every reversed lot cost is cancelled exactly by its reversal",
    unit: "Rs",
    op: "equal",
    tolerance: 0,
    sql: Prisma.sql`
      SELECT l.lot_number || ' ' || o.kind AS label, (-o.amount)::text AS expected, r.amount::text AS actual
      FROM lot_costs r JOIN lot_costs o ON o.id = r.reversal_of JOIN production_lots l ON l.id = o.lot_id`,
  },
];

const fmt = (value: number, unit: Check["unit"]) =>
  unit === "pcs"
    ? String(Math.round(value))
    : unit === "Rs"
      ? value.toFixed(2)
      : String(Math.round(value * 1000) / 1000);

/** Runs every check: totals, whether it holds, and the rows that do not (first ten named). */
export async function reconcile() {
  const results = await Promise.all(
    CHECKS.map(async (check) => {
      const rows = await prisma.$queryRaw<Row[]>(check.sql);
      const bad = rows.filter((row) => {
        const expected = Number(row.expected);
        const actual = Number(row.actual);

        return check.op === "equal"
          ? Math.abs(expected - actual) > check.tolerance + 1e-9
          : actual > expected + check.tolerance + 1e-9;
      });
      const expected = rows.reduce((sum, row) => sum + Number(row.expected), 0);
      const actual = rows.reduce((sum, row) => sum + Number(row.actual), 0);

      return {
        key: check.key,
        area: check.area,
        check: check.check,
        unit: check.unit,
        checked: rows.length,
        expected: fmt(expected, check.unit),
        actual: fmt(actual, check.unit),
        ok: bad.length === 0,
        problems: bad.length,
        details: bad
          .slice(0, 10)
          .map((row) => `${row.label}: should be ${row.expected}, is ${row.actual}`)
          .join("; "),
      };
    }),
  );

  return { checks: results, ok: results.every((result) => result.ok) };
}

export type Reconciliation = Awaited<ReturnType<typeof reconcile>>;
