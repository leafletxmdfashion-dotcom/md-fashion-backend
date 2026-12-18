import type { Request, RequestHandler, Router } from "express";
import { z } from "zod";

import { prisma, Prisma, transaction } from "../../db/prisma";
import { businessDate } from "../../lib/business-date";
import { allRows, sendCsv } from "../../lib/csv-export";
import { errors } from "../../lib/errors";
import { idempotencyKey, once } from "../../lib/idempotency";
import { contains, page } from "../../lib/list-query";
import { actorOf, can, clientMeta } from "../../lib/request";
import { articleService } from "../articles/article.service";
import { recordAudit } from "../audit/audit.service";
import { CALCULATION_VERSION } from "../cutting/cutting.calc";
import { articleRef } from "../cutting/cutting.schema";
import { cuttingService } from "../cutting/cutting.service";
import { itemSizeLabels } from "../godown/godown.service";
import { lockEligibleWorker } from "../karigars/season-roster";
import { requirePermission } from "../permissions/permission.middleware";
import type { AuthContext, ClientMeta } from "../sessions/session.types";
import { liveOffcut, lockSource, wastageSourceRef } from "./source-ref";

// Offcut sources and their reuse. A finalized cutting's WASTAGE movement is an offcut: it is listed
// as a source until someone marks it used up. A reuse (a cutting from wastage, or items made directly
// in Stitching) names its source; the register shows each offcut with its estimate and every reuse.
// The estimate is never drawn down: pieces are counted, the offcut's kg is only what cutting worked out.

function audit(actor: AuthContext, meta: ClientMeta) {
  return { actorUserId: actor.user.id, sessionId: actor.sessionId, meta };
}

const cutNumber = (number: number) => `CUT-${String(number).padStart(4, "0")}`;
const entryNumber = (number: number) => `WU-${String(number).padStart(4, "0")}`;

// ── Sources (the picker) ───────────────────────────────────────────────────

const paging = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};

export const sourceListSchema = z.object({
  search: z.string().trim().max(100).optional(),
  fabricId: z.uuid().optional(),
  seasonId: z.uuid().optional(),
  /** With a season: also offcuts left by earlier seasons (their own season is shown on each). */
  carried: z.literal("1").optional(),
  ...paging,
});

export const registerSchema = sourceListSchema.extend({ status: z.enum(["AVAILABLE", "USED_UP"]).optional() });

type SourceQuery = z.infer<typeof registerSchema>;

interface SourceRow {
  kind: "LISTED_OFFCUT" | "FABRIC_REFERENCE";
  id: string;
  fabric_id: string;
  fabric_code: string;
  fabric_name: string;
  fabric_unit: string;
  colour: string;
  thaan: string;
  date: string | null;
  season_id: string | null;
  season_name: string | null;
  quantity: string | null;
  batch_id: string | null;
  batch_number: number | null;
  lot_id: string | null;
  lot_number: string | null;
  used_up_at: Date | null;
  used_up_by: string | null;
  note: string | null;
}

const OFFCUTS = Prisma.sql`
  SELECT 'LISTED_OFFCUT' AS kind, m.id, m.fabric_id, m.colour, m.thaan, m.movement_date::text AS date, m.season_id,
         m.quantity::numeric(18, 3)::text AS quantity, b.id AS batch_id, b.number AS batch_number,
         l.id AS lot_id, l.lot_number, s.used_up_at, uu.name AS used_up_by, s.note
  FROM cutting_movements m
  JOIN cutting_batches b ON b.id = m.batch_id
  JOIN production_lots l ON l.id = m.lot_id
  LEFT JOIN wastage_source_status s ON s.cutting_movement_id = m.id
  LEFT JOIN users uu ON uu.id = s.used_up_by
  WHERE ${liveOffcut("m", "b")}`;

/** Fabrics named as the source of unlisted scrap: they have reuse to show, but no offcut on a list. */
const REFERENCES = Prisma.sql`
  SELECT 'FABRIC_REFERENCE', f.id, f.id, '', '', NULL, NULL::uuid, NULL, NULL::uuid, NULL::int, NULL::uuid, NULL,
         NULL::timestamptz, NULL, NULL
  FROM fabrics f
  WHERE EXISTS (SELECT 1 FROM cutting_batches cb WHERE cb.wastage_fabric_id = f.id)
     OR EXISTS (SELECT 1 FROM wastage_entries we WHERE we.source_fabric_id = f.id)`;

