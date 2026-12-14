import { Prisma, type Db } from "../../db/prisma";
import type { CorrectionHandler } from "../corrections/registry";
import { dispatchCode } from "./godown-blockers";
import { importNumber, loadDispatch, removeDispatch, type DispatchDoc } from "./godown.service";
import { importBlockers, loadImport, removeImport, type ImportDoc } from "./imports";

const pcs = (count: number) => `${count.toLocaleString("en-IN")} pcs`;

async function closedSeason(tx: Db, table: "dispatches" | "vendor_imports", id: string) {
  const [row] = await tx.$queryRaw<{ closed: boolean }[]>`
    SELECT s.status <> 'OPEN' AS closed FROM ${Prisma.raw(table)} r JOIN seasons s ON s.id = r.season_id
    WHERE r.id = ${id}::uuid`;
  return row?.closed ? "It belongs to an ended season." : null;
}

/** Godown stock per line before → after a delete. */
async function stockEffects(tx: Db, lines: DispatchDoc["lines"], sign: 1 | -1) {
  const effects: string[] = [];
  for (const line of lines) {
    const [row] = await tx.$queryRaw<{ balance: number }[]>`
      SELECT balance FROM godown_stock WHERE article_id = ${line.articleId}::uuid AND size_label = ${line.sizeLabel}`;
    const balance = row?.balance ?? 0;
    effects.push(
      `${line.name} ${line.sizeLabel} in the godown ${pcs(balance)} → ${pcs(Math.max(0, balance + sign * line.quantity))}`,
    );
  }
  return effects;
}

/** A dispatch: deleting it only puts pieces back, so nothing depends on it. */
export const dispatchCorrection: CorrectionHandler<DispatchDoc> = {
  kind: "dispatch",
  permission: "godown.manage",
  load: (tx, id, lock) => loadDispatch(tx, id, lock),
  ref: (doc) => ({
    kind: "dispatch",
    id: doc.id,
    number: dispatchCode(doc.number),
    label: `Dispatch ${dispatchCode(doc.number)} · ${doc.party} · ${pcs(doc.pieces)}`,
    href: `/godown/dispatches/${doc.id}`,
    postedAt: doc.createdAt,
  }),
  createdById: (doc) => doc.createdById,
  dependents: () => Promise.resolve([]),
  hardBlock: (tx, doc) => closedSeason(tx, "dispatches", doc.id),
  effects: (tx, doc) => stockEffects(tx, doc.lines, 1),
  remove: (tx, actor, doc, reason, ctx) => removeDispatch(tx, actor, doc, reason, ctx),
};

/** A vendor import: blocked by the dispatches that took its pieces. */
export const importCorrection: CorrectionHandler<ImportDoc> = {
  kind: "import",
  permission: "godown.import",
  load: (tx, id, lock) => loadImport(tx, id, lock),
  ref: (doc) => ({
    kind: "import",
    id: doc.id,
    number: importNumber(doc.number),
    label: `Import ${importNumber(doc.number)} · ${doc.vendor} · ${pcs(doc.pieces)}`,
    href: `/godown/imports/${doc.id}`,
    postedAt: doc.createdAt,
  }),
  createdById: (doc) => doc.createdById,
  dependents: (tx, doc) => importBlockers(tx, doc.lines),
  hardBlock: (tx, doc) => closedSeason(tx, "vendor_imports", doc.id),
  async effects(tx, doc, showMoney) {
    const effects = await stockEffects(tx, doc.lines, -1);
    if (showMoney)
      effects.push(
        `Bought-in items fall by Rs ${Number(doc.amount).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`,
      );
    return effects;
  },
  remove: (tx, actor, doc, reason, ctx) => removeImport(tx, actor, doc, reason, ctx),
};
