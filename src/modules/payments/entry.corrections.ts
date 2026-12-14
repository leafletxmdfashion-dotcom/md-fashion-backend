import type { CorrectionHandler } from "../corrections/registry";
import { loadManualEntry, removeManualEntry, type ManualEntry } from "./payments.service";

const rupees = (amount: string) =>
  `Rs ${Math.abs(Number(amount)).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** A payment, advance or other manual money entry. Money: "Fix own entries" never reaches it. */
export const ledgerEntryCorrection: CorrectionHandler<ManualEntry> = {
  kind: "ledgerEntry",
  permission: "payments.manage",
  money: true,
  load: (tx, id, lock) => loadManualEntry(tx, id, lock),
  ref: (entry) => ({
    kind: "ledgerEntry",
    id: entry.id,
    number: entry.description.split(" · ")[0] ?? "Entry",
    label: `${entry.description} · ${entry.karigarName} · ${rupees(entry.amount)}`,
    href: `/karigar/payments?person=${entry.karigarId}`,
    postedAt: entry.createdAt,
  }),
  createdById: (entry) => entry.createdById,
  dependents: () => Promise.resolve([]),
  async hardBlock(tx, entry) {
    const [row] = await tx.$queryRaw<{ closed: boolean }[]>`
      SELECT s.status <> 'OPEN' AS closed FROM karigar_ledger l JOIN seasons s ON s.id = l.season_id
      WHERE l.id = ${entry.id}::uuid`;
    return row?.closed ? "It belongs to an ended season." : null;
  },
  effects(_tx, entry, showMoney) {
    const owed = Number(entry.amount) < 0 ? "goes up" : "goes down";
    return Promise.resolve([
      showMoney
        ? `What the business owes ${entry.karigarName} ${owed} by ${rupees(entry.amount)}`
        : `${entry.karigarName}'s balance changes back`,
    ]);
  },
  remove: (tx, actor, entry, reason, ctx) => removeManualEntry(tx, actor, entry, reason, ctx),
};
