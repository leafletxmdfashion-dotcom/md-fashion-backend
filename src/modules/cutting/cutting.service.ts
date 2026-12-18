import { randomUUID } from "node:crypto";

import { prisma, Prisma, transaction } from "../../db/prisma";
import { factoryToday } from "../../lib/business-date";
import type { Calendar } from "../../lib/calendar";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { articleService } from "../articles/article.service";
import { recordAudit } from "../audit/audit.service";
import { completionOf } from "../costing/costing";
import { lockEligibleWorker } from "../karigars/season-roster";
import { postSeasonLabour } from "../seasons/season-pay";
import { canCorrect } from "../../lib/can-correct";
import { seasonEnded, type RecordRef, type RemoveContext } from "../corrections/registry";
import { describeSource, reuseCode, reusesOfBatch, type WastageSourceDto } from "../wastage/source-ref";
import { issueNumber } from "../stitching/stitching.service";
import type { AuthContext, ClientMeta } from "../sessions/session.types";
import {
  CALCULATION_VERSION,
  calculateBatch,
  fabricCosts,
  cuttingEarning,
  formatKg,
  parseScaled,
  toDecimal,
  WASTAGE_TYPE,
  type BatchResult,
  type Issue,
  type MarkerResult,
  type PayMode,
  type QtyUnit,
  type RollResult,
  type Totals,
} from "./cutting.calc";
import {
  batchFabric,
  calcInputsOf,
  cutNumber,
  dec,
  draftInputsOf,
  fieldError,
  IN_CUTTING,
  listBatches,
  listLots,
  loadBatch,
  productionSummary,
  writeDraft,
  type BatchRecord,
} from "./cutting.repository";
import type { CreateLotInput, CuttingDraft, LotListQuery, UpdateLotInput } from "./cutting.schema";

type Tx = Prisma.TransactionClient;

interface LockedLot {
  id: string;
  lot_number: string;
  status: string;
  fabric_id: string;
  article_id: string;
  target_quantity: number | null;
  /** CUTTING | WASTAGE */
  source: string;
}

const kg = (micro: bigint) => toDecimal(micro, 6);

function audit(actor: AuthContext, meta: ClientMeta) {
  return { actorUserId: actor.user.id, sessionId: actor.sessionId, meta };
}

/** Calculation issues as a 400 whose details map each field path to its messages. */
function validationError(issues: Issue[]): AppError {
  const details: Record<string, string[]> = {};

  for (const issue of issues) (details[issue.path] ??= []).push(issue.message);

  return new AppError(400, ErrorCode.VALIDATION_ERROR, issues[0]!.message, details);
}

// Lock order everywhere: lot, then batch, then fabric. Writes to one lot are serialized.
async function lockLot(tx: Tx, lotId: string): Promise<LockedLot> {
  const [lot] = await tx.$queryRaw<LockedLot[]>`
    SELECT id, lot_number, status, fabric_id, article_id, target_quantity, source
    FROM production_lots WHERE id = ${lotId}::uuid FOR UPDATE`;

  if (!lot) throw errors.notFound("Production lot");

  return lot;
}

function assertLotOpen(lot: LockedLot): void {
  if (lot.status === "COMPLETED")
    throw errors.conflict(`${lot.lot_number} is completed. Reopen it to change its cutting.`);

  if (lot.status === "CANCELLED") throw errors.conflict(`${lot.lot_number} is cancelled.`);
}

/** A lot made from wastage has no cutting of its own. */
function assertCuttable(lot: Pick<LockedLot, "lot_number" | "source">, path?: string): void {
  if (lot.source !== "WASTAGE") return;

  const message = `${lot.lot_number} was made from wastage and cannot be cut. Use another lot number.`;

  throw path ? fieldError(path, message) : errors.conflict(message);
}

/** Locks a batch and its lot in one statement, then loads the batch in one more. */
async function lockBatch(tx: Tx, batchId: string): Promise<{ lot: LockedLot; batch: BatchRecord }> {
  const [lot] = await tx.$queryRaw<LockedLot[]>`
    SELECT l.id, l.lot_number, l.status, l.fabric_id, l.article_id, l.target_quantity, l.source
    FROM cutting_batches b JOIN production_lots l ON l.id = b.lot_id
    WHERE b.id = ${batchId}::uuid
    FOR UPDATE OF l, b`;

  if (!lot) throw errors.notFound("Cutting batch");

  return { lot, batch: (await loadBatch(tx, batchId))! };
}

/**
 * Store stock of the lot's fabric, locked so concurrent issues cannot both take the
 * last kilograms. The stock row is locked too: a waiting reader then re-reads its
 * latest balance instead of the one from before the other issue committed.
 */
async function lockFabric(tx: Tx, fabricId: string) {
  const [fabric] = await tx.$queryRaw<
    { name: string; unit: string; balance: string; rate: string | null; pending_bills: number }[]
  >`
    SELECT f.name, f.unit, s.balance::text AS balance,
           round(s.purchased_amount / nullif(s.purchased_qty, 0), 4)::text AS rate,
           (SELECT count(*) FROM fabric_inwards i
            WHERE i.fabric_id = f.id AND i.bill_status = 'PENDING' AND i.reversed_at IS NULL)::int AS pending_bills
    FROM fabrics f JOIN fabric_stock s ON s.fabric_id = f.id
    WHERE f.id = ${fabricId}::uuid FOR UPDATE OF f, s`;

  if (!fabric) throw fieldError("fabricId", "Choose a fabric.");

  return { ...fabric, balance: parseScaled(fabric.balance, 6)! };
}

async function assertMaster(tx: Tx, masterId: string | null, required: boolean): Promise<void> {
  if (!masterId) {
    if (required) throw fieldError("cuttingMasterId", "Choose the cutting master.");

    return;
  }

  await lockEligibleWorker(tx, "CUTTING", masterId, "cuttingMasterId", "Choose an active cutting master.");
}

/** "kg" or "m": cutting quantities are in the fabric's own unit. */
const unitShort = (unit: string) => (unit === "METER" ? "m" : "kg");

/** Batch columns from a draft, including the Pala weights it resolves to. */
function batchFields(draft: CuttingDraft) {
  const { marker } = calculateBatch({ ...draft.marker, sizes: draft.sizes }, []);

  return {
    cuttingMasterId: draft.cuttingMasterId,
    cuttingDate: new Date(draft.cuttingDate),
    notes: draft.notes,
    widthM: draft.marker.widthM,
    lengthM: draft.marker.lengthM,
    widthUnit: draft.marker.widthUnit,
    lengthUnit: draft.marker.lengthUnit,
    gsm: draft.marker.gsm,
    measuredPalaKg: draft.marker.measuredPalaKg,
    palaAltValue: draft.marker.palaAltValue,
    weightSource: draft.marker.weightSource,
    repetitionsPerLayer: draft.marker.repetitionsPerLayer,
    calculatedPalaKg: marker.calculatedPalaKg === null ? null : kg(marker.calculatedPalaKg),
    activePalaKg: marker.activePalaKg === null ? null : kg(marker.activePalaKg),
  };
}

async function saveDefaultsIf(tx: Tx, draft: CuttingDraft, articleId: string): Promise<void> {
  if (draft.saveAsDefault) await articleService.saveDefaults(tx, articleId, { ...draft.marker, sizes: draft.sizes });
}

const today = () => new Date(factoryToday());

/** Average rate per kg (4 decimals) of an amount spread over a quantity. */
function ratePerKg(paisa: bigint, micro: bigint): string {
  return micro === 0n ? "0" : toDecimal((paisa * 10n ** 8n * 2n + micro) / (micro * 2n), 4);
}

/**
 * Moves every not-yet-issued Thaan of a batch from the fabric store into cutting:
 * a CUTTING_ISSUE on the fabric ledger and an ISSUE on the cutting ledger, with the
 * fabric's average purchase rate snapshotted for costing. Returns how many were issued.
 */