function sourceFilter(query: SourceQuery): Prisma.Sql {
  const clauses: Prisma.Sql[] = [Prisma.sql`true`];

  if (query.fabricId) clauses.push(Prisma.sql`src.fabric_id = ${query.fabricId}::uuid`);

  if (query.seasonId) {
    clauses.push(
      query.carried
        ? Prisma.sql`(src.season_id = ${query.seasonId}::uuid
            OR src.date::date < (SELECT start_date FROM seasons WHERE id = ${query.seasonId}::uuid))`
        : Prisma.sql`src.season_id = ${query.seasonId}::uuid`,
    );
  }

  if (query.status === "AVAILABLE") clauses.push(Prisma.sql`src.kind = 'LISTED_OFFCUT' AND src.used_up_at IS NULL`);

  if (query.status === "USED_UP") clauses.push(Prisma.sql`src.used_up_at IS NOT NULL`);

  if (query.search) {
    const pattern = contains(query.search);

    clauses.push(Prisma.sql`(f.search_text LIKE ${pattern} OR lower(src.colour) LIKE ${pattern}
      OR lower(COALESCE(src.lot_number, '')) LIKE ${pattern}
      OR 'cut-' || lpad(src.batch_number::text, 4, '0') LIKE ${pattern})`);
  }

  return Prisma.sql`WHERE ${Prisma.join(clauses, " AND ")}`;
}

