import { Prisma } from "../../db/prisma";
import type { CorrectionHandler, RecordRef } from "../corrections/registry";
import { issueNumber } from "../stitching/stitching.service";
import { reuseCode, reusesOfBatch } from "../wastage/source-ref";
import { cutNumber } from "./cutting.repository";
import { removeBatch } from "./cutting.service";

const pcs = (count: number) => `${count.toLocaleString("en-IN")} pcs`;

export interface BatchDoc {
  id: string;
  number: number;
  status: "ISSUED" | "FINALIZED";
  lot_id: string;
  lot_number: string;
  lot_status: string;
  fabric_name: string;
  fabric_unit: string;
  pieces: number;
  held: string;
  created_by: string;
  created_at: Date;
}

/** A cutting as a record in a delete preview (also what a purchase's delete names as its blocker). */
export const batchRef = (doc: Pick<BatchDoc, "id" | "number" | "lot_number" | "created_at">): RecordRef => ({
  kind: "cutting-batch",
  id: doc.id,
  number: cutNumber(doc.number),
  label: `Cutting ${cutNumber(doc.number)} · ${doc.lot_number}`,
  href: `/cutting/${doc.id}`,
  postedAt: doc.created_at,
});

/** A cutting that holds fabric: stitching issues that took its pieces stop a delete. */
export const batchCorrection: CorrectionHandler<BatchDoc> = {
  kind: "cutting-batch",
  permission: "cutting.reverse",
  seasonTable: "cutting_batches",
  async load(tx, id, lock) {
    if (lock) {
      // The lot first, then the batch: the order cutting itself locks in.
      await tx.$queryRaw`
        SELECT id FROM production_lots WHERE id = (SELECT lot_id FROM cutting_batches WHERE id = ${id}::uuid) FOR UPDATE`;
    }

    const [doc] = await tx.$queryRaw<BatchDoc[]>`
      SELECT b.id, b.number, b.status, b.lot_id, l.lot_number, l.status AS lot_status, f.name AS fabric_name,
             f.unit AS fabric_unit, b.created_by, b.created_at,
             (SELECT COALESCE(sum(accepted_quantity), 0)::int FROM cutting_outputs WHERE batch_id = b.id) AS pieces,
             (SELECT COALESCE(sum(r.issued_kg - CASE WHEN r.status = 'FINALIZED' THEN r.returned_kg ELSE 0 END), 0)::text
              FROM cutting_rolls r WHERE r.batch_id = b.id AND r.status NOT IN ('DRAFT', 'REVERSED')) AS held
      FROM cutting_batches b JOIN production_lots l ON l.id = b.lot_id JOIN fabrics f ON f.id = l.fabric_id
      WHERE b.id = ${id}::uuid AND b.status IN ('ISSUED', 'FINALIZED') ${lock ? Prisma.sql`FOR UPDATE OF b` : Prisma.empty}`;

    return doc ?? null;
  },
  ref: batchRef,
  createdById: (doc) => doc.created_by,
  /**
   * Issues holding pieces of this cutting: those whose recorded sources name its outputs, and
   * issues from before sources were kept whose sizes one of its outputs could have fed.
   */
  async dependents(tx, doc) {
    const rows = await tx.$queryRaw<
      { id: string; number: number; team_name: string; pieces: number; created_at: Date }[]
    >`
      SELECT i.id, i.number, i.team_name, i.created_at,
             (SELECT COALESCE(sum(quantity), 0)::int FROM stitching_issue_lines WHERE issue_id = i.id) AS pieces
      FROM stitching_issues i
      WHERE i.lot_id = ${doc.lot_id}::uuid AND i.status = 'POSTED' AND (
        EXISTS (SELECT 1 FROM stitching_issue_allocations a
                JOIN stitching_issue_lines sl ON sl.id = a.issue_line_id
                JOIN cutting_outputs o ON o.id = a.cutting_output_id
                WHERE sl.issue_id = i.id AND o.batch_id = ${doc.id}::uuid)
        OR (NOT EXISTS (SELECT 1 FROM stitching_issue_allocations a JOIN stitching_issue_lines sl ON sl.id = a.issue_line_id
                        WHERE sl.issue_id = i.id)
            AND EXISTS (SELECT 1 FROM stitching_issue_lines sl JOIN cutting_outputs o
                          ON o.batch_id = ${doc.id}::uuid AND o.size_label = sl.size_label
                         AND (sl.colour = '' OR o.colour_name = sl.colour)
                         AND o.available_for_stitching < o.accepted_quantity
                        WHERE sl.issue_id = i.id)))`;

    // Cuttings made from this cutting's offcuts stand on it too.
    const recut = (await reusesOfBatch(tx, doc.id)).filter((reuse) => reuse.kind === "CUTTING");

    return [
      ...rows.map((row) => ({
        kind: "stitching-issue",
        id: row.id,
        number: issueNumber(row.number),
        label: `Issue ${issueNumber(row.number)} · ${doc.lot_number} · ${row.team_name} · ${pcs(row.pieces)}`,
        href: `/stitching?issue=${row.id}`,
        postedAt: row.created_at,
      })),
      ...recut.map(batchRef),
    ];
  },
  async hardBlock(tx, doc) {
    if (doc.lot_status === "COMPLETED") return `${doc.lot_number} is completed. Reopen it first.`;

    // Items made from its wastage in Stitching are reversed on the Wastage tab, not from here.
    const made = (await reusesOfBatch(tx, doc.id)).find((reuse) => reuse.kind === "STITCHING");

    return made ? `Its wastage was made into ${reuseCode(made)} (${made.lot_number}). Reverse that on the Wastage tab first.` : null;
  },
  effects(_tx, doc) {
    const unit = doc.fabric_unit === "KG" ? "kg" : "m";
    const held = Number(doc.held).toLocaleString("en-IN", { maximumFractionDigits: 3 });

    // Issued only: nothing was cut or costed yet.
    if (doc.status === "ISSUED") {
      return Promise.resolve([`${held} ${unit} of ${doc.fabric_name} go back to the store`]);
    }

    return Promise.resolve([
      `${pcs(doc.pieces)} cut for ${doc.lot_number} are no longer available`,
      `${held} ${unit} of ${doc.fabric_name} go back to the store; its cutting cost and cutting pay are taken back`,
    ]);
  },
  remove: (tx, actor, doc, reason, ctx) => removeBatch(tx, actor, doc.id, reason ?? "Deleted", ctx),
};
