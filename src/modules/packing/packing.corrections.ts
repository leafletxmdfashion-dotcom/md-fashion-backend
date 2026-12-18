import { Prisma, type Db } from "../../db/prisma";
import type { CorrectionHandler, RecordRef } from "../corrections/registry";
import { dispatchBlockers, shortfalls } from "../godown/godown-blockers";
import { NO_PACKING_PAY, packingNumber, removeEntry } from "./packing.service";

const pcs = (count: number) => `${count.toLocaleString("en-IN")} pcs`;

export interface PackingDoc {
  id: string;
  number: number;
  lot_id: string;
  lot_number: string;
  article_id: string;
  article_name: string;
  who: string | null;
  pieces: number;
  earning: string;
  created_by: string;
  created_at: Date;
}

const SELECT = Prisma.sql`
  SELECT e.id, e.number, e.lot_id, l.lot_number, l.article_id, l.article_name, COALESCE(e.team_name, e.packer_name) AS who,
         e.pieces, e.earning::text AS earning, e.created_by, e.created_at
  FROM packing_entries e JOIN production_lots l ON l.id = e.lot_id`;

const ref = (doc: PackingDoc): RecordRef => ({
  kind: "packing-entry",
  id: doc.id,
  number: packingNumber(doc.number),
  label: `Packing ${packingNumber(doc.number)} · ${doc.lot_number} · ${doc.who ?? NO_PACKING_PAY} · ${pcs(doc.pieces)}`,
  href: `/packing?tab=entries&entry=${doc.id}`,
  postedAt: doc.created_at,
});

/**
 * The packing entries that used Good pieces a change would take away: per short size of the lot,
 * the newest live entries until they cover the shortage (a lot's Good pieces are shared).
 */
export async function packingRefs(tx: Db, lotId: string, short: { sizeLabel: string; short: number }[]) {
  const found = new Map<string, RecordRef>();

  for (const gap of short) {
    const rows = await tx.$queryRaw<(PackingDoc & { quantity: number })[]>`
      ${SELECT} JOIN packing_lines pl ON pl.entry_id = e.id AND pl.size_label = ${gap.sizeLabel}
      WHERE e.lot_id = ${lotId}::uuid AND e.status = 'POSTED'
      ORDER BY e.pack_date DESC, e.created_at DESC`;
    let covered = 0;

    for (const row of rows) {
      if (covered >= gap.short) break;

      covered += row.quantity;
      found.set(row.id, ref(row));
    }
  }

  return [...found.values()];
}

/** A packing entry: dispatches that took its pieces out of the godown stop a delete. */
export const packingCorrection: CorrectionHandler<PackingDoc> = {
  kind: "packing-entry",
  permission: "packing.manage",
  seasonTable: "packing_entries",
  async load(tx, id, lock) {
    if (lock) {
      // The lot first, then the entry: the order packing itself locks in.
      await tx.$queryRaw`
        SELECT id FROM production_lots WHERE id = (SELECT lot_id FROM packing_entries WHERE id = ${id}::uuid) FOR UPDATE`;
    }

    const [doc] = await tx.$queryRaw<PackingDoc[]>`
      ${SELECT} WHERE e.id = ${id}::uuid AND e.status = 'POSTED' ${lock ? Prisma.sql`FOR UPDATE OF e` : Prisma.empty}`;

    return doc ?? null;
  },
  ref,
  createdById: (doc) => doc.created_by,
  async dependents(tx, doc) {
    const [lines, stock] = await Promise.all([
      tx.packingLine.findMany({ where: { entryId: doc.id }, select: { sizeLabel: true, quantity: true } }),
      tx.$queryRaw<{ size_label: string; balance: number }[]>`
        SELECT size_label, balance FROM godown_stock WHERE article_id = ${doc.article_id}::uuid`,
    ]);
    const balances = new Map(stock.map((row) => [`${doc.article_id}|${row.size_label}`, row.balance]));

    return dispatchBlockers(
      tx,
      shortfalls(
        balances,
        lines.map((line) => ({ articleId: doc.article_id, sizeLabel: line.sizeLabel, quantity: line.quantity })),
      ),
    );
  },
  hardBlock: () => Promise.resolve(null),
  effects(_tx, doc, showMoney) {
    const effects = [
      `${pcs(doc.pieces)} of ${doc.article_name} leave the godown and wait to be packed again (${doc.lot_number})`,
    ];

    if (showMoney && Number(doc.earning) !== 0) {
      effects.push(
        `Packing pay falls by Rs ${Number(doc.earning).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`,
      );
    }

    return Promise.resolve(effects);
  },
  remove: (tx, actor, doc, reason, ctx) => removeEntry(tx, actor, doc.id, reason ?? "Deleted", ctx),
};