async function sourceRows(source: Prisma.Sql, query: SourceQuery) {
  const from = Prisma.sql`
    FROM (${source}) src JOIN fabrics f ON f.id = src.fabric_id LEFT JOIN seasons se ON se.id = src.season_id
    ${sourceFilter(query)}`;
  const [rows, [count]] = await Promise.all([
    prisma.$queryRaw<SourceRow[]>`
      SELECT src.*, f.code AS fabric_code, f.name AS fabric_name, f.unit AS fabric_unit, se.name AS season_name
      ${from}
      ORDER BY src.date DESC NULLS LAST, src.batch_number DESC NULLS LAST, src.colour, src.id ${page(query)}`,
    prisma.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total ${from}`,
  ]);

  return { rows, total: count!.total };
}

const sourceDto = (row: SourceRow) => ({
  id: row.id,
  kind: row.kind,
  fabric: { id: row.fabric_id, code: row.fabric_code, name: row.fabric_name, unit: row.fabric_unit },
  batch: row.batch_id ? { id: row.batch_id, number: row.batch_number!, code: cutNumber(row.batch_number!) } : null,
  lot: row.lot_id ? { id: row.lot_id, lotNumber: row.lot_number! } : null,
  colour: row.colour,
  thaan: row.thaan,
  date: row.date,
  season: row.season_id ? { id: row.season_id, name: row.season_name! } : null,
});

/** Offcuts that can be chosen: live and not used up. No quantity: an offcut is not weighed stock. */
async function listSources(query: z.infer<typeof sourceListSchema>) {
  const { rows, total } = await sourceRows(OFFCUTS, { ...query, status: "AVAILABLE" });

  return { sources: rows.map(sourceDto), total };
}

// ── Used up ────────────────────────────────────────────────────────────────

const usedUpSchema = z.strictObject({
  note: z
    .string()
    .trim()
    .max(300, "Keep the note under 300 characters.")
    .nullish()
    .transform((value) => value || null),
});

/** Marks an offcut used up (it leaves the picker) or puts it back; both are on the audit trail. */
async function setUsedUp(actor: AuthContext, id: string, usedUp: boolean, note: string | null, meta: ClientMeta) {
  await transaction(async (tx) => {
    const [found] = await tx.$queryRaw<{ id: string }[]>`
      SELECT m.id FROM cutting_movements m JOIN cutting_batches b ON b.id = m.batch_id
      WHERE m.id = ${id}::uuid AND ${liveOffcut("m", "b")} FOR SHARE OF b`;

    if (!found) throw errors.notFound("Offcut");

    const changed = usedUp
      ? await tx.$executeRaw`
          INSERT INTO wastage_source_status (cutting_movement_id, used_up_by, note)
          VALUES (${id}::uuid, ${actor.user.id}::uuid, ${note}) ON CONFLICT DO NOTHING`
      : await tx.$executeRaw`DELETE FROM wastage_source_status WHERE cutting_movement_id = ${id}::uuid`;

    // Already as asked: nothing to record.
    if (changed === 0) return;

    await recordAudit(tx, {
      type: usedUp ? "WASTAGE_SOURCE_USED_UP" : "WASTAGE_SOURCE_REOPENED",
      ...audit(actor, meta),
      metadata: { cuttingMovementId: id, ...(note ? { note } : {}) },
    });
  });
}

// ── Register ───────────────────────────────────────────────────────────────

interface ReuseRow {
  source_id: string;
  kind: "CUTTING" | "STITCHING";
  id: string;
  number: number;
  status: string;
  date: string;
  pieces: number;
  lot_id: string;
  lot_number: string;
  article_name: string;
  by: string;
}

/** Every offcut with its estimate, and every reuse of it (deleted ones included, marked so). */
async function register(query: SourceQuery) {
  const { rows, total } = await sourceRows(Prisma.sql`${OFFCUTS} UNION ALL ${REFERENCES}`, query);
  const ids = rows.map((row) => row.id);
  const reuses = ids.length
    ? await prisma.$queryRaw<ReuseRow[]>`
        SELECT r.* FROM (
          SELECT COALESCE(cb.wastage_movement_id, cb.wastage_fabric_id) AS source_id, 'CUTTING' AS kind, cb.id, cb.number,
                 cb.status, cb.cutting_date::text AS date, COALESCE(cb.total_accepted_pieces, 0)::int AS pieces,
                 l.id AS lot_id, l.lot_number, l.article_name, u.name AS by, cb.created_at
          FROM cutting_batches cb JOIN production_lots l ON l.id = cb.lot_id JOIN users u ON u.id = cb.created_by
          WHERE cb.origin = 'WASTAGE'
          UNION ALL
          SELECT COALESCE(e.source_movement_id, e.source_fabric_id), 'STITCHING', e.id, e.number,
                 e.status, e.entry_date::text, e.pieces, l.id, l.lot_number, l.article_name, u.name, e.created_at
          FROM wastage_entries e JOIN production_lots l ON l.id = e.lot_id JOIN users u ON u.id = e.created_by
          WHERE num_nonnulls(e.source_movement_id, e.source_fabric_id) = 1
        ) r WHERE r.source_id = ANY(${ids}::uuid[]) ORDER BY r.created_at, r.number`
    : [];

  return {
    rows: rows.map((row) => ({
      ...sourceDto(row),
      /** What cutting worked out was left over, in the fabric's unit. An estimate: never drawn down. */
      estimate: row.quantity === null ? null : { quantity: row.quantity, unit: row.fabric_unit },
      status:
        row.kind === "FABRIC_REFERENCE"
          ? ("REFERENCE" as const)
          : row.used_up_at
            ? ("USED_UP" as const)
            : ("AVAILABLE" as const),
      usedUp: row.used_up_at ? { at: row.used_up_at, by: row.used_up_by, note: row.note } : null,
      reuses: reuses
        .filter((reuse) => reuse.source_id === row.id)
        .map((reuse) => ({
          kind: reuse.kind,
          id: reuse.id,
          code: reuse.kind === "CUTTING" ? cutNumber(reuse.number) : entryNumber(reuse.number),
          lotId: reuse.lot_id,
          lotNumber: reuse.lot_number,
          article: reuse.article_name,
          pieces: reuse.pieces,
          date: reuse.date,
          by: reuse.by,
          /** A deleted reuse stays on the register but no longer counts. */
          deleted: reuse.status === "REVERSED" || reuse.status === "DELETED",
        })),
    })),
    total,
  };
}

type RegisterRow = Awaited<ReturnType<typeof register>>["rows"][number];

const STATUS_LABEL = { AVAILABLE: "Available", USED_UP: "Used up", REFERENCE: "Fabric reference" } as const;

// ── Cutting from wastage ───────────────────────────────────────────────────

export const fromWastageSchema = z
  .strictObject({
    source: wastageSourceRef,
    article: articleRef,
    lotNumber: z.string().trim().min(1, "Enter the lot number.").max(30, "Keep it under 30 characters."),
    cuttingDate: businessDate,
    cuttingMasterId: z.uuid("Choose the cutting master."),
    notes: z
      .string()
      .trim()
      .max(500, "Keep notes under 500 characters.")
      .nullish()
      .transform((value) => value || null),
    /** Counted pieces, by size and (optionally) colour. */
    outputs: z
      .array(
        z.strictObject({
          sizeLabel: z.string().trim().min(1, "Enter the size.").max(20, "Keep the size under 20 characters."),
          colour: z.string().trim().max(50, "Keep the colour under 50 characters.").default(""),
          quantity: z
            .number({ error: "Enter the pieces." })
            .int("Use whole pieces.")
            .min(1, "Enter at least 1 piece.")
            .max(1_000_000, "Too many pieces."),
        }),
      )
      .min(1, "Add at least one size with its pieces.")
      .max(200, "Add at most 200 rows."),
  })
  .superRefine((input, ctx) => {
    const seen = new Set<string>();

    input.outputs.forEach((output, index) => {
      const key = `${output.colour.toLowerCase()}|${output.sizeLabel.toLowerCase()}`;

      if (seen.has(key))
        ctx.addIssue({ code: "custom", path: ["outputs", index, "sizeLabel"], message: "Listed twice." });

      seen.add(key);
    });
  });

type FromWastageInput = z.infer<typeof fromWastageSchema>;

/**
 * Cuts counted pieces from wastage: a new lot and a finalized cutting whose pieces wait for stitching
 * like any other. No fabric leaves the store, nothing is costed, and the cutting the offcut came
 * from is untouched. The cutting master is paid for the pieces at the season's rate, as for any cutting.
 */
async function cutFromWastage(actor: AuthContext, input: FromWastageInput, meta: ClientMeta, key: string | undefined) {
  const { batchId } = await transaction((tx) =>
    once(tx, { key, actorId: actor.user.id, scope: "cutting-from-wastage", body: input }, async () => {
      // Shared with every posting: a season cannot start or end underneath.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('seasons'))`;

      const master = await lockEligibleWorker(
        tx,
        "CUTTING",
        input.cuttingMasterId,
        "cuttingMasterId",
        "Choose an active cutting master.",
      );
      const source = await lockSource(tx, input.source);
      const [taken] = await tx.$queryRaw<{ lot_number: string }[]>`
        SELECT lot_number FROM production_lots WHERE lot_key = lower(btrim(${input.lotNumber})) FOR UPDATE`;

      // A lot holds pieces of one origin: wastage pieces get their own lot number.
      if (taken) throw errors.conflict(`Lot number ${taken.lot_number} is already used. Use another lot number.`);

      const article = await articleService.resolve(tx, actor, input.article, source.fabricId, meta);
      const sizes = await itemSizeLabels(
        tx,
        input.outputs.map((output) => ({ articleId: article.id, sizeLabel: output.sizeLabel })),
      );
      // Pieces with no colour named take the offcut's own, so they sit beside it on every screen.
      const outputs = input.outputs.map((output, index) => ({
        sizeLabel: sizes[index]!,
        colour: output.colour || source.colour || "Mixed",
        quantity: output.quantity,
      }));
      const pieces = outputs.reduce((sum, output) => sum + output.quantity, 0);
      const date = new Date(input.cuttingDate);
      const lot = await tx.productionLot.create({
        data: {
          lotNumber: input.lotNumber,
          articleId: article.id,
          articleCode: article.code,
          articleName: article.name,
          fabricId: source.fabricId,
          productionDate: date,
          targetQuantity: pieces,
          status: "ACTIVE",
          source: "WASTAGE_CUT",
          notes: input.notes,
          createdById: actor.user.id,
        },
        select: { id: true },
      });
      const colours = [...new Set(outputs.map((output) => output.colour))];
      const labels = [...new Set(outputs.map((output) => output.sizeLabel))];
      const batch = await tx.cuttingBatch.create({
        data: {
          lotId: lot.id,
          cuttingMasterId: master.id,
          cuttingDate: date,
          status: "FINALIZED",
          notes: input.notes,
          origin: "WASTAGE",
          wastageMovementId: source.movementId,
          wastageFabricId: source.movementId ? null : source.fabricId,
          // No fabric was issued: every weight is zero, and the pieces are what was counted.
          calculationVersion: CALCULATION_VERSION,
          activePalaKg: 0,
          totalIssuedKg: 0,
          totalReturnedKg: 0,
          totalConsumedKg: 0,
          totalWastageKg: 0,
          totalPala: 0,
          totalPlannedPieces: pieces,
          totalAcceptedPieces: pieces,
          fabricCost: 0,
          earningAmount: 0,
          seasonPay: true,
          finalizedById: actor.user.id,
          finalizedAt: new Date(),
          createdById: actor.user.id,
          sizes: { createMany: { data: labels.map((label, position) => ({ label, position, piecesPerPala: 0 })) } },
          colours: { createMany: { data: colours.map((name, position) => ({ name, position })) } },
        },
        select: { id: true, colours: { select: { id: true, name: true } } },
      });

      await tx.cuttingOutput.createMany({
        data: outputs.map((output, position) => ({
          batchId: batch.id,
          lotId: lot.id,
          colourId: batch.colours.find((colour) => colour.name === output.colour)!.id,
          colourName: output.colour,
          sizeLabel: output.sizeLabel,
          position,
          plannedQuantity: output.quantity,
          acceptedQuantity: output.quantity,
          availableForStitching: output.quantity,
        })),
      });
      await recordAudit(tx, {
        type: "CUTTING_FROM_WASTAGE",
        ...audit(actor, meta),
        metadata: {
          batchId: batch.id,
          lotId: lot.id,
          lotNumber: input.lotNumber,
          articleId: article.id,
          pieces,
          source: { kind: source.dto.kind, cuttingMovementId: source.movementId, fabricId: source.fabricId },
        },
      });

      return { batchId: batch.id };
    }),
  );

  return cuttingService.get(batchId, actor.user.permissions.has("costing.view"));
}