async function issueRolls(
  tx: Tx,
  actor: AuthContext,
  lot: LockedLot,
  batch: BatchRecord,
): Promise<{ count: number; rate: string | null; provisional: boolean }> {
  const pending = batch.colours.flatMap((colour) =>
    colour.rolls.flatMap((roll) => (roll.status === "DRAFT" ? [{ roll, colour }] : [])),
  );

  if (pending.length === 0) return { count: 0, rate: null, provisional: false };

  const fabric = await lockFabric(tx, lot.fabric_id);

  const needed = pending.reduce((sum, { roll }) => sum + parseScaled(roll.issuedKg.toFixed(), 6)!, 0n);

  if (needed > fabric.balance) {
    throw fieldError(
      "colours",
      `Only ${formatKg(fabric.balance)} ${unitShort(fabric.unit)} of ${fabric.name} is in the store; issuing these Thaan needs ${formatKg(needed)} ${unitShort(fabric.unit)}.`,
    );
  }

  const reference = `${cutNumber(batch.number)} · ${lot.lot_number}`;
  const rateProvisional = fabric.rate === null || fabric.pending_bills > 0;

  // Bulk writes: three statements however many Thaan are issued.
  await tx.fabricMovement.createMany({
    data: pending.map(({ roll, colour }) => ({
      fabricId: lot.fabric_id,
      movementDate: batch.cuttingDate,
      type: "CUTTING_ISSUE",
      qtyOut: roll.issuedKg.toFixed(),
      reason: `Issued to cutting ${reference} · ${colour.name} · Thaan ${roll.thaan}`,
      cuttingBatchId: batch.id,
      createdById: actor.user.id,
    })),
  });
  await tx.cuttingMovement.createMany({
    data: pending.map(({ roll, colour }) => ({
      batchId: batch.id,
      lotId: lot.id,
      fabricId: lot.fabric_id,
      rollId: roll.id,
      colour: colour.name,
      thaan: roll.thaan,
      movementDate: batch.cuttingDate,
      type: "ISSUE",
      fromState: "STORE",
      toState: "CUTTING",
      quantity: roll.issuedKg.toFixed(),
      unit: fabric.unit,
      createdById: actor.user.id,
    })),
  });
  await tx.cuttingRoll.updateMany({
    where: { id: { in: pending.map(({ roll }) => roll.id) } },
    // A purchase still waiting for its bill makes the average rate (billed purchases only) provisional.
    data: { status: "ISSUED", issuedAt: new Date(), fabricRate: fabric.rate, rateProvisional },
  });

  await tx.cuttingBatch.update({ where: { id: batch.id }, data: { status: "ISSUED" } });

  if (lot.status === "DRAFT") await tx.productionLot.update({ where: { id: lot.id }, data: { status: "ACTIVE" } });

  return { count: pending.length, rate: fabric.rate, provisional: rateProvisional };
}

function serializeTotals(totals: Totals) {
  return {
    issuedKg: kg(totals.issuedKg),
    returnedKg: kg(totals.returnedKg),
    consumedKg: kg(totals.consumedKg),
    wastageKg: kg(totals.wastageKg),
    estimatedPala: totals.estimatedPala,
    confirmedPala: totals.confirmedPala,
    plannedPieces: totals.plannedPieces,
    acceptedPieces: totals.acceptedPieces,
  };
}

function serializeRoll(roll: RollResult) {
  return {
    issuedKg: kg(roll.issuedKg),
    returnedKg: kg(roll.returnedKg),
    netKg: kg(roll.netKg),
    estimatedPala: roll.estimatedPala,
    estimatedLayers: roll.estimatedLayers,
    confirmedLayers: roll.confirmedLayers,
    confirmedPala: roll.confirmedPala,
    consumedKg: kg(roll.consumedKg),
    wastageKg: kg(roll.wastageKg),
    pieces: roll.pieces,
  };
}

function serializeMarker(marker: MarkerResult) {
  const optional = (value: bigint | null) => (value === null ? null : kg(value));

  return {
    calculatedPalaKg: optional(marker.calculatedPalaKg),
    measuredPalaKg: optional(marker.measuredPalaKg),
    activePalaKg: optional(marker.activePalaKg),
    differenceKg: optional(marker.differenceKg),
    piecesPerPala: marker.piecesPerPala,
    netPalaKg: optional(marker.netPalaKg),
    scrapPerPalaKg: optional(marker.scrapPerPalaKg),
  };
}

function serializeResult(result: BatchResult) {
  return {
    marker: serializeMarker(result.marker),
    colours: result.colours.map((colour) => ({
      name: colour.name,
      rolls: colour.rolls.map(serializeRoll),
      totals: serializeTotals(colour.totals),
      sizes: colour.sizes,
    })),
    totals: serializeTotals(result.totals),
    issues: result.issues,
    warnings: result.warnings,
  };
}

/** Refuses to take a cutting's offcuts away while something made from them still stands. */
async function assertWastageUnused(tx: Tx, batch: { id: string; number: number }) {
  const [reuse] = await reusesOfBatch(tx, batch.id);

  if (reuse) {
    throw errors.conflict(
      `Wastage of ${cutNumber(batch.number)} was made into ${reuseCode(reuse)} (${reuse.lot_number}). Delete or reverse that first.`,
    );
  }
}

function toBatchDto(batch: BatchRecord, showCost: boolean) {
  const posted = batch.finalizedAt !== null;

  return {
    id: batch.id,
    number: batch.number,
    status: batch.status,
    // Edited by replacement: the same number, a new id. Old revisions point at what replaced them.
    revision: batch.revision,
    replacesId: batch.replacesId,
    replacedById: batch.replacedBy?.id ?? null,
    /** STOCK: cut from store fabric. WASTAGE: counted pieces cut from an offcut; no fabric, no fabric cost. */
    origin: batch.origin as "STOCK" | "WASTAGE",
    /** The offcut or fabric a WASTAGE cutting was made from: filled in by batchDto. */
    wastageSource: null as WastageSourceDto | null,
    cuttingDate: batch.cuttingDate.toISOString().slice(0, 10),
    notes: batch.notes,
    lot: {
      id: batch.lot.id,
      lotNumber: batch.lot.lotNumber,
      status: batch.lot.status,
      targetQuantity: batch.lot.targetQuantity,
      article: { id: batch.lot.articleId, code: batch.lot.articleCode, name: batch.lot.articleName },
      fabric: batch.lot.fabric,
    },
    cuttingMaster: batch.cuttingMaster
      ? { id: batch.cuttingMaster.id, name: batch.cuttingMaster.name, payMode: batch.cuttingMaster.payMode }
      : null,
    marker: {
      widthM: dec(batch.widthM),
      lengthM: dec(batch.lengthM),
      widthUnit: batch.widthUnit,
      lengthUnit: batch.lengthUnit,
      gsm: dec(batch.gsm),
      measuredPalaKg: dec(batch.measuredPalaKg),
      palaAltValue: dec(batch.palaAltValue),
      weightSource: batch.weightSource,
      repetitionsPerLayer: batch.repetitionsPerLayer,
      calculatedPalaKg: dec(batch.calculatedPalaKg),
      activePalaKg: dec(batch.activePalaKg),
    },
    sizes: batch.sizes.map((size) => ({
      label: size.label,
      piecesPerPala: size.piecesPerPala,
      pieceWeightG: dec(size.pieceWeightG),
    })),
    colours: batch.colours.map((colour) => ({
      id: colour.id,
      name: colour.name,
      rolls: colour.rolls.map((roll) => ({
        id: roll.id,
        thaan: roll.thaan,
        issuedKg: roll.issuedKg.toFixed(),
        returnedKg: dec(roll.returnedKg),
        confirmedLayers: roll.confirmedLayers,
        note: roll.note,
        status: roll.status,
        estimatedPala: roll.estimatedPala,
        confirmedPala: roll.confirmedPala,
        consumedKg: dec(roll.consumedKg),
        wastageKg: dec(roll.wastageKg),
      })),
    })),
    posted: posted
      ? {
          calculationVersion: batch.calculationVersion,
          issuedKg: dec(batch.totalIssuedKg),
          returnedKg: dec(batch.totalReturnedKg),
          consumedKg: dec(batch.totalConsumedKg),
          wastageKg: dec(batch.totalWastageKg),
          pala: batch.totalPala,
          plannedPieces: batch.totalPlannedPieces,
          acceptedPieces: batch.totalAcceptedPieces,
          finalizedAt: batch.finalizedAt,
          finalizedBy: batch.finalizedBy?.name ?? null,
        }
      : null,
    costs:
      posted && showCost
        ? {
            fabricCost: dec(batch.fabricCost),
            earningAmount: dec(batch.earningAmount),
            // A fabric bill was pending: re-costed when it is added.
            provisional: batch.costProvisional,
          }
        : null,
    outputs: batch.outputs.map((output) => ({
      colourName: output.colourName,
      sizeLabel: output.sizeLabel,
      planned: output.plannedQuantity,
      accepted: output.acceptedQuantity,
      available: output.availableForStitching,
    })),
    reversal: batch.reversedAt
      ? { at: batch.reversedAt, by: batch.reversedBy?.name ?? null, reason: batch.reversalReason }
      : null,
    createdBy: batch.createdBy.name,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
  };
}

