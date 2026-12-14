import type { Db } from "../../db/prisma";
import { cutNumber } from "../cutting/cutting.repository";
import type { RecordRef } from "../corrections/registry";

/** One fabric movement as it moves stock: quantity in thousandths, + in / − out. */
export interface StockPoint {
  date: string;
  qty: number;
  batchId: string | null;
}

/** A change to a purchase as it moves stock: −quantity on the old date, +quantity on the new. */
export interface StockChange {
  date: string;
  qty: number;
}

/**
 * Which cuttings must be undone so stock never goes below zero on any day once `changes` apply.
 * Fabric is shared, so no cutting "belongs" to a purchase: walking the days in order, each dip is
 * covered by undoing the newest cuttings before it, only as many as needed. A change lands after
 * every movement of its own day (it is posted now). `covered` is false when no cutting can cover a
 * dip (a stock adjustment or another purchase's cancel took the fabric).
 */
export function batchesToUndo(
  opening: number,
  points: StockPoint[],
  changes: StockChange[],
): { batches: string[]; covered: boolean } {
  // Same day: what comes in goes first (an edit posts the corrected version before cancelling).
  const pending = [...changes].sort((a, b) => a.date.localeCompare(b.date) || b.qty - a.qty);
  const events: StockPoint[] = [];

  for (const point of points) {
    while (pending.length && pending[0]!.date < point.date) events.push({ ...pending.shift()!, batchId: null });
    events.push(point);
  }
  for (const change of pending) events.push({ ...change, batchId: null });

  const net = new Map<string, number>();
  const chosen: string[] = [];
  let balance = opening;

  for (const event of events) {
    if (event.batchId && chosen.includes(event.batchId)) continue;

    balance += event.qty;
    if (event.batchId) net.set(event.batchId, (net.get(event.batchId) ?? 0) + event.qty);

    while (balance < 0) {
      // Newest first: the map keeps first-seen order, so walk it backwards.
      const next = [...net].reverse().find(([id, qty]) => qty < 0 && !chosen.includes(id));

      if (!next) return { batches: chosen, covered: false };

      chosen.push(next[0]);
      balance -= next[1];
    }
  }

  return { batches: chosen, covered: true };
}

const thousandths = (value: string) => Math.round(Number(value) * 1000);

/** The cuttings `batchesToUndo` names for this fabric, as records to show and link to. */
export async function stockBlockers(
  tx: Db,
  fabricId: string,
  changes: { date: string; quantity: number }[],
): Promise<{ blockers: RecordRef[]; covered: boolean }> {
  const from = changes.map((change) => change.date).sort()[0]!;
  const [[opening], rows] = await Promise.all([
    tx.$queryRaw<{ balance: string }[]>`
      SELECT COALESCE(sum(qty_in - qty_out), 0)::text AS balance FROM fabric_movements
      WHERE fabric_id = ${fabricId}::uuid AND movement_date < ${from}::date`,
    tx.$queryRaw<{ date: string; qty: string; batch_id: string | null }[]>`
      SELECT movement_date::text AS date, (qty_in - qty_out)::text AS qty, cutting_batch_id AS batch_id
      FROM fabric_movements WHERE fabric_id = ${fabricId}::uuid AND movement_date >= ${from}::date
      ORDER BY movement_date, seq`,
  ]);
  const { batches, covered } = batchesToUndo(
    thousandths(opening!.balance),
    rows.map((row) => ({ date: row.date, qty: thousandths(row.qty), batchId: row.batch_id })),
    changes.map((change) => ({ date: change.date, qty: Math.round(change.quantity * 1000) })),
  );

  if (!batches.length) return { blockers: [], covered };

  const found = await tx.$queryRaw<{ id: string; number: number; lot_number: string; created_at: Date }[]>`
    SELECT b.id, b.number, l.lot_number, b.created_at FROM cutting_batches b JOIN production_lots l ON l.id = b.lot_id
    WHERE b.id = ANY(${batches}::uuid[])`;
  const blockers = found.map((batch) => ({
    kind: "cuttingBatch",
    id: batch.id,
    number: cutNumber(batch.number),
    label: `Cutting ${cutNumber(batch.number)} · ${batch.lot_number}`,
    href: `/cutting/${batch.id}`,
    postedAt: batch.created_at,
  }));

  return { blockers, covered };
}
