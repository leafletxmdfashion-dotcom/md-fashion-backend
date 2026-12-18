import { isUniqueViolation, prisma, transaction, type Db } from "../../db/prisma";
import { factoryToday } from "../../lib/business-date";
import { canCorrect } from "../../lib/can-correct";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { recordAudit, type AuditValue } from "../audit/audit.service";
import { endedSeasonOf, type RemoveContext } from "../corrections/registry";
import { recostCutting, recostProvisionalCutting } from "../cutting/cutting.service";
import { getSettings } from "../settings/settings";
import type { AuthContext, ClientMeta } from "../sessions/session.types";
import { fabricRepository, inwardRepository, type FabricDto, type InwardDto } from "./fabric.repository";
import {
  MAX_AMOUNT,
  type AddBillInput,
  type AdjustmentInput,
  type CreateInwardInput,
  type FabricOptionsQuery,
  type EditInwardInput,
  type EditInwardValues,
  type FabricListQuery,
  type InwardListQuery,
  type MovementListQuery,
  type UpdateFabricInput,
} from "./fabric.schema";
import { stockBlockers } from "./stock-blockers";

function fieldError(field: string, message: string): AppError {
  return new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [field]: [message] });
}

const formatQty = (quantity: number, unit: string) =>
  `${quantity.toLocaleString("en-IN", { maximumFractionDigits: 3 })} ${unit === "KG" ? "kg" : "m"}`;

function audit(actor: AuthContext, meta: ClientMeta) {
  return { actorUserId: actor.user.id, sessionId: actor.sessionId, meta };
}

/**
 * The purchase's fabric by name (ignoring case), locked for the stock write; created
 * with a generated code when new. A reorder level or description sent with the
 * purchase becomes the fabric's; one left out keeps the fabric's own.
 */
async function resolveFabric(
  tx: Db,
  actor: AuthContext,
  input: Pick<CreateInwardInput, "fabricName" | "unit" | "lowStockThreshold" | "description">,
  meta: ClientMeta,
): Promise<string> {
  let found = await fabricRepository.lockByName(tx, input.fabricName);
  if (!found) {
    // A new fabric with no reorder level typed gets the default from Settings (if one is set).
    const reorder =
      input.lowStockThreshold === undefined ? (await getSettings(tx)).defaultReorderLevel : input.lowStockThreshold;
    const created = await fabricRepository.create(tx, { ...input, lowStockThreshold: reorder }, actor.user.id);
    if (created) {
      await recordAudit(tx, {
        type: "FABRIC_CREATED",
        ...audit(actor, meta),
        metadata: { fabricId: created.id, code: created.code },
      });
      return created.id;
    }
    // Another purchase created this name a moment ago; add to that fabric.
    found = (await fabricRepository.lockByName(tx, input.fabricName))!;
  }

  const fabric = found;
  if (fabric.unit !== input.unit) {
    const unit = fabric.unit === "KG" ? "kilograms" : "metres";
    throw fieldError("unit", `${fabric.name} is bought in ${unit}. Use the same unit, or a new fabric name.`);
  }

  const details = {
    lowStockThreshold: input.lowStockThreshold === undefined ? fabric.lowStockThreshold : input.lowStockThreshold,
    description: input.description === undefined ? fabric.description : input.description,
  };
  const changed = (["lowStockThreshold", "description"] as const).filter((field) => details[field] !== fabric[field]);
  if (changed.length > 0) {
    await fabricRepository.updateDetails(tx, fabric.id, details);
    await recordAudit(tx, {
      type: "FABRIC_UPDATED",
      ...audit(actor, meta),
      metadata: { fabricId: fabric.id, fields: changed },
    });
  }
  return fabric.id;
}

