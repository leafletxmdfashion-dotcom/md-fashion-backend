import { prisma, Prisma, type Db } from "../../db/prisma";
import { columnFilters, contains, orderBy, page, where } from "../../lib/list-query";
import { AVG_RATE, FABRIC_COLUMNS, INWARD_COLUMNS, MOVEMENT_COLUMNS, STOCK_VALUE } from "./fabric.columns";
import { throughSeason } from "../../lib/season-query";
import type {
  AddBillInput,
  CreateInwardInput,
  FabricListQuery,
  InwardListQuery,
  MovementListQuery,
  MovementType,
} from "./fabric.schema";

// Writes go through Prisma Client. Reads that join the stock projection, compute
// figures or page the ledger are typed raw SQL: numerics are cast to float8 and
// dates to text so the API returns plain JSON numbers and 'YYYY-MM-DD' strings.
// Stock figures come from fabric_stock, a trigger-maintained projection of the
// ledger, so no request sums the whole movement table.

export interface FabricDto {
  id: string;
  code: string;
  name: string;
  unit: "KG" | "METER";
  lowStockThreshold: number | null;
  description: string | null;
  balance: number;
  avgRate: number | null;
  /** Null for users without costing.view, as are rate and amount figures below. */
  stockValue: number | null;
  movementCount: number;
  createdAt: Date;
}

export interface FabricOptionDto {
  id: string;
  code: string;
  name: string;
  unit: "KG" | "METER";
  balance: number;
  /** The purchase form fills these in when its fabric name matches. */
  lowStockThreshold: number | null;
  description: string | null;
}

export interface FabricSummary {
  stockValue: number | null;
  fabrics: number;
  inStock: number;
  reorder: number;
}

export interface InwardDto {
  id: string;
  number: number;
  fabric: { id: string; code: string; name: string; unit: string };
  inwardDate: string;
  quantity: number;
  rate: number | null;
  amount: number | null;
  supplier: string | null;
  invoiceRef: string | null;
  notes: string | null;
  /** PENDING: fabric received, bill (rate) still to come. */
  billStatus: "PENDING" | "BILLED";
  /** When a pending purchase got its bill. */
  billed: { at: Date; by: string | null } | null;
  createdBy: string | null;
  createdAt: Date;
  reversal: { at: Date; by: string | null; reason: string } | null;
}

export interface MovementDto {
  id: string;
  fabric: { id: string; code: string; name: string; unit: string };
  date: string;
  type: MovementType;
  qtyIn: number;
  qtyOut: number;
  balance: number;
  reason: string | null;
  inward: { id: string; number: number; invoiceRef: string | null; supplier: string | null } | null;
  createdBy: string | null;
  createdAt: Date;
}

const FABRIC_SELECT = Prisma.raw(`
  f.id, f.code, f.name, f.unit, f.low_stock_threshold::float8 AS low_stock_threshold,
  f.description, f.created_at, s.balance::float8 AS balance, s.movement_count,
  ${AVG_RATE}::float8 AS avg_rate, ${STOCK_VALUE}::float8 AS stock_value`);

const FABRIC_FROM = Prisma.raw("FROM fabrics f JOIN fabric_stock s ON s.fabric_id = f.id");

/**
 * The stock row (alias s) as it stood at the end of a day, rebuilt from the ledger exactly as the
 * fabric_stock triggers keep it: balance, movement count, and billed purchases for the average rate.
 */
function stockFrom(asOf: string | undefined, seasonId?: string): Prisma.Sql {
  if (!asOf) return FABRIC_FROM;

  return Prisma.sql`FROM fabrics f JOIN LATERAL (
    SELECT f.id AS fabric_id, COALESCE(sum(m.qty_in - m.qty_out), 0) AS balance, count(m.id)::int AS movement_count,
           COALESCE(sum(CASE m.type WHEN 'PURCHASE_IN' THEN 1 WHEN 'PURCHASE_REVERSAL' THEN -1 ELSE 0 END
                        * (m.qty_in + m.qty_out)) FILTER (WHERE i.bill_status = 'BILLED'), 0) AS purchased_qty,
           COALESCE(sum(CASE m.type WHEN 'PURCHASE_IN' THEN 1 WHEN 'PURCHASE_REVERSAL' THEN -1 ELSE 0 END
                        * i.amount) FILTER (WHERE i.bill_status = 'BILLED'), 0) AS purchased_amount
    FROM fabric_movements m LEFT JOIN fabric_inwards i ON i.id = m.inward_id
    WHERE m.fabric_id = f.id AND m.movement_date <= ${asOf}::date AND ${throughSeason("m.season_id", seasonId)}
  ) s ON true`;
}

