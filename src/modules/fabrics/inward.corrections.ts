import type { Db } from "../../db/prisma";
import type { CorrectionHandler } from "../corrections/registry";
import { inwardRepository, type InwardDto } from "./fabric.repository";
import { inwardNumber, removeInward } from "./fabric.service";
import { stockBlockers } from "./stock-blockers";

const qty = (value: number, unit: string) =>
  `${value.toLocaleString("en-IN", { maximumFractionDigits: 3 })} ${unit === "KG" ? "kg" : "m"}`;

/** A purchase in the corrections engine: what deleting it changes, and the cuttings that stop it. */
export const inwardCorrection: CorrectionHandler<InwardDto> = {
  kind: "inward",
  permission: "fabric.reverse",
  async load(tx, id, lock) {
    const inward = await inwardRepository.findById(tx, id, lock);
    return inward && !inward.reversal ? inward : null;
  },
  ref: (inward) => ({
    kind: "inward",
    id: inward.id,
    number: inwardNumber(inward.number),
    label: `Purchase ${inwardNumber(inward.number)} · ${inward.fabric.name} ${qty(inward.quantity, inward.fabric.unit)}`,
    href: `/fabric/purchases/${inward.id}`,
    postedAt: inward.createdAt,
  }),
  createdById: (inward) => inward.createdById,
  async dependents(tx, inward) {
    const { blockers } = await stockBlockers(tx, inward.fabric.id, [
      { date: inward.inwardDate, quantity: -inward.quantity },
    ]);
    return blockers;
  },
  async hardBlock(tx: Db, inward) {
    const [row] = await tx.$queryRaw<{ closed: boolean }[]>`
      SELECT s.status <> 'OPEN' AS closed FROM fabric_inwards i JOIN seasons s ON s.id = i.season_id
      WHERE i.id = ${inward.id}::uuid`;
    return row?.closed ? "It belongs to an ended season." : null;
  },
  async effects(tx, inward, showMoney) {
    const [stock] = await tx.$queryRaw<{ balance: number }[]>`
      SELECT balance::float8 AS balance FROM fabric_stock WHERE fabric_id = ${inward.fabric.id}::uuid`;
    const balance = stock?.balance ?? 0;
    const unit = inward.fabric.unit;
    const effects = [
      `${inward.fabric.name} stock ${qty(balance, unit)} → ${qty(Math.max(0, balance - inward.quantity), unit)}`,
    ];
    if (showMoney && inward.amount !== null) {
      effects.push(`Purchases fall by Rs ${inward.amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);
    }
    return effects;
  },
  remove: (tx, actor, inward, reason, ctx) => removeInward(tx, actor, inward, reason, ctx),
};