export const fabricService = {
  list(query: FabricListQuery) {
    return fabricRepository.list(query);
  },

  options(query?: FabricOptionsQuery) {
    return fabricRepository.options(query);
  },

  /**
   * Adds a fabric on its own: no purchase, no stock, no cost. A name already in use (any case) is
   * that fabric, returned as it is; a different unit for it is refused.
   */
  createMaster(actor: AuthContext, input: { name: string; unit: CreateInwardInput["unit"] }, meta: ClientMeta) {
    return transaction(async (tx) => {
      const existing = Boolean(await fabricRepository.lockByName(tx, input.name));
      const id = await resolveFabric(tx, actor, { fabricName: input.name, unit: input.unit, lowStockThreshold: undefined, description: undefined }, meta);
      const [fabric] = await fabricRepository.options({ id }, tx);

      return { existing, fabric: fabric! };
    });
  },

  async get(id: string): Promise<FabricDto> {
    const fabric = await fabricRepository.findById(prisma, id);
    if (!fabric) throw errors.notFound("Fabric");
    return fabric;
  },

  /** Fixes a fabric's name, unit, reorder level or description. */
  async update(actor: AuthContext, id: string, input: UpdateFabricInput, meta: ClientMeta): Promise<FabricDto> {
    try {
      return await transaction(async (tx) => {
        if (!(await fabricRepository.lock(tx, id))) throw errors.notFound("Fabric");
        const before = (await fabricRepository.findById(tx, id))!;
        // Posted quantities are in the old unit; changing it would silently rescale history.
        if (input.unit !== before.unit && before.movementCount > 0) {
          throw fieldError("unit", "The unit cannot change once stock has been posted for this fabric.");
        }
        const fields = (["name", "unit", "lowStockThreshold", "description"] as const).filter(
          (field) => input[field] !== before[field],
        );
        if (fields.length > 0) {
          await fabricRepository.updateDetails(tx, id, input);
          await recordAudit(tx, { type: "FABRIC_UPDATED", ...audit(actor, meta), metadata: { fabricId: id, fields } });
        }
        return (await fabricRepository.findById(tx, id))!;
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      throw new AppError(409, ErrorCode.CONFLICT, "Another fabric already has this name.", {
        name: ["Another fabric already has this name."],
      });
    }
  },

  async adjust(actor: AuthContext, fabricId: string, input: AdjustmentInput, meta: ClientMeta): Promise<void> {
    await transaction(async (tx) => {
      const fabric = await fabricRepository.lock(tx, fabricId);
      if (!fabric) throw errors.notFound("Fabric");
      if (input.direction === "OUT" && input.quantity > fabric.balance) {
        throw fieldError("quantity", `Only ${formatQty(fabric.balance, fabric.unit)} is in stock.`);
      }
      await fabricRepository.addMovement(tx, {
        fabricId,
        type: input.direction === "IN" ? "ADJUSTMENT_IN" : "ADJUSTMENT_OUT",
        quantity: input.quantity,
        reason: input.reason,
        createdBy: actor.user.id,
      });
      await recordAudit(tx, {
        type: "FABRIC_STOCK_ADJUSTED",
        ...audit(actor, meta),
        metadata: { fabricId, direction: input.direction, quantity: input.quantity, reason: input.reason },
      });
    });
  },

  async overview(id: string, seasonId: string | undefined) {
    if (!(await fabricRepository.findById(prisma, id))) throw errors.notFound("Fabric");
    return fabricRepository.overview(id, seasonId);
  },

  listMovements(query: MovementListQuery) {
    return fabricRepository.listMovements(query);
  },

  ledgerSummary(fabricId: string, range: Parameters<typeof fabricRepository.ledgerSummary>[1]) {
    return fabricRepository.ledgerSummary(fabricId, range);
  },
};

/** "FI-0012": the purchase number people see (same as the register). */
export const inwardNumber = (number: number) => `FI-${String(number).padStart(4, "0")}`;

const STALE = "This purchase was changed or deleted since you opened it. Reload to see the latest.";

/** A live purchase, locked, that the actor may edit or delete. */
async function editable(tx: Db, actor: AuthContext, id: string): Promise<InwardDto> {
  const inward = await inwardRepository.findById(tx, id, true);
  if (!inward) throw errors.notFound("Purchase");
  if (!canCorrect(actor, "fabric.reverse", inward)) throw errors.forbidden();
  if (inward.reversal) throw errors.conflict(STALE);

  // The day a season ends can also be the day the next one starts, so the date lock alone would
  // let this through and quietly rewrite the ended season.
  const ended = await endedSeasonOf(tx, "fabric_inwards", id);

  if (ended) {
    throw errors.conflict(
      `${inwardNumber(inward.number)} belongs to the ended season ${ended}. Use Correct in current season.`,
    );
  }

  return inward;
}

/**
 * Stops a change that would leave the fabric short on any day: the cuttings that used the fabric
 * come back as blockers, to change or delete first (or Undo everything).
 */
async function assertStockCovers(tx: Db, inward: InwardDto, changes: { date: string; quantity: number }[]) {
  const { blockers, covered } = await stockBlockers(tx, inward.fabric.id, changes);
  if (blockers.length > 0) {
    throw errors.blocked(
      `Cutting has used this ${inward.fabric.name}. Change or delete these cuttings first.`,
      blockers,
    );
  }
  if (!covered) {
    throw errors.conflict(`Not enough ${inward.fabric.name} would be left in stock on some days for this change.`);
  }
}

/**
 * Cutting priced from this fabric after a purchase changed: provisional cost once no bill is pending,
 * and open lots cut from `fromDate` on at the corrected average. Returns how many batches changed.
 */
async function recost(tx: Db, actor: AuthContext, fabricId: string, fromDate: string): Promise<number> {
  const provisional = await recostProvisionalCutting(tx, actor, fabricId);
  const corrected = await recostCutting(tx, actor, fabricId, fromDate);
  return new Set([...provisional, ...corrected]).size;
}

/** Deletes a purchase: cancelled on its own date, stock and average rate taken back. */
export async function removeInward(
  tx: Db,
  actor: AuthContext,
  inward: InwardDto,
  reason: string | null,
  ctx: RemoveContext,
): Promise<void> {
  // A purchase of an ended season leaves the stock today, in the open season: the ended season
  // keeps the purchase it closed with, and the current one shows the correction.
  const date = ctx.seasonCorrection ? factoryToday() : inward.inwardDate;

  await fabricRepository.lock(tx, inward.fabric.id);
  await assertStockCovers(tx, inward, [{ date, quantity: -inward.quantity }]);
  await inwardRepository.markReversed(tx, inward.id, actor.user.id, reason);
  await fabricRepository.addMovement(tx, {
    fabricId: inward.fabric.id,
    date,
    type: "PURCHASE_REVERSAL",
    quantity: inward.quantity,
    inwardId: inward.id,
    reason,
    createdBy: actor.user.id,
  });
  const recosted = await recost(tx, actor, inward.fabric.id, date);
  await recordAudit(tx, {
    type: "FABRIC_INWARD_DELETED",
    ...audit(actor, ctx.meta),
    metadata: {
      inwardId: inward.id,
      number: inward.number,
      fabricId: inward.fabric.id,
      quantity: inward.quantity,
      rate: inward.rate,
      reason,
      chainId: ctx.chainId,
      recostedBatches: recosted,
    },
  });
}

/**
 * Where a purchase whose fabric name was corrected belongs: an existing fabric of that name (same
 * unit), else the typo fabric itself renamed when it has nothing but this purchase, else a new fabric.
 */
async function fabricFor(tx: Db, actor: AuthContext, old: InwardDto, name: string | undefined, meta: ClientMeta) {
  if (name === undefined || name.toLowerCase() === old.fabric.name.toLowerCase()) return old.fabric.id;

  const found = await fabricRepository.lockByName(tx, name);
  if (found) {
    if (found.unit !== old.fabric.unit) {
      const unit = found.unit === "KG" ? "kilograms" : "metres";
      throw fieldError("fabricName", `${found.name} is bought in ${unit}. Choose a fabric bought in the same unit.`);
    }
    return found.id;
  }

  if (await fabricRepository.onlyHas(tx, old.fabric.id, old.id)) {
    await tx.fabric.update({ where: { id: old.fabric.id }, data: { name } });
    await recordAudit(tx, {
      type: "FABRIC_UPDATED",
      ...audit(actor, meta),
      metadata: { fabricId: old.fabric.id, fields: ["name"], before: { name: old.fabric.name }, after: { name } },
    });
    return old.fabric.id;
  }

  return resolveFabric(
    tx,
    actor,
    { fabricName: name, unit: old.fabric.unit as CreateInwardInput["unit"], description: undefined },
    meta,
  );
}

const TEXT_FIELDS = ["supplier", "invoiceRef", "notes"] as const;
const VALUE_FIELDS = ["inwardDate", "quantity", "rate"] as const;

export const inwardService = {
  list(query: InwardListQuery) {
    return inwardRepository.list(query);
  },

  suppliers(): Promise<string[]> {
    return inwardRepository.suppliers();
  },

  async create(actor: AuthContext, input: CreateInwardInput, meta: ClientMeta): Promise<InwardDto> {
    return transaction(async (tx) => {
      const fabricId = await resolveFabric(tx, actor, input, meta);
      const id = await inwardRepository.create(tx, fabricId, input, actor.user.id);
      await fabricRepository.addMovement(tx, {
        fabricId,
        date: input.inwardDate,
        type: "PURCHASE_IN",
        quantity: input.quantity,
        inwardId: id,
        createdBy: actor.user.id,
      });
      await recordAudit(tx, {
        type: "FABRIC_INWARD_POSTED",
        ...audit(actor, meta),
        metadata: { inwardId: id, fabricId, quantity: input.quantity, rate: input.rate },
      });
      return (await inwardRepository.findById(tx, id))!;
    });
  },

  /**
   * Adds the bill to fabric that came before it: the purchase gets its rate (and supplier and
   * invoice), starts counting towards the average rate, and once no bill of this fabric is pending,
   * cutting done meanwhile is re-costed at the real rate. One-time: corrections reverse and re-enter.
   */
  async addBill(actor: AuthContext, id: string, input: AddBillInput, meta: ClientMeta) {
    return transaction(async (tx) => {
      const inward = await inwardRepository.findById(tx, id, true);
      if (!inward) throw errors.notFound("Purchase");
      if (inward.reversal) throw errors.conflict("This purchase has been reversed.");
      if (inward.billStatus === "BILLED") {
        throw errors.conflict("This purchase already has its bill. To correct it, reverse it and enter it again.");
      }
      if (inward.quantity * input.rate > MAX_AMOUNT) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, "Amount (quantity × rate) is too large.", {
          rate: ["Amount (quantity × rate) is too large."],
        });
      }

      // Same lock as cutting takes: a cutting cannot be costed half before, half after the bill.
      await fabricRepository.lock(tx, inward.fabric.id);
      await inwardRepository.addBill(tx, id, input, actor.user.id, inward);
      const recosted = await recostProvisionalCutting(tx, actor, inward.fabric.id);
      await recordAudit(tx, {
        type: "FABRIC_BILL_ADDED",
        ...audit(actor, meta),
        metadata: { inwardId: id, fabricId: inward.fabric.id, rate: input.rate, recostedBatches: recosted.length },
      });
      return { inward: (await inwardRepository.findById(tx, id))!, recostedBatches: recosted.length };
    });
  },

  async get(id: string): Promise<InwardDto> {
    const inward = await inwardRepository.findById(prisma, id);
    if (!inward) throw errors.notFound("Purchase");
    return inward;
  },

  /**
   * Fixes a purchase. Supplier, invoice and notes change in place. A new date, quantity or rate
   * posts the corrected version first (same number, next revision), then cancels the old one on its
   * own date, so stock and the average rate move by the difference only. Blocked while cutting
   * needs the fabric the change takes away. Returns the live version.
   */
  async edit(actor: AuthContext, id: string, input: EditInwardInput, meta: ClientMeta): Promise<InwardDto> {
    return transaction(async (tx) => {
      const old = await editable(tx, actor, id);
      if (input.rate !== undefined && !actor.user.permissions.has("costing.view")) throw errors.forbidden();

      const next: EditInwardValues = { ...input, rate: input.rate === undefined ? old.rate : input.rate };
      const fabricId = await fabricFor(tx, actor, old, input.fabricName, meta);
      const moved = fabricId !== old.fabric.id;
      const fields = [...VALUE_FIELDS, ...TEXT_FIELDS].filter((field) => next[field] !== old[field]);
      // A typo fabric renamed in place: the purchase itself may not change at all.
      if (fields.length === 0 && !moved) return (await inwardRepository.findById(tx, id))!;

      const before: Record<string, AuditValue> = Object.fromEntries(fields.map((field) => [field, old[field] ?? null]));
      const after: Record<string, AuditValue> = Object.fromEntries(fields.map((field) => [field, next[field] ?? null]));
      if (moved) {
        before.fabric = old.fabric.name;
        after.fabric = input.fabricName!;
      }
      const values = moved || fields.some((field) => (VALUE_FIELDS as readonly string[]).includes(field));

      if (!values) {
        await inwardRepository.updateText(tx, id, next);
        await recordAudit(tx, {
          type: "FABRIC_INWARD_EDITED",
          ...audit(actor, meta),
          metadata: {
            inwardId: id,
            number: old.number,
            fabricId: old.fabric.id,
            before,
            after,
          },
        });
        return (await inwardRepository.findById(tx, id))!;
      }

      // ponytail: two moves between the same two fabrics in opposite directions at once can deadlock;
      // Postgres aborts one with a retryable error. Lock in id order if that ever shows up.
      await fabricRepository.lock(tx, old.fabric.id);
      if (moved) await fabricRepository.lock(tx, fabricId);
      // The old fabric loses the old quantity; a moved purchase only adds to the new one.
      await assertStockCovers(tx, old, [
        { date: old.inwardDate, quantity: -old.quantity },
        ...(moved ? [] : [{ date: next.inwardDate, quantity: next.quantity }]),
      ]);
      // New version first: stock never dips below zero in between.
      const newId = await inwardRepository.createRevision(tx, old, next, fabricId, actor.user.id);
      await fabricRepository.addMovement(tx, {
        fabricId,
        date: next.inwardDate,
        type: "PURCHASE_IN",
        quantity: next.quantity,
        inwardId: newId,
        createdBy: actor.user.id,
      });
      await inwardRepository.markReversed(tx, id, actor.user.id, null);
      await fabricRepository.addMovement(tx, {
        fabricId: old.fabric.id,
        date: old.inwardDate,
        type: "PURCHASE_REVERSAL",
        quantity: old.quantity,
        inwardId: id,
        reason: `Edited (${inwardNumber(old.number)} revision ${old.revision + 1})`,
        createdBy: actor.user.id,
      });
      const from = [old.inwardDate, next.inwardDate].sort()[0]!;
      const recosted =
        (await recost(tx, actor, old.fabric.id, from)) + (moved ? await recost(tx, actor, fabricId, from) : 0);
      await recordAudit(tx, {
        type: "FABRIC_INWARD_EDITED",
        ...audit(actor, meta),
        metadata: {
          inwardId: newId,
          replacesId: id,
          number: old.number,
          revision: old.revision + 1,
          fabricId,
          before,
          after,
          recostedBatches: recosted,
        },
      });
      return (await inwardRepository.findById(tx, newId))!;
    });
  },

  async remove(actor: AuthContext, id: string, reason: string | null, meta: ClientMeta): Promise<void> {
    await transaction(async (tx) => {
      const inward = await editable(tx, actor, id);
      await removeInward(tx, actor, inward, reason, { chainId: null, meta });
    });
  },

  /** Posts an equal OUT movement; the purchase row stays, marked reversed. */
  async reverse(actor: AuthContext, id: string, reason: string, meta: ClientMeta): Promise<InwardDto> {
    return transaction(async (tx) => {
      const inward = await inwardRepository.findById(tx, id, true);
      if (!inward) throw errors.notFound("Purchase");
      if (inward.reversal) throw errors.conflict("This purchase has already been reversed.");

      const fabric = (await fabricRepository.lock(tx, inward.fabric.id))!;
      if (inward.quantity > fabric.balance) {
        throw errors.conflict(
          `Only ${formatQty(fabric.balance, fabric.unit)} of ${inward.fabric.name} is in stock, so this purchase of ${formatQty(inward.quantity, fabric.unit)} cannot be reversed. Adjust stock instead.`,
        );
      }
      await inwardRepository.markReversed(tx, id, actor.user.id, reason);
      await fabricRepository.addMovement(tx, {
        fabricId: inward.fabric.id,
        type: "PURCHASE_REVERSAL",
        quantity: inward.quantity,
        inwardId: id,
        reason,
        createdBy: actor.user.id,
      });
      await recordAudit(tx, {
        type: "FABRIC_INWARD_REVERSED",
        ...audit(actor, meta),
        metadata: { inwardId: id, fabricId: inward.fabric.id, quantity: inward.quantity, reason },
      });
      return (await inwardRepository.findById(tx, id))!;
    });
  },
};