export const wastageSourceService = { listSources, register, setUsedUp, cutFromWastage };

// ── Routes ─────────────────────────────────────────────────────────────────

const idOf = (req: Request) => z.object({ id: z.uuid() }).parse(req.params).id;

/** Under /wastage: the source picker, the used-up mark, and the Stock & ledger register. */
export function wastageSourceRoutes(router: Router): void {
  // The picker serves both Cutting and Stitching: either area's view permission opens it.
  router.get("/sources", (async (req, res) => {
    if (!can(req, "production.view") && !can(req, "stitching.view")) throw errors.forbidden();

    res.json({ success: true, data: await listSources(sourceListSchema.parse(req.query)) });
  }) satisfies RequestHandler);

  const manage = requirePermission("production.manage");

  router.post("/sources/:id/used-up", manage, (async (req, res) => {
    const { note } = usedUpSchema.parse(req.body ?? {});

    await setUsedUp(actorOf(req), idOf(req), true, note, clientMeta(req));
    res.json({ success: true, data: { usedUp: true } });
  }) satisfies RequestHandler);

  router.delete("/sources/:id/used-up", manage, (async (req, res) => {
    await setUsedUp(actorOf(req), idOf(req), false, null, clientMeta(req));
    res.json({ success: true, data: { usedUp: false } });
  }) satisfies RequestHandler);

  const ledger = requirePermission("fabric.view");

  router.get("/register", ledger, (async (req, res) => {
    res.json({ success: true, data: await register(registerSchema.parse(req.query)) });
  }) satisfies RequestHandler);

  router.get("/register/export", ledger, (async (req, res) => {
    const { rows } = await register(allRows(registerSchema.parse(req.query)));
    // One line per reuse; an offcut nobody has reused yet still gets its own line.
    const lines = rows.flatMap((row) =>
      (row.reuses.length ? row.reuses : [null]).map((reuse, index) => ({ row, reuse, key: `${row.id}:${index}` })),
    );

    sendCsv<{ row: RegisterRow; reuse: RegisterRow["reuses"][number] | null; key: string }>(
      req,
      res,
      "wastage-register",
      [
        { header: "Fabric", value: ({ row }) => row.fabric.name },
        { header: "From cutting", value: ({ row }) => row.batch?.code ?? null },
        { header: "From lot", value: ({ row }) => row.lot?.lotNumber ?? null },
        { header: "Colour", value: ({ row }) => row.colour || null },
        { header: "Date", value: ({ row }) => row.date },
        { header: "Season", value: ({ row }) => row.season?.name ?? null },
        { header: "Estimated offcut", value: ({ row }) => row.estimate?.quantity ?? null },
        { header: "Unit", value: ({ row }) => (row.estimate ? (row.estimate.unit === "KG" ? "kg" : "m") : null) },
        { header: "Status", value: ({ row }) => STATUS_LABEL[row.status] },
        { header: "Reused in", value: ({ reuse }) => reuse?.code ?? null },
        {
          header: "Reuse",
          value: ({ reuse }) => (reuse ? (reuse.kind === "CUTTING" ? "Cutting" : "Stitching") : null),
        },
        { header: "Reuse lot", value: ({ reuse }) => reuse?.lotNumber ?? null },
        { header: "Item", value: ({ reuse }) => reuse?.article ?? null },
        { header: "Pieces", value: ({ reuse }) => reuse?.pieces ?? null },
        { header: "Reuse date", value: ({ reuse }) => reuse?.date ?? null },
        { header: "By", value: ({ reuse }) => reuse?.by ?? null },
        { header: "Reuse deleted", value: ({ reuse }) => (reuse?.deleted ? "Yes" : null) },
      ],
      lines,
      (line) => line.key,
    );
  }) satisfies RequestHandler);
}

/** Under /cutting-batches (registered before "/:id"). */
export function cutFromWastageRoute(router: Router): void {
  router.post("/from-wastage", requirePermission("production.manage"), requirePermission("cutting.finalize"), (async (
    req,
    res,
  ) => {
    const batch = await cutFromWastage(
      actorOf(req),
      fromWastageSchema.parse(req.body),
      clientMeta(req),
      idempotencyKey(req),
    );

    res.status(201).json({ success: true, data: { batch } });
  }) satisfies RequestHandler);
}
