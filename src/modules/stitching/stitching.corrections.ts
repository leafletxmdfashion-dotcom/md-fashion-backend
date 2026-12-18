import { Prisma, type Db } from "../../db/prisma";
import type { CorrectionHandler, RecordRef } from "../corrections/registry";
import { packingRefs } from "../packing/packing.corrections";
import { packingBalance } from "../packing/packing.service";
import { issueNumber, receiptNumber, removeIssue, removeReceipt, reworkNumber, wastageNumber } from "./stitching.service";

const pcs = (count: number) => `${count.toLocaleString("en-IN")} pcs`;
const rupees = (amount: string | number) =>
  `Rs ${Number(amount).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The lot first, then the issue: the order every stitching posting locks in. */
async function lockLotOf(tx: Db, lotId: string) {
  await tx.$queryRaw`SELECT id FROM production_lots WHERE id = ${lotId}::uuid FOR UPDATE`;
}

export interface IssueDoc {
  id: string;
  number: number;
  lot_id: string;
  lot_number: string;
  team_name: string;
  pieces: number;
  created_by: string;
  created_at: Date;
  wastage_number: number | null;
}

const issueRef = (doc: Pick<IssueDoc, "id" | "number" | "lot_number" | "team_name" | "pieces" | "created_at">): RecordRef => ({
  kind: "stitching-issue",
  id: doc.id,
  number: issueNumber(doc.number),
  label: `Issue ${issueNumber(doc.number)} · ${doc.lot_number} · ${doc.team_name} · ${pcs(doc.pieces)}`,
  href: `/stitching?issue=${doc.id}`,
  postedAt: doc.created_at,
});

/** A stitching issue: its receipts stop a delete; deleting it puts its pieces back exactly where they came from. */
export const issueCorrection: CorrectionHandler<IssueDoc> = {
  kind: "stitching-issue",
  permission: "stitching.reverse",
  seasonTable: "stitching_issues",
  async load(tx, id, lock) {
    if (lock) {
      const found = await tx.stitchingIssue.findUnique({ where: { id }, select: { lotId: true } });

      if (!found) return null;

      await lockLotOf(tx, found.lotId);
    }

    const [doc] = await tx.$queryRaw<IssueDoc[]>`
      SELECT i.id, i.number, i.lot_id, l.lot_number, i.team_name, i.created_by, i.created_at,
             (SELECT COALESCE(sum(quantity), 0)::int FROM stitching_issue_lines WHERE issue_id = i.id) AS pieces,
             (SELECT w.number FROM wastage_entries w WHERE w.lot_id = i.lot_id) AS wastage_number
      FROM stitching_issues i JOIN production_lots l ON l.id = i.lot_id
      WHERE i.id = ${id}::uuid AND i.status = 'POSTED' ${lock ? Prisma.sql`FOR UPDATE OF i` : Prisma.empty}`;

    return doc ?? null;
  },
  ref: issueRef,
  createdById: (doc) => doc.created_by,
  async dependents(tx, doc) {
    const rows = await tx.$queryRaw<ReceiptDoc[]>`${RECEIPT_SELECT} WHERE r.issue_id = ${doc.id}::uuid AND r.status = 'POSTED'`;

    return rows.map(receiptRef);
  },
  hardBlock: (_tx, doc) =>
    Promise.resolve(
      doc.wastage_number === null
        ? null
        : `It was made from wastage. Delete ${wastageNumber(doc.wastage_number)} on the Made from wastage tab instead.`,
    ),
  effects: (_tx, doc) =>
    Promise.resolve([`${pcs(doc.pieces)} of ${doc.lot_number} wait for stitching again (no longer with ${doc.team_name})`]),
  remove: (tx, actor, doc, reason, ctx) => removeIssue(tx, actor, doc.id, reason ?? "Deleted", ctx),
};

export const receiptRefsOfLot = async (tx: Db, lotId: string): Promise<RecordRef[]> =>
  (await tx.$queryRaw<ReceiptDoc[]>`${RECEIPT_SELECT} WHERE i.lot_id = ${lotId}::uuid AND r.status = 'POSTED'`).map(receiptRef);

export interface ReceiptDoc {
  id: string;
  number: number;
  issue_id: string;
  issue_number: number;
  lot_id: string;
  lot_number: string;
  team_name: string;
  good: number;
  received: number;
  created_by: string;
  created_at: Date;
}

const RECEIPT_SELECT = Prisma.sql`
  SELECT r.id, r.number, r.issue_id, i.number AS issue_number, i.lot_id, l.lot_number, i.team_name, r.good,
         (SELECT COALESCE(sum(received), 0)::int FROM stitching_receipt_lines WHERE receipt_id = r.id) AS received,
         r.created_by, r.created_at
  FROM stitching_receipts r JOIN stitching_issues i ON i.id = r.issue_id JOIN production_lots l ON l.id = i.lot_id`;

function receiptRef(doc: ReceiptDoc): RecordRef {
  return {
    kind: "stitching-receipt",
    id: doc.id,
    number: receiptNumber(doc.number),
    label: `Receipt ${receiptNumber(doc.number)} · ${doc.lot_number} · ${doc.team_name} · ${pcs(doc.received)}`,
    href: `/stitching?issue=${doc.issue_id}`,
    postedAt: doc.created_at,
  };
}

/** A stitching receipt: packing that used its Good pieces stops a delete; resolved rework stops it for good. */
export const receiptCorrection: CorrectionHandler<ReceiptDoc> = {
  kind: "stitching-receipt",
  permission: "stitching.reverse",
  seasonTable: "stitching_receipts",
  async load(tx, id, lock) {
    if (lock) {
      const [found] = await tx.$queryRaw<{ lot_id: string; issue_id: string }[]>`
        SELECT i.lot_id, i.id AS issue_id FROM stitching_receipts r JOIN stitching_issues i ON i.id = r.issue_id
        WHERE r.id = ${id}::uuid`;

      if (!found) return null;

      await lockLotOf(tx, found.lot_id);
      await tx.$queryRaw`SELECT id FROM stitching_issues WHERE id = ${found.issue_id}::uuid FOR UPDATE`;
    }

    const [doc] = await tx.$queryRaw<ReceiptDoc[]>`
      ${RECEIPT_SELECT} WHERE r.id = ${id}::uuid AND r.status = 'POSTED' ${lock ? Prisma.sql`FOR UPDATE OF r` : Prisma.empty}`;

    return doc ?? null;
  },
  ref: receiptRef,
  createdById: (doc) => doc.created_by,
  /** Good pieces are shared by the lot: per size, the newest packing entries until the shortage is covered. */
  async dependents(tx, doc) {
    const [lines, balances] = await Promise.all([
      tx.stitchingReceiptLine.findMany({ where: { receiptId: doc.id }, select: { sizeLabel: true, good: true } }),
      packingBalance(tx, doc.lot_id),
    ]);
    const short = balances.flatMap((balance) => {
      const good = lines.filter((line) => line.sizeLabel === balance.size).reduce((sum, line) => sum + line.good, 0);
      const missing = balance.packed - (balance.good - good);

      return good > 0 && missing > 0 ? [{ sizeLabel: balance.size, short: missing }] : [];
    });

    return packingRefs(tx, doc.lot_id, short);
  },
  async hardBlock(tx, doc) {
    const [resolved] = await tx.$queryRaw<{ number: number; recovered: number; failed: number }[]>`
      SELECT number, recovered, failed FROM rework_items
      WHERE receipt_id = ${doc.id}::uuid AND status <> 'CANCELLED' AND (recovered > 0 OR failed > 0)
      ORDER BY number LIMIT 1`;

    if (resolved) {
      return `Rework ${reworkNumber(resolved.number)} from it has been resolved (${resolved.recovered} fixed, ${resolved.failed} rejected), so the receipt stays. Enter the difference as a new receipt or rework result instead.`;
    }

    return null;
  },
  async effects(tx, doc, showMoney) {
    const effects = [`${pcs(doc.received)} of ${doc.lot_number} go back to ${doc.team_name} (issue ${issueNumber(doc.issue_number)})`];

    if (showMoney) {
      const [paid] = await tx.$queryRaw<{ amount: string }[]>`
        SELECT (COALESCE((SELECT sum(amount) FROM karigar_ledger WHERE source_type = 'STITCHING' AND source_id = ${doc.id}::uuid), 0)
              + COALESCE((SELECT sum(amount) FROM rate_change_allocations WHERE origin_id = ${doc.id}::uuid), 0))::text AS amount`;

      if (Number(paid!.amount) !== 0) effects.push(`Stitching pay falls by ${rupees(paid!.amount)}`);
    }

    return effects;
  },
  remove: (tx, actor, doc, reason, ctx) => removeReceipt(tx, actor, doc.id, reason ?? "Deleted", ctx),
};