// "Needs reorder" = out of stock, or at or below its reorder level.
const NEEDS_REORDER = Prisma.raw("(s.balance <= 0 OR s.balance <= f.low_stock_threshold)");

interface FabricRow {
  id: string;
  code: string;
  name: string;
  unit: "KG" | "METER";
  low_stock_threshold: number | null;
  description: string | null;
  created_at: Date;
  balance: number;
  movement_count: number;
  avg_rate: number | null;
  stock_value: number;
}

function toFabric(row: FabricRow): FabricDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    unit: row.unit,
    lowStockThreshold: row.low_stock_threshold,
    description: row.description,
    balance: row.balance,
    avgRate: row.avg_rate,
    stockValue: row.stock_value,
    movementCount: row.movement_count,
    createdAt: row.created_at,
  };
}

/** "FI-12", "fi0012" or "12" → purchase number 12, so register numbers are searchable. */
export function inwardNumberOf(text: string): number | null {
  const match = /^(?:fi-?)?0*(\d{1,9})$/i.exec(text.trim());
  return match ? Number(match[1]) : null;
}

const INWARD_SELECT = Prisma.raw(`
  i.id, i.number, i.fabric_id, f.code AS fabric_code, f.name AS fabric_name, f.unit AS fabric_unit,
  i.inward_date::text AS inward_date, i.quantity::float8 AS quantity, i.rate::float8 AS rate, i.amount::float8 AS amount,
  i.supplier, i.invoice_ref, i.notes, cu.name AS created_by_name, i.created_at,
  i.reversed_at, ru.name AS reversed_by_name, i.reversal_reason,
  i.bill_status, i.billed_at, bu.name AS billed_by_name`);

const INWARD_JOINS = Prisma.raw(`
  JOIN fabrics f ON f.id = i.fabric_id
  LEFT JOIN users cu ON cu.id = i.created_by
  LEFT JOIN users ru ON ru.id = i.reversed_by
  LEFT JOIN users bu ON bu.id = i.billed_by`);

interface InwardRow {
  id: string;
  number: number;
  fabric_id: string;
  fabric_code: string;
  fabric_name: string;
  fabric_unit: string;
  inward_date: string;
  quantity: number;
  rate: number | null;
  amount: number | null;
  supplier: string | null;
  invoice_ref: string | null;
  notes: string | null;
  created_by_name: string | null;
  created_at: Date;
  reversed_at: Date | null;
  reversed_by_name: string | null;
  reversal_reason: string | null;
  bill_status: "PENDING" | "BILLED";
  billed_at: Date | null;
  billed_by_name: string | null;
}

function toInward(row: InwardRow): InwardDto {
  return {
    id: row.id,
    number: row.number,
    fabric: { id: row.fabric_id, code: row.fabric_code, name: row.fabric_name, unit: row.fabric_unit },
    inwardDate: row.inward_date,
    quantity: row.quantity,
    rate: row.rate,
    amount: row.amount,
    supplier: row.supplier,
    invoiceRef: row.invoice_ref,
    notes: row.notes,
    billStatus: row.bill_status,
    billed: row.billed_at ? { at: row.billed_at, by: row.billed_by_name } : null,
    createdBy: row.created_by_name,
    createdAt: row.created_at,
    reversal:
      row.reversed_at && row.reversal_reason
        ? { at: row.reversed_at, by: row.reversed_by_name, reason: row.reversal_reason }
        : null,
  };
}

interface MovementRow {
  id: string;
  fabric_id: string;
  fabric_code: string;
  fabric_name: string;
  fabric_unit: string;
  movement_date: string;
  type: MovementType;
  qty_in: number;
  qty_out: number;
  balance: number;
  reason: string | null;
  inward_id: string | null;
  inward_number: number | null;
  invoice_ref: string | null;
  supplier: string | null;
  created_by_name: string | null;
  created_at: Date;
}

