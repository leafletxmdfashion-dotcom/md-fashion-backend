import { Prisma, type Db } from "../../db/prisma";
import type { RecordRef } from "../corrections/registry";

export const dispatchCode = (number: number) => `DS-${String(number).padStart(4, "0")}`;

/** Pieces an item size would be short by if a change went ahead. */
export interface Shortfall {
  articleId: string;
  sizeLabel: string;
  short: number;
}

/**
 * The dispatches that took the pieces a change would remove: per short item size, the newest live
 * dispatches until they cover the shortfall (godown stock is shared, so older ones are not needed).
 */
export async function dispatchBlockers(tx: Db, shortfalls: Shortfall[]): Promise<RecordRef[]> {
  const found = new Map<string, RecordRef>();

  for (const gap of shortfalls.filter((item) => item.short > 0)) {
    const rows = await tx.$queryRaw<
      { id: string; number: number; party: string; pieces: number; qty: number; created_at: Date }[]
    >`
      SELECT d.id, d.number, d.party, d.pieces, m.qty_out AS qty, d.created_at
      FROM godown_movements m JOIN dispatches d ON d.id = m.dispatch_id
      WHERE m.type = 'DISPATCH' AND d.status = 'POSTED'
        AND m.article_id = ${gap.articleId}::uuid AND m.size_label = ${gap.sizeLabel}
      ORDER BY d.dispatch_date DESC, d.created_at DESC`;
    let covered = 0;

    for (const row of rows) {
      if (covered >= gap.short) break;
      covered += row.qty;
      found.set(row.id, {
        kind: "dispatch",
        id: row.id,
        number: dispatchCode(row.number),
        label: `Dispatch ${dispatchCode(row.number)} · ${row.party} · ${row.pieces} pcs`,
        href: `/godown/dispatches/${row.id}`,
        postedAt: row.created_at,
      });
    }
  }

  return [...found.values()];
}

/** Per item size: what the change takes out minus what it puts back, against the locked balances. */
export function shortfalls(
  balances: Map<string, number>,
  removed: { articleId: string; sizeLabel: string; quantity: number }[],
  added: { articleId: string; sizeLabel: string; quantity: number }[] = [],
): Shortfall[] {
  const change = new Map<string, number>();
  for (const line of removed) {
    const key = `${line.articleId}|${line.sizeLabel}`;
    change.set(key, (change.get(key) ?? 0) - line.quantity);
  }
  for (const line of added) {
    const key = `${line.articleId}|${line.sizeLabel}`;
    change.set(key, (change.get(key) ?? 0) + line.quantity);
  }
  return [...change.entries()].flatMap(([key, delta]) => {
    const after = (balances.get(key) ?? 0) + delta;
    const [articleId, sizeLabel] = key.split("|") as [string, string];
    return after < 0 ? [{ articleId, sizeLabel, short: -after }] : [];
  });
}

export const notReplaced = (alias: string, table: "dispatches" | "vendor_imports") =>
  Prisma.sql`NOT EXISTS (SELECT 1 FROM ${Prisma.raw(table)} n WHERE n.replaces_id = ${Prisma.raw(alias)}.id)`;
