import { z } from "zod";

import { prisma, Prisma } from "../../db/prisma";
import { AppError, ErrorCode, errors } from "../../lib/errors";

// What recycled pieces were made from. Either a listed offcut (the WASTAGE movement a finalized
// cutting left behind) or, when the scrap is on the floor but not on a list, just its fabric.
// It is a reference for tracing, never stock: no quantity is taken from it.

type Db = Prisma.TransactionClient | typeof prisma;

export const wastageSourceRef = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("LISTED_OFFCUT"), cuttingMovementId: z.uuid("Choose an offcut.") }),
  z.strictObject({ kind: z.literal("FABRIC_REFERENCE"), fabricId: z.uuid("Choose a fabric.") }),
]);

export type WastageSourceRef = z.infer<typeof wastageSourceRef>;

/** An offcut still on record: left by a finalized cutting and not taken back by a delete or edit. */
export const liveOffcut = (m: string, b: string) => {
  const movement = Prisma.raw(m);

  return Prisma.sql`(${movement}.type = 'WASTAGE' AND ${movement}.reversal_of IS NULL AND ${Prisma.raw(b)}.status = 'FINALIZED'
    AND NOT EXISTS (SELECT 1 FROM cutting_movements gone WHERE gone.reversal_of = ${movement}.id))`;
};

const cutNumber = (number: number) => `CUT-${String(number).padStart(4, "0")}`;

function fieldError(path: string, message: string): AppError {
  return new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });
}

interface SourceRow {
  movement_id: string | null;
  fabric_id: string;
  fabric_name: string;
  batch_id: string | null;
  batch_number: number | null;
  lot_number: string | null;
  colour: string | null;
  used_up: boolean;
}

const toDto = (row: SourceRow) => ({
  kind: row.movement_id ? ("LISTED_OFFCUT" as const) : ("FABRIC_REFERENCE" as const),
  cuttingMovementId: row.movement_id,
  fabricId: row.fabric_id,
  /** How it reads on a record: the fabric, then where the offcut came from. */
  label: row.movement_id
    ? `${row.fabric_name} · ${cutNumber(row.batch_number!)} · ${row.lot_number} · ${row.colour}`
    : `${row.fabric_name} (scrap, not listed)`,
  batch: row.batch_id ? { id: row.batch_id, code: cutNumber(row.batch_number!) } : null,
});

export type WastageSourceDto = ReturnType<typeof toDto>;

const offcut = (db: Db, id: string, lock: boolean) => db.$queryRaw<SourceRow[]>`
  SELECT m.id AS movement_id, m.fabric_id, f.name AS fabric_name, b.id AS batch_id, b.number AS batch_number,
         l.lot_number, m.colour,
         EXISTS (SELECT 1 FROM wastage_source_status s WHERE s.cutting_movement_id = m.id) AS used_up
  FROM cutting_movements m
  JOIN cutting_batches b ON b.id = m.batch_id
  JOIN production_lots l ON l.id = m.lot_id
  JOIN fabrics f ON f.id = m.fabric_id
  WHERE m.id = ${id}::uuid ${lock ? Prisma.sql`AND ${liveOffcut("m", "b")} FOR SHARE OF b` : Prisma.empty}`;

const fabric = (db: Db, id: string) => db.$queryRaw<SourceRow[]>`
  SELECT NULL::uuid AS movement_id, f.id AS fabric_id, f.name AS fabric_name, NULL::uuid AS batch_id,
         NULL::int AS batch_number, NULL::text AS lot_number, NULL::text AS colour, false AS used_up
  FROM fabrics f WHERE f.id = ${id}::uuid`;

/**
 * Checks the source a reuse names and holds it for the posting: an offcut must still be live (its
 * cutting is locked against a delete meanwhile) and not marked used up.
 */
export async function lockSource(tx: Prisma.TransactionClient, ref: WastageSourceRef, path = "source") {
  const [row] =
    ref.kind === "LISTED_OFFCUT" ? await offcut(tx, ref.cuttingMovementId, true) : await fabric(tx, ref.fabricId);

  if (!row) {
    throw fieldError(
      path,
      ref.kind === "LISTED_OFFCUT" ? "This offcut is no longer on the list. Choose another." : "Choose a fabric.",
    );
  }

  if (row.used_up) {
    throw errors.conflict("This offcut was marked used up. Choose another, or reopen it in Stock & ledger › Wastage.");
  }

  return { movementId: row.movement_id, fabricId: row.fabric_id, colour: row.colour, dto: toDto(row) };
}

/** The source a posted reuse recorded, for its detail (null: none was recorded). */
export async function describeSource(
  db: Db,
  stored: { movementId: string | null; fabricId: string | null },
): Promise<WastageSourceDto | null> {
  const [row] = stored.movementId
    ? await offcut(db, stored.movementId, false)
    : stored.fabricId
      ? await fabric(db, stored.fabricId)
      : [];

  return row ? toDto(row) : null;
}

export interface ReuseRef {
  kind: "CUTTING" | "STITCHING";
  id: string;
  number: number;
  lot_number: string;
  created_at: Date;
}

/** Live reuse of a cutting's offcuts: cuttings from its wastage, and items made from it in Stitching. */
export function reusesOfBatch(db: Db, batchId: string) {
  return db.$queryRaw<ReuseRef[]>`
    SELECT 'CUTTING' AS kind, cb.id, cb.number, l.lot_number, cb.created_at
    FROM cutting_batches cb JOIN production_lots l ON l.id = cb.lot_id
    WHERE cb.status = 'FINALIZED'
      AND cb.wastage_movement_id IN (SELECT id FROM cutting_movements WHERE batch_id = ${batchId}::uuid)
    UNION ALL
    SELECT 'STITCHING', e.id, e.number, l.lot_number, e.created_at
    FROM wastage_entries e JOIN production_lots l ON l.id = e.lot_id
    WHERE e.status = 'POSTED'
      AND e.source_movement_id IN (SELECT id FROM cutting_movements WHERE batch_id = ${batchId}::uuid)
    ORDER BY 5`;
}

export const reuseCode = (reuse: ReuseRef) =>
  `${reuse.kind === "CUTTING" ? "CUT" : "WU"}-${String(reuse.number).padStart(4, "0")}`;