function toMovement(row: MovementRow): MovementDto {
  return {
    id: row.id,
    fabric: { id: row.fabric_id, code: row.fabric_code, name: row.fabric_name, unit: row.fabric_unit },
    date: row.movement_date,
    type: row.type,
    qtyIn: row.qty_in,
    qtyOut: row.qty_out,
    balance: row.balance,
    reason: row.reason,
    inward:
      row.inward_id && row.inward_number !== null
        ? { id: row.inward_id, number: row.inward_number, invoiceRef: row.invoice_ref, supplier: row.supplier }
        : null,
    createdBy: row.created_by_name,
    createdAt: row.created_at,
  };
}

export const fabricRepository = {
  /** Filters shared by the page and the export: toolbar search, quick stock level, column filters. */
  filterClauses(query: FabricListQuery): Prisma.Sql[] {
    const clauses = columnFilters(FABRIC_COLUMNS, query);
    if (query.search) clauses.push(Prisma.sql`f.search_text LIKE ${contains(query.search)}`);
    if (query.stock === "out") clauses.push(Prisma.sql`s.balance <= 0`);
    if (query.stock === "low") clauses.push(NEEDS_REORDER);
    // A fabric first bought after the day did not exist yet.
    if (query.asOf) clauses.push(Prisma.sql`EXISTS (SELECT 1 FROM fabric_movements e WHERE e.fabric_id = f.id AND e.movement_date <= ${query.asOf}::date AND ${throughSeason("e.season_id", query.seasonId)})`);
    return clauses;
  },

  /** One filtered page with its total, plus workspace-wide summary figures. */
  async list(query: FabricListQuery): Promise<{ fabrics: FabricDto[]; total: number; summary: FabricSummary }> {
    const filter = where(this.filterClauses(query));
    // Reorder views put the most urgent first: lowest stock relative to its level.
    const fallback = query.stock ? "s.balance / nullif(f.low_stock_threshold, 0) ASC NULLS FIRST, f.name" : "f.name";
    const order = orderBy(FABRIC_COLUMNS, query, fallback, "f.code, f.id");
    const from = stockFrom(query.asOf, query.seasonId);
    const existed = query.asOf
      ? Prisma.sql`WHERE EXISTS (SELECT 1 FROM fabric_movements e WHERE e.fabric_id = f.id AND e.movement_date <= ${query.asOf}::date AND ${throughSeason("e.season_id", query.seasonId)})`
      : Prisma.empty;
    const [rows, [count], [summary]] = await Promise.all([
      prisma.$queryRaw<FabricRow[]>`SELECT ${FABRIC_SELECT} ${from} ${filter} ${order} ${page(query)}`,
      prisma.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total ${from} ${filter}`,
      prisma.$queryRaw<{ stock_value: number; fabrics: number; in_stock: number; reorder: number }[]>`
        SELECT COALESCE(sum(${Prisma.raw(STOCK_VALUE)}), 0)::float8 AS stock_value,
               count(*)::int AS fabrics,
               count(*) FILTER (WHERE s.balance > 0)::int AS in_stock,
               count(*) FILTER (WHERE ${NEEDS_REORDER})::int AS reorder
        ${from} ${existed}`,
    ]);
    return {
      fabrics: rows.map(toFabric),
      total: count!.total,
      summary: {
        stockValue: summary!.stock_value,
        fabrics: summary!.fabrics,
        inStock: summary!.in_stock,
        reorder: summary!.reorder,
      },
    };
  },

  /** Lightweight id/name list for pickers and the command palette. */
  async options(): Promise<FabricOptionDto[]> {
    const fabrics = await prisma.fabric.findMany({
      select: {
        id: true,
        code: true,
        name: true,
        unit: true,
        lowStockThreshold: true,
        description: true,
        stock: { select: { balance: true } },
      },
      orderBy: [{ name: "asc" }, { code: "asc" }],
    });
    return fabrics.map(({ stock, unit, lowStockThreshold, ...fabric }) => ({
      ...fabric,
      unit: unit as FabricOptionDto["unit"],
      balance: stock ? stock.balance.toNumber() : 0,
      lowStockThreshold: lowStockThreshold === null ? null : lowStockThreshold.toNumber(),
    }));
  },

  async findById(db: Db, id: string): Promise<FabricDto | null> {
    const [row] = await db.$queryRaw<FabricRow[]>`SELECT ${FABRIC_SELECT} ${FABRIC_FROM} WHERE f.id = ${id}::uuid`;
    return row ? toFabric(row) : null;
  },

  /** Row lock that serializes every stock-changing write for one fabric. */
  async lock(db: Db, id: string): Promise<{ unit: string; balance: number } | null> {
    const [row] = await db.$queryRaw<{ unit: string; balance: number }[]>`
      SELECT f.unit, s.balance::float8 AS balance ${FABRIC_FROM} WHERE f.id = ${id}::uuid FOR UPDATE OF f, s`;
    return row ?? null;
  },

  /** The fabric with this name (any case), row-locked like `lock`. */
  async lockByName(
    db: Db,
    name: string,
  ): Promise<{
    id: string;
    name: string;
    unit: string;
    lowStockThreshold: number | null;
    description: string | null;
  } | null> {
    const [row] = await db.$queryRaw<
      { id: string; name: string; unit: string; low_stock_threshold: number | null; description: string | null }[]
    >`
      SELECT id, name, unit, low_stock_threshold::float8 AS low_stock_threshold, description
      FROM fabrics WHERE lower(name) = lower(${name}) FOR UPDATE`;
    return row
      ? {
          id: row.id,
          name: row.name,
          unit: row.unit,
          lowStockThreshold: row.low_stock_threshold,
          description: row.description,
        }
      : null;
  },

  /**
   * Inserts a fabric with a generated code. Null when a concurrent transaction
   * created the same name first (the unique name index decides, it never errors).
   */
  async create(db: Db, input: CreateInwardInput, createdBy: string): Promise<{ id: string; code: string } | null> {
    const [row] = await db.$queryRaw<{ id: string; code: string }[]>`
      INSERT INTO fabrics (name, unit, low_stock_threshold, description, created_by)
      VALUES (${input.fabricName}, ${input.unit}, ${input.lowStockThreshold ?? null}::numeric, ${input.description ?? null},
              ${createdBy}::uuid)
      ON CONFLICT ((lower(name))) DO NOTHING
      RETURNING id, code`;
    return row ?? null;
  },

  async updateDetails(
    db: Db,
    id: string,
    input: { name?: string; unit?: string; lowStockThreshold: number | null; description: string | null },
  ): Promise<void> {
    await db.fabric.update({ where: { id }, data: input });
  },

  /** Appends one ledger entry; a trigger updates fabric_stock in the same transaction. */
  async addMovement(
    db: Db,
    movement: {
      fabricId: string;
      date?: string;
      type: MovementType;
      quantity: number;
      inwardId?: string | null;
      reason?: string | null;
      createdBy: string;
    },
  ): Promise<void> {
    const isIn = movement.type === "PURCHASE_IN" || movement.type === "ADJUSTMENT_IN";
    // Raw so an undated movement takes the database's current_date.
    await db.$executeRaw`
      INSERT INTO fabric_movements
        (fabric_id, movement_date, type, qty_in, qty_out, inward_id, reason, created_by)
      VALUES (${movement.fabricId}::uuid, COALESCE(${movement.date ?? null}::date, current_date), ${movement.type},
              ${isIn ? movement.quantity : 0}, ${isIn ? 0 : movement.quantity},
              ${movement.inwardId ?? null}::uuid, ${movement.reason ?? null},
              ${movement.createdBy}::uuid)`;
  },

  /**
   * One page of the ledger, plus totals over every matching movement: the count and,
   * per unit (kg and metres never add up together), the quantity received and issued.
   */
  async listMovements(
    query: MovementListQuery,
  ): Promise<{ movements: MovementDto[]; total: number; byUnit: Record<string, { in: number; out: number }> }> {
    const clauses = columnFilters(MOVEMENT_COLUMNS, query);
    if (query.search) {
      const pattern = contains(query.search);
      clauses.push(Prisma.sql`(f.search_text LIKE ${pattern} OR lower(COALESCE(m.reason, '')) LIKE ${pattern})`);
    }
    if (query.fabricId) clauses.push(Prisma.sql`m.fabric_id = ${query.fabricId}::uuid`);
    const filter = where(clauses);
    const joins = Prisma.raw("JOIN fabrics f ON f.id = m.fabric_id LEFT JOIN users u ON u.id = m.created_by");
    const order = orderBy(MOVEMENT_COLUMNS, query, "m.movement_date DESC", "m.seq DESC");

    // Page first, then each row's running balance (in business-date order) via an
    // index-only range sum: cost grows with the page size, not with the ledger.
    const [rows, totals] = await Promise.all([
      prisma.$queryRaw<MovementRow[]>`
        WITH page AS (
          SELECT m.*, f.code AS fabric_code, f.name AS fabric_name, f.unit AS fabric_unit,
                 u.name AS created_by_name, row_number() OVER (${order}) AS position
          FROM fabric_movements m ${joins} ${filter} ${order} ${page(query)}
        )
        SELECT p.id, p.fabric_id, p.fabric_code, p.fabric_name, p.fabric_unit,
               p.movement_date::text AS movement_date, p.type, p.qty_in::float8 AS qty_in, p.qty_out::float8 AS qty_out,
               (SELECT sum(b.qty_in - b.qty_out) FROM fabric_movements b
                 WHERE b.fabric_id = p.fabric_id AND (b.movement_date, b.seq) <= (p.movement_date, p.seq))::float8 AS balance,
               p.reason, p.inward_id, i.number AS inward_number,
               i.invoice_ref, i.supplier, p.created_by_name, p.created_at
        FROM page p
        LEFT JOIN fabric_inwards i ON i.id = p.inward_id
        ORDER BY p.position`,
      prisma.$queryRaw<{ unit: string; count: number; qty_in: number; qty_out: number }[]>`
        SELECT f.unit, count(*)::int AS count,
               COALESCE(sum(m.qty_in), 0)::float8 AS qty_in, COALESCE(sum(m.qty_out), 0)::float8 AS qty_out
        FROM fabric_movements m ${joins} ${filter} GROUP BY f.unit`,
    ]);
    return {
      movements: rows.map(toMovement),
      total: totals.reduce((sum, row) => sum + row.count, 0),
      byUnit: Object.fromEntries(totals.map((row) => [row.unit, { in: row.qty_in, out: row.qty_out }])),
    };
  },

  /** Opening (before `from`), in and out within the range, for one fabric. */
  async ledgerSummary(
    fabricId: string,
    range: { from?: string | undefined; to?: string | undefined; seasonId?: string | undefined },
  ): Promise<{ opening: number; totalIn: number; totalOut: number; closing: number }> {
    const from = range.from ?? null;
    const to = range.to ?? null;
    const inPeriod = range.seasonId
      ? Prisma.sql`season_id = ${range.seasonId}::uuid AND (${from}::date IS NULL OR movement_date >= ${from}::date)`
      : Prisma.sql`(${from}::date IS NULL OR movement_date >= ${from}::date)`;
    const openingFilter = range.seasonId
      ? Prisma.sql`(season_id IS DISTINCT FROM ${range.seasonId}::uuid OR movement_date < ${from}::date)`
      : Prisma.sql`movement_date < ${from}::date`;
    const [row] = await prisma.$queryRaw<{ opening: number; total_in: number; total_out: number }[]>`
      SELECT COALESCE(sum(qty_in - qty_out) FILTER (WHERE ${openingFilter}), 0)::float8 AS opening,
             COALESCE(sum(qty_in) FILTER (WHERE ${inPeriod}), 0)::float8
               AS total_in,
             COALESCE(sum(qty_out) FILTER (WHERE ${inPeriod}), 0)::float8
               AS total_out
      FROM fabric_movements
      WHERE fabric_id = ${fabricId}::uuid AND (${to}::date IS NULL OR movement_date <= ${to}::date)
        AND ${throughSeason("season_id", range.seasonId)}`;
    const { opening, total_in: totalIn, total_out: totalOut } = row!;
    return { opening, totalIn, totalOut, closing: opening + totalIn - totalOut };
  },
};

export const inwardRepository = {
  /** Filters shared by the page and the export: toolbar search, fabric picker, column filters. */
  filterClauses(query: InwardListQuery): Prisma.Sql[] {
    const clauses = columnFilters(INWARD_COLUMNS, query);
    if (query.search) {
      // Free text hits the trigram index on search_text; fabric name/code is resolved
      // against the small fabrics table first and matched by id; "FI-12" finds number 12.
      const pattern = contains(query.search);
      clauses.push(Prisma.sql`(i.search_text LIKE ${pattern} OR i.number = ${inwardNumberOf(query.search)}::int
        OR i.fabric_id IN (SELECT id FROM fabrics WHERE search_text LIKE ${pattern}))`);
    }
    if (query.fabricId) clauses.push(Prisma.sql`i.fabric_id = ${query.fabricId}::uuid`);
    // Waiting for a bill = posted (not reversed) and pending.
    if (query.billStatus === "PENDING") clauses.push(Prisma.sql`i.bill_status = 'PENDING' AND i.reversed_at IS NULL`);
    if (query.billStatus === "BILLED") clauses.push(Prisma.sql`i.bill_status = 'BILLED'`);
    return clauses;
  },

  async list(query: InwardListQuery): Promise<{
    inwards: InwardDto[];
    total: number;
    totalAmount: number | null;
    totalQuantity: Record<string, number>;
    /** Posted purchases still waiting for their bill (whatever the filter). */
    billsPending: number;
  }> {
    const filter = where(this.filterClauses(query));
    const order = orderBy(INWARD_COLUMNS, query, "i.inward_date DESC", "i.number DESC");
    const [rows, summary, [pending]] = await Promise.all([
      prisma.$queryRaw<InwardRow[]>`
        SELECT ${INWARD_SELECT} FROM fabric_inwards i ${INWARD_JOINS} ${filter} ${order} ${page(query)}`,
      // Totals cover posted purchases only: a reversed purchase no longer counts.
      prisma.$queryRaw<{ unit: string; count: number; quantity: number; amount: number }[]>`
        SELECT f.unit, count(*)::int AS count,
               COALESCE(sum(i.quantity) FILTER (WHERE i.reversed_at IS NULL), 0)::float8 AS quantity,
               COALESCE(sum(i.amount) FILTER (WHERE i.reversed_at IS NULL), 0)::float8 AS amount
        FROM fabric_inwards i JOIN fabrics f ON f.id = i.fabric_id ${filter} GROUP BY f.unit`,
      prisma.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM fabric_inwards WHERE bill_status = 'PENDING' AND reversed_at IS NULL`,
    ]);
    return {
      inwards: rows.map(toInward),
      total: summary.reduce((sum, row) => sum + row.count, 0),
      totalAmount: summary.reduce((sum, row) => sum + row.amount, 0),
      totalQuantity: Object.fromEntries(summary.map((row) => [row.unit, row.quantity])),
      billsPending: pending!.count,
    };
  },

  async findById(db: Db, id: string, lock = false): Promise<InwardDto | null> {
    const [row] = await db.$queryRaw<InwardRow[]>`
      SELECT ${INWARD_SELECT} FROM fabric_inwards i ${INWARD_JOINS}
      WHERE i.id = ${id}::uuid ${lock ? Prisma.sql`FOR UPDATE OF i` : Prisma.empty}`;
    return row ? toInward(row) : null;
  },

  async create(db: Db, fabricId: string, input: CreateInwardInput, createdBy: string): Promise<string> {
    const inward = await db.fabricInward.create({
      data: {
        fabricId,
        inwardDate: new Date(input.inwardDate),
        quantity: input.quantity,
        rate: input.rate,
        billStatus: input.rate === null ? "PENDING" : "BILLED",
        supplier: input.supplier,
        invoiceRef: input.invoiceRef,
        notes: input.notes,
        createdById: createdBy,
      },
      select: { id: true },
    });
    return inward.id;
  },

  /** Prices a pending purchase; the fabric_inwards_billed trigger adds it to the average rate. */
  async addBill(db: Db, id: string, input: AddBillInput, billedBy: string, current: InwardDto): Promise<void> {
    await db.fabricInward.update({
      where: { id },
      data: {
        rate: input.rate,
        billStatus: "BILLED",
        billedAt: new Date(),
        billedById: billedBy,
        // Typed at receipt and left out now: kept.
        supplier: input.supplier ?? current.supplier,
        invoiceRef: input.invoiceRef ?? current.invoiceRef,
        notes: input.notes ?? current.notes,
      },
    });
  },

  async markReversed(db: Db, id: string, reversedBy: string, reason: string): Promise<void> {
    await db.fabricInward.update({
      where: { id },
      data: { reversedAt: new Date(), reversedById: reversedBy, reversalReason: reason },
    });
  },

  /** Distinct suppliers, most used first, for the purchase form's suggestions. */
  async suppliers(): Promise<string[]> {
    const rows = await prisma.fabricInward.groupBy({
      by: ["supplier"],
      where: { supplier: { not: null } },
      orderBy: [{ _count: { supplier: "desc" } }, { supplier: "asc" }],
      take: 50,
    });
    return rows.flatMap((row) => (row.supplier ? [row.supplier] : []));
  },
};