export type BatchDto = ReturnType<typeof toBatchDto>;

async function batchDto(id: string, showCost: boolean): Promise<BatchDto> {
  const batch = await loadBatch(prisma, id);

  if (!batch) throw errors.notFound("Cutting batch");

  return {
    ...toBatchDto(batch, showCost),
    wastageSource:
      batch.origin === "WASTAGE"
        ? await describeSource(prisma, { movementId: batch.wastageMovementId, fabricId: batch.wastageFabricId })
        : null,
  };
}

/** Creates a draft batch under a lot and writes its marker, sizes, colours and Thaan. */
async function createBatch(
  tx: Tx,
  actor: AuthContext,
  lot: { id: string; article_id: string },
  draft: CuttingDraft,
  meta: ClientMeta,
): Promise<string> {
  await assertMaster(tx, draft.cuttingMasterId, false);

  const { id } = await tx.cuttingBatch.create({
    data: { lotId: lot.id, createdById: actor.user.id, ...batchFields(draft) },
    select: { id: true },
  });

  await writeDraft(tx, null, id, draft);
  await saveDefaultsIf(tx, draft, lot.article_id);
  await recordAudit(tx, {
    type: "CUTTING_DRAFT_SAVED",
    ...audit(actor, meta),
    metadata: { batchId: id, lotId: lot.id },
  });

  return id;
}

/** Issues or finalizes a just-created cutting in the same transaction, when asked to. */
async function postNew(
  tx: Tx,
  actor: AuthContext,
  batchId: string | null,
  action: "issue" | "finalize" | undefined,
  meta: ClientMeta,
): Promise<void> {
  if (!batchId || !action) return;

  const { lot, batch } = await lockBatch(tx, batchId);

  await (action === "issue" ? issueLocked : finalizeLocked)(tx, actor, lot, batch, meta);
}

async function lotDetail(id: string, showCost: boolean) {
  const lot = await prisma.productionLot.findUnique({
    where: { id },
    include: {
      fabric: { select: { id: true, code: true, name: true, unit: true, stock: { select: { balance: true } } } },
      createdBy: { select: { name: true } },
    },
  });

  if (!lot) throw errors.notFound("Production lot");

  const [batches, outputs, [held], history, costs] = await Promise.all([
    listBatches({ lotId: id, deleted: false, page: 1, pageSize: 100, dir: "desc", sort: "number" }),
    prisma.$queryRaw<{ colour: string; size: string; planned: number; accepted: number; available: number }[]>`
      SELECT o.colour_name AS colour, o.size_label AS size, sum(o.planned_quantity)::int AS planned,
             sum(o.accepted_quantity)::int AS accepted,
             sum(o.available_for_stitching)::int AS available
      FROM cutting_outputs o JOIN cutting_batches b ON b.id = o.batch_id AND b.status = 'FINALIZED'
      WHERE o.lot_id = ${id}::uuid
      GROUP BY o.colour_name, o.size_label
      ORDER BY min(b.number), o.colour_name, min(o.position)`,
    prisma.$queryRaw<
      { held: string }[]
    >`SELECT ${IN_CUTTING}::text AS held FROM cutting_movements m WHERE m.lot_id = ${id}::uuid`,
    prisma.cuttingMovement.findMany({
      where: { lotId: id },
      orderBy: { seq: "desc" },
      take: 500,
      include: { batch: { select: { number: true } }, createdBy: { select: { name: true } } },
    }),
    showCost
      ? prisma.lotCost.findMany({
          where: { lotId: id },
          orderBy: { seq: "asc" },
          include: { batch: { select: { number: true } } },
        })
      : null,
  ]);

  const accepted = outputs.reduce((sum, row) => sum + row.accepted, 0);
  const costTotal = costs?.reduce((sum, cost) => sum.plus(cost.amount), new Prisma.Decimal(0));

  return {
    id: lot.id,
    lotNumber: lot.lotNumber,
    status: lot.status,
    productionDate: lot.productionDate.toISOString().slice(0, 10),
    targetQuantity: lot.targetQuantity,
    notes: lot.notes,
    article: { id: lot.articleId, code: lot.articleCode, name: lot.articleName },
    /** Null for a lot made from wastage. */
    fabric: lot.fabric
      ? {
          id: lot.fabric.id,
          code: lot.fabric.code,
          name: lot.fabric.name,
          unit: lot.fabric.unit,
          balanceKg: lot.fabric.stock?.balance.toFixed() ?? "0",
        }
      : null,
    source: lot.source,
    createdBy: lot.createdBy.name,
    createdAt: lot.createdAt,
    batches: batches.batches,
    output: {
      rows: outputs,
      planned: outputs.reduce((sum, row) => sum + row.planned, 0),
      accepted,
      available: outputs.reduce((sum, row) => sum + row.available, 0),
    },
    inCuttingKg: held!.held,
    costs:
      costs && costTotal
        ? {
            entries: costs.map((cost) => ({
              id: cost.id,
              kind: cost.kind,
              batchNumber: cost.batch?.number ?? null,
              date: cost.entryDate.toISOString().slice(0, 10),
              quantity: cost.quantity.toFixed(),
              rate: cost.rate.toFixed(),
              amount: cost.amount.toFixed(2),
              reversal: cost.reversalOfId !== null,
            })),
            total: costTotal.toFixed(2),
            // Provisional: cutting costs over accepted cut pieces, before stitching and packing.
            perPiece: accepted > 0 ? costTotal.dividedBy(accepted).toFixed(2) : null,
          }
        : null,
    history: history.map((movement) => ({
      id: movement.id,
      date: movement.movementDate.toISOString().slice(0, 10),
      type: movement.type,
      fromState: movement.fromState,
      toState: movement.toState,
      quantityKg: movement.quantity.toFixed(),
      colour: movement.colour,
      thaan: movement.thaan,
      batchId: movement.batchId,
      batchNumber: movement.batch.number,
      wastageType: movement.wastageType,
      reversal: movement.reversalOfId !== null,
      reason: movement.reason,
      by: movement.createdBy.name,
      at: movement.createdAt,
    })),
  };
}

export type LotDetailDto = Awaited<ReturnType<typeof lotDetail>>;

export const lotService = {
  async list(query: LotListQuery, calendar: Calendar) {
    const [page, summary] = await Promise.all([listLots(query), productionSummary(calendar)]);

    return { ...page, summary };
  },

  get: lotDetail,

  /**
   * Cutting under an operator-typed lot number, in one transaction. An open lot with
   * that number (ignoring case and spaces) takes the new cutting, provided item and
   * fabric match; otherwise the lot is created with an inline or existing article.
   */
  async create(actor: AuthContext, input: CreateLotInput, meta: ClientMeta, showCost: boolean) {
    const { lotId, batchId } = await transaction(async (tx) => {
      // Two operators typing the same new lot number at once get one lot, not a unique-key error.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('production_lots.number'))`;

      const [existing] = await tx.$queryRaw<LockedLot[]>`
        SELECT id, lot_number, status, fabric_id, article_id, target_quantity, source
        FROM production_lots WHERE lot_key = lower(btrim(${input.lotNumber})) FOR UPDATE`;

      if (existing) {
        assertCuttable(existing, "lotNumber");

        if (existing.status !== "DRAFT" && existing.status !== "ACTIVE") {
          throw fieldError(
            "lotNumber",
            `${existing.lot_number} is ${existing.status.toLowerCase()}. Use another lot number.`,
          );
        }

        if (existing.fabric_id !== input.fabricId) {
          throw fieldError("fabricId", `${existing.lot_number} is cut from another fabric.`);
        }

        const [same] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM articles
          WHERE id = ${existing.article_id}::uuid
            AND (id::text = ${"id" in input.article ? input.article.id : ""}
                 OR name_key = lower(regexp_replace(${"name" in input.article ? input.article.name : ""}, '[^[:alnum:]]+', '', 'g')))`;

        if (!same) throw fieldError("article", `${existing.lot_number} is for another item.`);

        if (input.targetQuantity !== null && input.targetQuantity !== existing.target_quantity) {
          await tx.productionLot.update({ where: { id: existing.id }, data: { targetQuantity: input.targetQuantity } });
        }

        const batchId = input.cutting ? await createBatch(tx, actor, existing, input.cutting, meta) : null;

        await postNew(tx, actor, batchId, input.action, meta);

        return { lotId: existing.id, batchId };
      }

      const fabric = await tx.fabric.findUnique({ where: { id: input.fabricId }, select: { unit: true } });

      if (!fabric) throw fieldError("fabricId", "Choose a fabric.");

      const article = await articleService.resolve(tx, actor, input.article, input.fabricId, meta);

      const lot = await tx.productionLot.create({
        data: {
          lotNumber: input.lotNumber,
          articleId: article.id,
          articleCode: article.code,
          articleName: article.name,
          fabricId: input.fabricId,
          productionDate: new Date(input.productionDate),
          targetQuantity: input.targetQuantity,
          notes: input.notes,
          createdById: actor.user.id,
        },
        select: { id: true },
      });

      await recordAudit(tx, {
        type: "LOT_CREATED",
        ...audit(actor, meta),
        metadata: { lotId: lot.id, lotNumber: input.lotNumber, articleId: article.id },
      });

      const batchId = input.cutting
        ? await createBatch(tx, actor, { id: lot.id, article_id: article.id }, input.cutting, meta)
        : null;

      await postNew(tx, actor, batchId, input.action, meta);

      return { lotId: lot.id, batchId };
    });

    const [lot, batch] = await Promise.all([lotDetail(lotId, showCost), batchId ? batchDto(batchId, showCost) : null]);

    return { lot, batch };
  },

  async update(actor: AuthContext, id: string, input: UpdateLotInput, meta: ClientMeta, showCost: boolean) {
    await transaction(async (tx) => {
      const lot = await lockLot(tx, id);
      const batches = await tx.cuttingBatch.groupBy({ by: ["status"], where: { lotId: id }, _count: true });

      // Its pieces, kilograms and cost belong to a wastage entry: undo that entry instead.
      if (lot.source === "WASTAGE" && (input.status === "CANCELLED" || input.fabricId !== undefined)) {
        throw errors.conflict(`${lot.lot_number} was made from wastage. Reverse its entry on the Wastage tab.`);
      }

      const count = (...statuses: string[]) =>
        batches.filter((row) => statuses.includes(row.status)).reduce((sum, row) => sum + row._count, 0);

      const data: Prisma.ProductionLotUncheckedUpdateInput = {};

      if (input.status === "CANCELLED") {
        assertLotOpen(lot);

        if (count("ISSUED", "FINALIZED") > 0) {
          throw errors.conflict(`${lot.lot_number} has fabric issued or cut. Reverse its cutting before cancelling.`);
        }

        // Drafts hold no stock or cost; left behind they could never be finalized.
        const drafts = await tx.cuttingBatch.findMany({ where: { lotId: id, status: "DRAFT" }, select: { id: true } });

        for (const draft of drafts) {
          await tx.cuttingBatch.delete({ where: { id: draft.id } });
          await recordAudit(tx, {
            type: "CUTTING_DRAFT_DELETED",
            ...audit(actor, meta),
            metadata: { batchId: draft.id, lotId: id },
          });
        }
      } else if (input.status === "COMPLETED") {
        // Same rules as the Costing page: nothing that can still add cost may be open.
        const check = await completionOf(tx, id);

        if (!check.canComplete) throw errors.conflict(check.blockers.join(" "));
      } else if (input.status === "ACTIVE") {
        if (lot.status !== "COMPLETED") throw errors.conflict("Only a completed lot can be reopened.");
      } else {
        assertLotOpen(lot);
      }

      if (input.status) data.status = input.status;

      if (input.fabricId !== undefined && input.fabricId !== lot.fabric_id) {
        if (count("ISSUED", "FINALIZED", "REVERSED") > 0) {
          throw fieldError("fabricId", "Fabric has already been issued for this lot, so its fabric cannot change.");
        }

        const fabric = await tx.fabric.findUnique({ where: { id: input.fabricId }, select: { unit: true } });

        if (!fabric) throw fieldError("fabricId", "Choose a fabric.");

        data.fabricId = input.fabricId;
      }

      if (input.productionDate !== undefined) data.productionDate = new Date(input.productionDate);

      if (input.targetQuantity !== undefined) data.targetQuantity = input.targetQuantity;

      if (input.notes !== undefined) data.notes = input.notes;

      await tx.productionLot.update({ where: { id }, data });
      await recordAudit(tx, {
        type: "LOT_UPDATED",
        ...audit(actor, meta),
        metadata: { lotId: id, fields: Object.keys(data) },
      });
    });

    return lotDetail(id, showCost);
  },
};

/** The batch's own cutting master, already loaded with it: posting needs an active one. */
function assertLoadedMaster(batch: BatchRecord): void {
  if (!batch.cuttingMaster) throw fieldError("cuttingMasterId", "Choose the cutting master.");

  if (!batch.cuttingMaster.active) throw fieldError("cuttingMasterId", "Choose an active cutting master.");
}

/** Writes a submitted draft onto a locked, still open batch; returns the batch as now stored. */
async function applyDraft(
  tx: Tx,
  actor: AuthContext,
  { lot, batch }: { lot: LockedLot; batch: BatchRecord },
  draft: CuttingDraft,
  meta: ClientMeta,
): Promise<BatchRecord> {
  if (batch.status !== "DRAFT" && batch.status !== "ISSUED") {
    throw errors.conflict(`${cutNumber(batch.number)} is ${batch.status.toLowerCase()}; it can no longer be edited.`);
  }

  assertLotOpen(lot);
  await assertMaster(tx, draft.cuttingMasterId, batch.status === "ISSUED");
  await tx.cuttingBatch.update({ where: { id: batch.id }, data: batchFields(draft) });
  await writeDraft(tx, batch, batch.id, draft);
  await saveDefaultsIf(tx, draft, lot.article_id);
  await recordAudit(tx, {
    type: "CUTTING_DRAFT_SAVED",
    ...audit(actor, meta),
    metadata: { batchId: batch.id, lotId: lot.id },
  });

  return (await loadBatch(tx, batch.id))!;
}

/** The locked batch, with the form's unsaved edits applied first when they were sent along. */
function withDraft(
  tx: Tx,
  actor: AuthContext,
  locked: { lot: LockedLot; batch: BatchRecord },
  draft: CuttingDraft | undefined,
  meta: ClientMeta,
): Promise<BatchRecord> {
  return draft ? applyDraft(tx, actor, locked, draft, meta) : Promise.resolve(locked.batch);
}

/** Issues every Thaan still in the store, inside the caller's transaction. */
async function issueLocked(
  tx: Tx,
  actor: AuthContext,
  lot: LockedLot,
  batch: BatchRecord,
  meta: ClientMeta,
): Promise<void> {
  const id = batch.id;

  if (batch.status !== "DRAFT" && batch.status !== "ISSUED") {
    throw errors.conflict(`${cutNumber(batch.number)} is already ${batch.status.toLowerCase()}.`);
  }

  assertLotOpen(lot);
  assertLoadedMaster(batch);

  const { count } = await issueRolls(tx, actor, lot, batch);

  if (count === 0) throw errors.conflict(`Every Thaan in ${cutNumber(batch.number)} has already been issued.`);

  await recordAudit(tx, {
    type: "CUTTING_FABRIC_ISSUED",
    ...audit(actor, meta),
    metadata: { batchId: id, lotId: lot.id, rolls: count },
  });
}

/**
 * Posts a locked batch inside the caller's transaction: see cuttingService.finalize.
 */
async function finalizeLocked(
  tx: Tx,
  actor: AuthContext,
  lot: LockedLot,
  batch: BatchRecord,
  meta: ClientMeta,
): Promise<void> {
  const id = batch.id;

  if (batch.status !== "DRAFT" && batch.status !== "ISSUED") {
    throw errors.conflict(`${cutNumber(batch.number)} is already ${batch.status.toLowerCase()}.`);
  }

  assertLotOpen(lot);

  assertLoadedMaster(batch);

  const inputs = calcInputsOf(batch);
  const result = calculateBatch(inputs.marker, inputs.colours);

  if (result.issues.length > 0) throw validationError(result.issues);

  const issued = await issueRolls(tx, actor, lot, batch);
  const master = batch.cuttingMaster!;
  const reference = `${cutNumber(batch.number)} · ${lot.lot_number}`;
  const movements: Prisma.CuttingMovementCreateManyInput[] = [];
  const returns: Prisma.FabricMovementCreateManyInput[] = [];
  const rollRows: Prisma.Sql[] = [];
  const rollCosts: { consumedKg: bigint; wastageKg: bigint; rate: string }[] = [];

  for (const [colourIndex, colour] of batch.colours.entries()) {
    for (const [rollIndex, roll] of colour.rolls.entries()) {
      const calc = result.colours[colourIndex]!.rolls[rollIndex]!;
      // Thaan issued just now carry the rate snapshotted by issueRolls.
      const rate = roll.fabricRate?.toFixed() ?? issued.rate ?? "0";

      const base = {
        batchId: id,
        lotId: lot.id,
        fabricId: lot.fabric_id,
        rollId: roll.id,
        colour: colour.name,
        thaan: roll.thaan,
        movementDate: batch.cuttingDate,
        unit: batchFabric(batch).unit,
        createdById: actor.user.id,
      };

      if (calc.returnedKg > 0n) {
        movements.push({
          ...base,
          type: "RETURN",
          fromState: "CUTTING",
          toState: "STORE",
          quantity: kg(calc.returnedKg),
        });
        returns.push({
          fabricId: lot.fabric_id,
          movementDate: batch.cuttingDate,
          type: "CUTTING_RETURN",
          qtyIn: kg(calc.returnedKg),
          reason: `Returned from cutting ${reference} · ${colour.name} · Thaan ${roll.thaan}`,
          cuttingBatchId: id,
          createdById: actor.user.id,
        });
      }

      if (calc.consumedKg > 0n) {
        movements.push({
          ...base,
          type: "CONSUME",
          fromState: "CUTTING",
          toState: "CONSUMED",
          quantity: kg(calc.consumedKg),
        });
      }

      if (calc.wastageKg > 0n) {
        movements.push({
          ...base,
          type: "WASTAGE",
          fromState: "CUTTING",
          toState: "WASTAGE",
          quantity: kg(calc.wastageKg),
          wastageType: WASTAGE_TYPE,
        });
      }

      rollRows.push(
        Prisma.sql`(${roll.id}::uuid, ${calc.estimatedPala}::int, ${calc.confirmedPala}::int,
          ${calc.confirmedLayers}::int, ${kg(calc.returnedKg)}::numeric, ${kg(calc.consumedKg)}::numeric,
          ${kg(calc.wastageKg)}::numeric)`,
      );
      rollCosts.push({ consumedKg: calc.consumedKg, wastageKg: calc.wastageKg, rate });
    }
  }

  const { consumed: consumedCost, wastage: wastageCost } = fabricCosts(rollCosts);

  // A fixed handful of statements however many Thaan the batch has.
  if (movements.length > 0) await tx.cuttingMovement.createMany({ data: movements });

  if (returns.length > 0) await tx.fabricMovement.createMany({ data: returns });

  await tx.$executeRaw`
    UPDATE cutting_rolls r
    SET status = 'FINALIZED', estimated_pala = v.estimated, confirmed_pala = v.pala, confirmed_layers = v.layers,
        returned_kg = v.returned, consumed_kg = v.consumed, wastage_kg = v.wastage
    FROM (VALUES ${Prisma.join(rollRows)}) AS v (id, estimated, pala, layers, returned, consumed, wastage)
    WHERE r.id = v.id`;

  await tx.cuttingOutput.createMany({
    data: batch.colours.flatMap((colour, colourIndex) =>
      result.colours[colourIndex]!.sizes.map((size, position) => ({
        batchId: id,
        lotId: lot.id,
        colourId: colour.id,
        colourName: colour.name,
        sizeLabel: size.label,
        position,
        plannedQuantity: size.planned,
        acceptedQuantity: size.accepted,
        availableForStitching: size.accepted,
      })),
    ),
  });

  // SAFETY: the column's CHECK constraint allows only the PayMode values.
  const payMode = master.payMode as PayMode;
  const payRate = master.payRate.toFixed(2);
  const pay = cuttingEarning(payMode, payRate, result.totals);
  // Salaried masters and zero rates earn nothing per job, so no ledger row.
  const earning = pay && pay.amount > 0n ? pay : null;
  const entryDate = batch.cuttingDate;

  const costs = [
    {
      kind: "FABRIC_CONSUMED",
      quantity: result.totals.consumedKg,
      paisa: consumedCost,
      rate: ratePerKg(consumedCost, result.totals.consumedKg),
    },
    {
      kind: "FABRIC_WASTAGE",
      quantity: result.totals.wastageKg,
      paisa: wastageCost,
      rate: ratePerKg(wastageCost, result.totals.wastageKg),
    },
    ...(earning ? [{ kind: "CUTTING_LABOUR", quantity: earning.quantity, paisa: earning.amount, rate: payRate }] : []),
  ];

  await tx.lotCost.createMany({
    data: costs.flatMap((cost) =>
      cost.quantity > 0n
        ? [
            {
              lotId: lot.id,
              batchId: id,
              sourceId: id,
              kind: cost.kind,
              entryDate,
              quantity: kg(cost.quantity),
              rate: cost.rate,
              amount: toDecimal(cost.paisa, 2),
              createdById: actor.user.id,
            },
          ]
        : [],
    ),
  });

  if (earning) {
    await tx.karigarLedgerEntry.create({
      data: {
        karigarId: master.id,
        entryDate,
        type: "EARNING",
        payMode,
        quantity: kg(earning.quantity),
        rate: payRate,
        amount: toDecimal(earning.amount, 2),
        sourceType: "CUTTING",
        sourceId: id,
        description: `Cutting ${reference} · ${result.totals.acceptedPieces} pieces, ${result.totals.confirmedPala} Pala`,
        createdById: actor.user.id,
      },
    });
  }

  await tx.cuttingBatch.update({
    where: { id },
    data: {
      status: "FINALIZED",
      costProvisional:
        issued.provisional || batch.colours.some((colour) => colour.rolls.some((roll) => roll.rateProvisional)),
      calculationVersion: CALCULATION_VERSION,
      calculatedPalaKg: result.marker.calculatedPalaKg === null ? null : kg(result.marker.calculatedPalaKg),
      activePalaKg: kg(result.marker.activePalaKg!),
      totalIssuedKg: kg(result.totals.issuedKg),
      totalReturnedKg: kg(result.totals.returnedKg),
      totalConsumedKg: kg(result.totals.consumedKg),
      totalWastageKg: kg(result.totals.wastageKg),
      totalPala: result.totals.confirmedPala,
      totalPlannedPieces: result.totals.plannedPieces,
      totalAcceptedPieces: result.totals.acceptedPieces,
      fabricCost: toDecimal(consumedCost + wastageCost, 2),
      earningAmount: earning ? toDecimal(earning.amount, 2) : null,
      seasonPay: payMode === "SEASONAL",
      finalizedById: actor.user.id,
      finalizedAt: new Date(),
    },
  });

  if (lot.status === "DRAFT") await tx.productionLot.update({ where: { id: lot.id }, data: { status: "ACTIVE" } });

  // Season pay: the lot's cutting labour is the season rate × pieces cut, once a rate is set.
  if (payMode === "SEASONAL") await postSeasonLabour(tx, actor, [id]);

  await recordAudit(tx, {
    type: "CUTTING_FINALIZED",
    ...audit(actor, meta),
    metadata: {
      batchId: id,
      lotId: lot.id,
      issuedKg: kg(result.totals.issuedKg),
      consumedKg: kg(result.totals.consumedKg),
      wastageKg: kg(result.totals.wastageKg),
      pieces: result.totals.acceptedPieces,
    },
  });
}

export const cuttingService = {
  list: listBatches,

  get: batchDto,

  async create(actor: AuthContext, lotId: string, draft: CuttingDraft, meta: ClientMeta, showCost: boolean) {
    const id = await transaction(async (tx) => {
      const lot = await lockLot(tx, lotId);

      assertLotOpen(lot);
      assertCuttable(lot);

      return createBatch(tx, actor, lot, draft, meta);
    });

    return batchDto(id, showCost);
  },

  /** Saves the editable state of an open batch (draft or issued). */
  async save(actor: AuthContext, id: string, draft: CuttingDraft, meta: ClientMeta, showCost: boolean) {
    // The batch as saved, read inside the transaction: no extra query after it.
    const saved = await transaction(async (tx) => {
      // Before any row: season start/end waits for this, and this for them.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('seasons'))`;

      const locked = await lockBatch(tx, id);

      // An open cutting is saved as it is; a finalized one is corrected (see editFinalized).
      if (locked.batch.status !== "FINALIZED") return applyDraft(tx, actor, locked, draft, meta);

      return (await loadBatch(tx, await editFinalized(tx, actor, locked, draft, meta)))!;
    });

    return toBatchDto(saved, showCost);
  },

  /** Deletes a draft: it stays on record as deleted, and nothing was posted for it. */
  async remove(actor: AuthContext, id: string, reason: string | null, meta: ClientMeta): Promise<void> {
    await transaction(async (tx) => {
      const { batch } = await lockBatch(tx, id);

      if (batch.status !== "DRAFT") {
        throw errors.conflict(`${cutNumber(batch.number)} is no longer a draft. Reload and try again.`);
      }

      await removeBatch(tx, actor, id, reason ?? "Draft deleted", { chainId: null, meta });
    });
  },

  /** Recalculates a submitted draft and checks the store can cover what it would issue. */
  async preview(input: { fabricId: string; batchId?: string | undefined; cutting: CuttingDraft }) {
    const [fabric, issued] = await Promise.all([
      prisma.fabric.findUnique({
        where: { id: input.fabricId },
        select: { unit: true, stock: { select: { balance: true } } },
      }),
      input.batchId
        ? prisma.cuttingRoll.findMany({
            where: { batchId: input.batchId, status: { not: "DRAFT" } },
            select: { id: true },
          })
        : [],
    ]);

    if (!fabric) throw fieldError("fabricId", "Choose a fabric.");

    // SAFETY: fabrics.unit has a CHECK constraint allowing only KG and METER.
    const inputs = draftInputsOf(input.cutting, fabric.unit as QtyUnit);
    const result = calculateBatch(inputs.marker, inputs.colours);
    const alreadyIssued = new Set(issued.map((roll) => roll.id));

    const toIssue = input.cutting.colours
      .flatMap((colour) => colour.rolls)
      .reduce((sum, roll) => (roll.id && alreadyIssued.has(roll.id) ? sum : sum + parseScaled(roll.issuedKg, 6)!), 0n);

    const available = parseScaled(fabric.stock?.balance.toFixed() ?? "0", 6)!;

    return {
      result: serializeResult(result),
      stock: { unit: fabric.unit, availableKg: kg(available), toIssueKg: kg(toIssue), enough: toIssue <= available },
    };
  },

  async issue(actor: AuthContext, id: string, meta: ClientMeta, showCost: boolean, draft?: CuttingDraft) {
    await transaction(async (tx) => {
      const locked = await lockBatch(tx, id);

      await issueLocked(tx, actor, locked.lot, await withDraft(tx, actor, locked, draft, meta), meta);
    });

    return batchDto(id, showCost);
  },

  /**
   * Posts a batch in one transaction: issues any Thaan still in the store, then per
   * Thaan moves returns (as entered, or worked out) back to the store, consumed weight to CONSUMED and the
   * unreturned remainder to WASTAGE (AUTO_PALA_REMAINDER); writes size-wise output,
   * fabric and labour cost and the cutting master's earning, and locks the batch.
   * Everything is recalculated here from stored inputs. The batch row lock and the
   * once-only unique keys make a repeated request a conflict, never a second posting.
   */
  async finalize(actor: AuthContext, id: string, meta: ClientMeta, showCost: boolean, draft?: CuttingDraft) {
    await transaction(async (tx) => {
      const locked = await lockBatch(tx, id);

      await finalizeLocked(tx, actor, locked.lot, await withDraft(tx, actor, locked, draft, meta), meta);
    });

    return batchDto(id, showCost);
  },

  /**
   * Undoes a finalized batch without deleting anything: linked reversal rows move
   * consumed and wasted weight back into cutting, everything still in cutting
   * returns to the store, cost and earning get negative reversals, and the cut
   * pieces stop being available. Blocked once any of them went on to stitching.
   */
  async reverse(actor: AuthContext, id: string, reason: string, meta: ClientMeta, showCost: boolean) {
    await transaction(async (tx) => {
      const { batch } = await lockBatch(tx, id);

      if (batch.status === "DRAFT" || batch.status === "ISSUED") {
        throw errors.conflict("Only finalized cutting can be reversed.");
      }

      await removeBatch(tx, actor, id, reason, { chainId: null, meta });
    });

    return batchDto(id, showCost);
  },
};

/**
 * Re-prices the fabric cost of cutting done while a purchase of this fabric was waiting for its
 * bill, once no bill is pending any more: each such batch's fabric cost is reversed and posted
 * again at the fabric's average rate over billed purchases. Lot costs stay append-only.
 * Returns the batches re-costed. Called with the fabric locked (Add bill).
 */
export async function recostProvisionalCutting(tx: Tx, actor: AuthContext, fabricId: string): Promise<string[]> {
  const [state] = await tx.$queryRaw<{ pending: number; rate: string | null }[]>`
    SELECT (SELECT count(*) FROM fabric_inwards
            WHERE fabric_id = ${fabricId}::uuid AND bill_status = 'PENDING' AND reversed_at IS NULL)::int AS pending,
           round(s.purchased_amount / nullif(s.purchased_qty, 0), 4)::text AS rate
    FROM fabric_stock s WHERE s.fabric_id = ${fabricId}::uuid`;

  // Still a bill to come (or nothing billed at all): the cost stays provisional until then.
  if (!state || state.pending > 0 || state.rate === null) return [];

  const rate = state.rate;
  const batches = await tx.$queryRaw<{ id: string; lot_id: string }[]>`
    SELECT b.id, b.lot_id FROM cutting_batches b JOIN production_lots l ON l.id = b.lot_id
    WHERE l.fabric_id = ${fabricId}::uuid AND b.cost_provisional AND b.status = 'FINALIZED'
    ORDER BY b.number FOR UPDATE OF b`;

  for (const batch of batches) await repriceBatch(tx, actor, batch, rate);

  return batches.map((batch) => batch.id);
}

/**
 * Re-prices cutting after a billed purchase of this fabric was edited or deleted: each finished
 * batch cut on or after `fromDate`, in a lot not yet completed, is costed again at the average rate of
 * the billed purchases dated on or before its cutting day. Completed lots keep their cost.
 * Returns the batches whose rate changed. Called with the fabric locked.
 */
export async function recostCutting(tx: Tx, actor: AuthContext, fabricId: string, fromDate: string): Promise<string[]> {
  const batches = await tx.$queryRaw<{ id: string; lot_id: string; rate: string | null; current: string | null }[]>`
    SELECT b.id, b.lot_id,
           (SELECT round(sum(i.amount) / nullif(sum(i.quantity), 0), 4)::text FROM fabric_inwards i
            WHERE i.fabric_id = l.fabric_id AND i.reversed_at IS NULL AND i.bill_status = 'BILLED'
              AND i.inward_date <= b.cutting_date) AS rate,
           (SELECT max(r.fabric_rate)::text FROM cutting_rolls r WHERE r.batch_id = b.id AND r.status = 'FINALIZED')
             AS current
    FROM cutting_batches b JOIN production_lots l ON l.id = b.lot_id
    WHERE l.fabric_id = ${fabricId}::uuid AND b.status = 'FINALIZED' AND NOT b.cost_provisional
      AND l.status <> 'COMPLETED' AND b.cutting_date >= ${fromDate}::date
    ORDER BY b.number FOR UPDATE OF b`;
  const changed = batches.filter((batch) => batch.rate !== null && Number(batch.rate) !== Number(batch.current));

  for (const batch of changed) await repriceBatch(tx, actor, batch, batch.rate!);

  return changed.map((batch) => batch.id);
}

/** Reverses a finished batch's fabric cost lines and posts them again at `rate` (lot costs stay append-only). */
async function repriceBatch(tx: Tx, actor: AuthContext, batch: { id: string; lot_id: string }, rate: string) {
  const date = today();
  {
    const rolls = await tx.cuttingRoll.findMany({
      where: { batchId: batch.id, status: "FINALIZED" },
      select: { consumedKg: true, wastageKg: true },
    });
    const totals = rolls.reduce(
      (sum, roll) => ({
        consumed: sum.consumed + (parseScaled(roll.consumedKg?.toFixed() ?? "0", 6) ?? 0n),
        wastage: sum.wastage + (parseScaled(roll.wastageKg?.toFixed() ?? "0", 6) ?? 0n),
      }),
      { consumed: 0n, wastage: 0n },
    );
    const { consumed, wastage } = fabricCosts([{ consumedKg: totals.consumed, wastageKg: totals.wastage, rate }]);
    const live = await tx.lotCost.findMany({
      where: {
        batchId: batch.id,
        kind: { in: ["FABRIC_CONSUMED", "FABRIC_WASTAGE"] },
        reversalOfId: null,
        reversedBy: { is: null },
      },
    });

    if (live.length > 0) {
      await tx.lotCost.createMany({
        data: live.map((cost) => ({
          lotId: cost.lotId,
          batchId: batch.id,
          sourceId: cost.sourceId,
          kind: cost.kind,
          entryDate: date,
          quantity: cost.quantity.negated(),
          rate: cost.rate,
          amount: cost.amount.negated(),
          reversalOfId: cost.id,
          createdById: actor.user.id,
        })),
      });
    }

    // Fresh source ids: the (source, kind) of a live cost is unique, and the replaced rows keep theirs.
    const priced = [
      { kind: "FABRIC_CONSUMED", quantity: totals.consumed, paisa: consumed },
      { kind: "FABRIC_WASTAGE", quantity: totals.wastage, paisa: wastage },
    ].filter((cost) => cost.quantity > 0n);

    await tx.lotCost.createMany({
      data: priced.map((cost) => ({
        lotId: batch.lot_id,
        batchId: batch.id,
        sourceId: randomUUID(),
        kind: cost.kind,
        entryDate: date,
        quantity: kg(cost.quantity),
        rate: ratePerKg(cost.paisa, cost.quantity),
        amount: toDecimal(cost.paisa, 2),
        createdById: actor.user.id,
      })),
    });
    await tx.cuttingRoll.updateMany({
      where: { batchId: batch.id },
      data: { fabricRate: rate, rateProvisional: false },
    });
    await tx.cuttingBatch.update({
      where: { id: batch.id },
      data: { costProvisional: false, fabricCost: toDecimal(consumed + wastage, 2) },
    });
  }
}

/**
 * Takes back everything a cutting posted, inside the caller's transaction: consumed and wasted fabric
 * returns to cutting and, with everything still held there, to the store; live costs and the cutting
 * master's earning get linked reversals; its pieces stop being available. Rows are only ever added.
 * `date` is the business day the reversal rows carry (today for a delete, the cutting's own day for
 * an edit, so that day's totals show the corrected figures).
 */
async function unpost(
  tx: Tx,
  actor: AuthContext,
  { lot, batch }: { lot: LockedLot; batch: BatchRecord },
  reason: string,
  date: Date,
): Promise<void> {
  const id = batch.id;
  const reference = `${cutNumber(batch.number)} · ${lot.lot_number}`;

  const postings = await tx.cuttingMovement.findMany({
    where: { batchId: id, reversalOfId: null, type: { in: ["CONSUME", "WASTAGE"] } },
    orderBy: { seq: "asc" },
  });

  const returns = batch.colours.flatMap((colour) =>
    colour.rolls.flatMap((roll) => {
      if (roll.status === "DRAFT" || roll.status === "REVERSED") return [];

      // A finalized Thaan stored its return; one only issued is still whole in cutting.
      const held = roll.status === "FINALIZED" ? roll.issuedKg.minus(roll.returnedKg ?? 0) : roll.issuedKg;

      return held.gt(0) ? [{ colour, roll, held }] : [];
    }),
  );

  // Bulk: reversal rows first (they point at what they undo), then everything back to the store.
  await tx.cuttingMovement.createMany({
    data: [
      ...postings.map((posting) => ({
        batchId: id,
        lotId: lot.id,
        fabricId: posting.fabricId,
        rollId: posting.rollId,
        colour: posting.colour,
        thaan: posting.thaan,
        movementDate: date,
        type: posting.type,
        fromState: posting.toState,
        toState: posting.fromState,
        quantity: posting.quantity,
        unit: posting.unit,
        reversalOfId: posting.id,
        reason,
        createdById: actor.user.id,
      })),
      ...returns.map(({ colour, roll, held }) => ({
        batchId: id,
        lotId: lot.id,
        fabricId: lot.fabric_id,
        rollId: roll.id,
        colour: colour.name,
        thaan: roll.thaan,
        movementDate: date,
        type: "RETURN",
        fromState: "CUTTING",
        toState: "STORE",
        quantity: held,
        unit: batchFabric(batch).unit,
        reason,
        createdById: actor.user.id,
      })),
    ],
  });

  if (returns.length > 0) {
    await tx.fabricMovement.createMany({
      data: returns.map(({ colour, roll, held }) => ({
        fabricId: lot.fabric_id,
        movementDate: date,
        type: "CUTTING_RETURN",
        qtyIn: held,
        reason: `Cutting ${reference} reversed · ${colour.name} · Thaan ${roll.thaan}: ${reason}`.slice(0, 500),
        cuttingBatchId: id,
        createdById: actor.user.id,
      })),
    });
  }

  // A Thaan issued but never finalized went back whole.
  for (const colour of batch.colours) {
    for (const roll of colour.rolls) {
      if (roll.status !== "ISSUED") continue;

      await tx.cuttingRoll.update({
        where: { id: roll.id },
        data: { status: "REVERSED", returnedKg: roll.issuedKg, consumedKg: 0, wastageKg: 0, confirmedPala: 0 },
      });
    }
  }

  await tx.cuttingRoll.updateMany({ where: { batchId: id, status: "FINALIZED" }, data: { status: "REVERSED" } });

  // Live costs only: a cost already re-priced (after a fabric bill) has its reversal and its replacement.
  const costs = await tx.lotCost.findMany({ where: { batchId: id, reversalOfId: null, reversedBy: { is: null } } });

  await tx.lotCost.createMany({
    data: costs.map((cost) => ({
      lotId: cost.lotId,
      batchId: id,
      sourceId: id,
      kind: cost.kind,
      entryDate: date,
      quantity: cost.quantity.negated(),
      rate: cost.rate,
      amount: cost.amount.negated(),
      reversalOfId: cost.id,
      createdById: actor.user.id,
    })),
  });

  const earning = await tx.karigarLedgerEntry.findFirst({
    where: { sourceType: "CUTTING", sourceId: id, type: "EARNING" },
  });

  if (earning) {
    await tx.karigarLedgerEntry.create({
      data: {
        karigarId: earning.karigarId,
        entryDate: date,
        type: "EARNING_REVERSAL",
        payMode: earning.payMode,
        quantity: earning.quantity.negated(),
        rate: earning.rate,
        amount: earning.amount.negated(),
        sourceType: "CUTTING",
        sourceId: id,
        description: `Reversed: ${earning.description}`,
        createdById: actor.user.id,
      },
    });
  }

  await tx.cuttingOutput.updateMany({ where: { batchId: id }, data: { availableForStitching: 0 } });
}

/**
 * Deletes a cutting inside the caller's transaction and keeps it on record. A draft only becomes a
 * tombstone; an issued one also sends its fabric back to the store; a finalized one has its fabric,
 * cost and cutting pay reversed and its pieces withdrawn (refused once any went on to stitching).
 */
export async function removeBatch(
  tx: Tx,
  actor: AuthContext,
  id: string,
  reason: string,
  ctx: RemoveContext,
): Promise<void> {
  const { meta } = ctx;

  // The legacy Reverse routes land here too: a closed record is only ever corrected on request.
  if (!ctx.seasonCorrection) {
    const ended = await seasonEnded(tx, "cutting_batches", id);

    if (ended) throw errors.conflict(ended);
  }
  const { lot, batch } = await lockBatch(tx, id);

  if (batch.status === "REVERSED") throw errors.conflict(`${cutNumber(batch.number)} has already been reversed.`);

  if (batch.status === "DELETED") throw errors.conflict(`${cutNumber(batch.number)} has already been deleted.`);

  if (lot.status === "COMPLETED") throw errors.conflict(`${lot.lot_number} is completed. Reopen it first.`);

  await assertWastageUnused(tx, batch);

  if (batch.outputs.some((output) => output.availableForStitching < output.acceptedQuantity)) {
    throw errors.conflict(
      `Cut pieces of ${cutNumber(batch.number)} have already gone to stitching. Return them from stitching first.`,
    );
  }

  if (batch.status !== "DRAFT") await unpost(tx, actor, { lot, batch }, reason, today());

  await tx.cuttingBatch.update({
    where: { id },
    data: {
      status: batch.status === "FINALIZED" ? "REVERSED" : "DELETED",
      reversedById: actor.user.id,
      reversedAt: new Date(),
      reversalReason: reason,
    },
  });
  await recordAudit(tx, {
    type: batch.status === "DRAFT" ? "CUTTING_DRAFT_DELETED" : "CUTTING_REVERSED",
    ...audit(actor, meta),
    metadata: { batchId: id, lotId: lot.id, reason, chainId: ctx.chainId },
  });
}

/** A form row as a new row: the corrected cutting gets its own colours and Thaan. */
function asNew<T extends { id?: unknown }>(row: T): Omit<T, "id"> {
  const copy = { ...row };

  delete copy.id;

  return copy;
}

/** Stitching issues that drew pieces from these cut outputs (by the recorded source, else by size). */
async function issuesUsing(tx: Tx, lot: LockedLot, outputIds: string[]): Promise<RecordRef[]> {
  const rows = await tx.$queryRaw<{ id: string; number: number; team_name: string; created_at: Date }[]>`
    SELECT i.id, i.number, i.team_name, i.created_at
    FROM stitching_issues i
    WHERE i.lot_id = ${lot.id}::uuid AND i.status = 'POSTED' AND (
      EXISTS (SELECT 1 FROM stitching_issue_allocations a JOIN stitching_issue_lines sl ON sl.id = a.issue_line_id
              WHERE sl.issue_id = i.id AND a.cutting_output_id = ANY(${outputIds}::uuid[]))
      OR (NOT EXISTS (SELECT 1 FROM stitching_issue_allocations a JOIN stitching_issue_lines sl ON sl.id = a.issue_line_id
                      WHERE sl.issue_id = i.id)
          AND EXISTS (SELECT 1 FROM stitching_issue_lines sl
                      JOIN cutting_outputs o ON o.id = ANY(${outputIds}::uuid[]) AND o.size_label = sl.size_label
                        AND (sl.colour = '' OR o.colour_name = sl.colour)
                      WHERE sl.issue_id = i.id)))
    ORDER BY i.number`;

  return rows.map((row) => ({
    kind: "stitching-issue",
    id: row.id,
    number: issueNumber(row.number),
    label: `Issue ${issueNumber(row.number)} · ${lot.lot_number} · ${row.team_name}`,
    href: `/stitching?issue=${row.id}`,
    postedAt: row.created_at,
  }));
}

/**
 * Corrects a finalized cutting. Notes alone change in place. Anything else replaces it: the old
 * posting is cancelled on the cutting's own day and the corrected cutting is posted as the next
 * revision under the same number, at the fabric's current rate. Pieces stitching already holds stay
 * with it, moved onto the corrected outputs; a change that leaves any colour and size short of what
 * stitching holds is refused, naming the size and the issues. Returns the current batch id.
 */
async function editFinalized(
  tx: Tx,
  actor: AuthContext,
  { lot, batch }: { lot: LockedLot; batch: BatchRecord },
  draft: CuttingDraft,
  meta: ClientMeta,
): Promise<string> {
  const id = batch.id;
  const number = cutNumber(batch.number);

  if (!canCorrect(actor, "cutting.reverse", { createdById: batch.createdById })) throw errors.forbidden();

  if (lot.status === "COMPLETED") throw errors.conflict(`${lot.lot_number} is completed. Reopen it first.`);

  if (batch.origin === "WASTAGE") {
    throw errors.conflict(`${number} was cut from wastage. To change it, delete it and cut it again.`);
  }

  const ended = await seasonEnded(tx, "cutting_batches", id);

  if (ended) throw errors.conflict(ended);

  // SAFETY: fabrics.unit has a CHECK constraint allowing only KG and METER.
  const inputs = draftInputsOf(draft, batchFabric(batch).unit as QtyUnit);
  const result = calculateBatch(inputs.marker, inputs.colours);

  if (result.issues.length > 0) throw validationError(result.issues);

  const stored = calcInputsOf(batch);
  const before = calculateBatch(stored.marker, stored.colours);
  const storedRolls = batch.colours.map((colour) => colour.rolls);
  const sameRows = draft.colours.every((colour, colourIndex) =>
    colour.rolls.every((roll, rollIndex) => {
      const was = storedRolls[colourIndex]?.[rollIndex];

      return was && roll.thaan === was.thaan && roll.note === was.note;
    }),
  );
  const sameWork =
    sameRows &&
    draft.cuttingMasterId === batch.cuttingMasterId &&
    draft.cuttingDate === batch.cuttingDate.toISOString().slice(0, 10) &&
    JSON.stringify(serializeResult(result)) === JSON.stringify(serializeResult(before));

  // A new version gets new offcuts: anything made from the old ones would lose its source.
  if (!sameWork) await assertWastageUnused(tx, batch);

  if (sameWork) {
    if (draft.notes !== batch.notes) {
      await tx.cuttingBatch.update({ where: { id }, data: { notes: draft.notes } });
      await recordAudit(tx, {
        type: "CUTTING_EDITED",
        ...audit(actor, meta),
        metadata: { batchId: id, lotId: lot.id, before: { notes: batch.notes }, after: { notes: draft.notes } },
      });
    }

    return id;
  }

  // What stitching already took, per cut output: the corrected cutting must still cover each.
  const taken = batch.outputs
    .filter((output) => output.acceptedQuantity > output.availableForStitching)
    .map((output) => ({ ...output, taken: output.acceptedQuantity - output.availableForStitching }));
  const next = new Map(
    result.colours.flatMap((colour) =>
      colour.sizes.map((size) => [`${colour.name}|${size.label}`, size.accepted] as const),
    ),
  );
  const left = (output: { colourName: string; sizeLabel: string }) =>
    next.get(`${output.colourName}|${output.sizeLabel}`) ?? 0;
  const short = taken.filter((output) => left(output) < output.taken);

  if (short.length > 0) {
    const what = short
      .map((output) => `${output.colourName} ${output.sizeLabel} (${output.taken} in stitching, ${left(output)} after this change)`)
      .join(", ");

    throw errors.blocked(
      `Stitching already holds more than this change leaves: ${what}. Change or delete those issues first.`,
      await issuesUsing(
        tx,
        lot,
        short.map((output) => output.id),
      ),
    );
  }

  const revision = batch.revision + 1;
  const reason = `Edited (${number} revision ${revision})`;

  await unpost(tx, actor, { lot, batch }, reason, batch.cuttingDate);
  await tx.cuttingBatch.update({
    where: { id },
    data: { status: "REVERSED", reversedById: actor.user.id, reversedAt: new Date(), reversalReason: reason },
  });

  await assertMaster(tx, draft.cuttingMasterId, true);

  const fresh = await tx.cuttingBatch.create({
    // The person who entered the cutting stays its author: "Fix own entries" keeps working for them.
    data: {
      lotId: lot.id,
      number: batch.number,
      revision,
      replacesId: id,
      createdById: batch.createdById,
      ...batchFields(draft),
    },
    select: { id: true },
  });

  await writeDraft(tx, null, fresh.id, {
    ...draft,
    colours: draft.colours.map((colour) => ({ ...asNew(colour), rolls: colour.rolls.map(asNew) })),
  });
  await saveDefaultsIf(tx, draft, lot.article_id);
  await finalizeLocked(tx, actor, lot, (await loadBatch(tx, fresh.id))!, meta);

  // Stitching keeps its pieces: they now come from the corrected outputs.
  for (const output of taken) {
    const [moved] = await tx.$queryRaw<{ id: string }[]>`
      UPDATE cutting_outputs SET available_for_stitching = accepted_quantity - ${output.taken}::int
      WHERE batch_id = ${fresh.id}::uuid AND colour_name = ${output.colourName} AND size_label = ${output.sizeLabel}
      RETURNING id`;

    await tx.$executeRaw`
      UPDATE stitching_issue_allocations SET cutting_output_id = ${moved!.id}::uuid
      WHERE cutting_output_id = ${output.id}::uuid`;
  }

  await recordAudit(tx, {
    type: "CUTTING_EDITED",
    ...audit(actor, meta),
    metadata: {
      batchId: fresh.id,
      replacesId: id,
      lotId: lot.id,
      before: {
        date: batch.cuttingDate.toISOString().slice(0, 10),
        pieces: batch.totalAcceptedPieces,
        issuedKg: dec(batch.totalIssuedKg),
      },
      after: { date: draft.cuttingDate, pieces: result.totals.acceptedPieces, issuedKg: kg(result.totals.issuedKg) },
    },
  });

  return fresh.id;
}
