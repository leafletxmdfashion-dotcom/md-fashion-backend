import type { Prisma } from "../../db/prisma";
import { AppError, ErrorCode } from "../../lib/errors";
import { lockEligibleWorkers } from "../karigars/season-roster";
import type { ReceiptInput } from "./stitching.schema";
import { paisaText, splitByWeights, toPaisa, type SplitMethod, type Weighted } from "./stitching.split";

// Who a receipt pays. Each receipt starts from the issue's roster; people can be switched off for
// it, and an eligible worker who helped can be added for it alone. What is decided here is saved
// with the receipt and is the authority for everything that later touches its pay: a rate set or
// changed afterwards, pay for its recovered rework, and its correction.

type Tx = Prisma.TransactionClient;

export interface RosterMember {
  karigarId: string;
  name: string;
  /** Hundredths of a percent, when the issue itself carries shares (older issues). */
  shareHundredths?: number | null;
}

export interface ParticipantRow {
  karigarId: string;
  karigarName: string;
  position: number;
  source: "ISSUE" | "ADDED";
  included: boolean;
  percent: string | null;
  amount: string | null;
  weight: bigint;
}

const fieldError = (path: string, message: string) =>
  new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });

const hundredths = (percent: number) => Math.round(percent * 100);

interface Entry {
  karigarId: string;
  name: string;
  source: "ISSUE" | "ADDED";
  included: boolean;
  percent: number | null;
  amount: number | null;
}

/**
 * The people listed for this receipt, in the order they are shown: the issue's roster first (by
 * name), then anyone added. The older `split` form means "everyone on the roster", as before.
 */
async function entries(tx: Tx, input: ReceiptInput, roster: RosterMember[], method: SplitMethod): Promise<Entry[]> {
  if (!input.participants) {
    const given = new Map((input.split?.members ?? []).map((member) => [member.karigarId, member]));

    if ([...given.keys()].some((id) => !roster.some((member) => member.karigarId === id))) {
      throw fieldError("split", "Split the earning only over the team members of this issue.");
    }

    return roster.map((member) => {
      const chosen = given.get(member.karigarId);
      // Shares typed for some members leave the others at zero; none typed: the issue's own shares.
      const own = member.shareHundredths === null || member.shareHundredths === undefined ? null : member.shareHundredths / 100;

      return {
        karigarId: member.karigarId,
        name: member.name,
        source: "ISSUE",
        included: true,
        percent: method === "PERCENT" ? (chosen?.percent ?? (given.size > 0 ? 0 : own)) : null,
        amount: method === "AMOUNT" ? (chosen?.amount ?? 0) : null,
      };
    });
  }

  const listed = new Map(input.participants.map((participant) => [participant.karigarId, participant]));
  const missing = roster.find((member) => !listed.has(member.karigarId));

  // Leaving someone out must be a choice, not an omission: every roster member is listed, on or off.
  if (missing) throw fieldError("participants", `Say whether ${missing.name} is paid for this receipt. Reload and try again.`);

  const onRoster = new Set(roster.map((member) => member.karigarId));
  // Someone added and switched off again is simply not part of the receipt.
  const extra = input.participants.filter((participant) => !onRoster.has(participant.karigarId) && participant.included);
  const eligible = await lockEligibleWorkers(tx, { purpose: "STITCHING", ids: extra.map((participant) => participant.karigarId) });
  const nameOf = new Map(eligible.map((worker) => [worker.id, worker.name]));

  extra.forEach((participant) => {
    if (!nameOf.has(participant.karigarId)) {
      throw fieldError(
        `participants.${input.participants!.indexOf(participant)}.karigarId`,
        "Only an active karigar of this season can be added to a receipt.",
      );
    }
  });

  const entry = (id: string, name: string, source: Entry["source"]): Entry => {
    const given = listed.get(id)!;

    return { karigarId: id, name, source, included: given.included, percent: given.percent ?? null, amount: given.amount ?? null };
  };

  return [
    ...roster.map((member) => entry(member.karigarId, member.name, "ISSUE")),
    ...extra.map((participant) => entry(participant.karigarId, nameOf.get(participant.karigarId)!, "ADDED")),
  ];
}

/**
 * Checks and settles who this receipt pays. `payable`: it has Good pieces, or rework that may still
 * be recovered and paid. `total`: paisa due now (0 while the rate is pending).
 */
export async function receiptPay(
  tx: Tx,
  input: ReceiptInput,
  context: { roster: RosterMember[]; issueMethod: SplitMethod; rate: string | null; total: bigint; payable: boolean },
): Promise<{ method: SplitMethod; rows: ParticipantRow[]; amounts: Map<string, bigint> }> {
  const method: SplitMethod = input.splitMethod ?? input.split?.method ?? context.issueMethod;
  const path = input.participants ? "participants" : "split";
  const people = await entries(tx, input, context.roster, method);
  const paid = people.filter((person) => person.included);

  if (context.payable && paid.length === 0) {
    throw fieldError(path, "Choose at least one person to pay for this receipt.");
  }

  if (method === "AMOUNT" && context.rate === null) {
    throw fieldError(path, "Set the rate first to split the pay by amount.");
  }

  if (method === "AMOUNT" && context.total === 0n) {
    throw fieldError(path, "Amounts can be entered only when Good pieces are received.");
  }

  // Someone switched off carries no share, whatever was left typed against their name.
  const weightOf = (person: Entry): bigint => {
    if (!person.included) return 0n;
    if (method === "EQUAL") return 1n;
    if (method === "PERCENT") return BigInt(hundredths(person.percent ?? 0));

    return toPaisa(person.amount ?? 0);
  };
  const weights: Weighted[] = paid.map((person) => ({ karigarId: person.karigarId, weight: weightOf(person) }));
  const sum = weights.reduce((total, member) => total + member.weight, 0n);

  if (method === "PERCENT" && paid.length > 0) {
    if (paid.every((person) => person.percent === null)) throw fieldError(path, "Enter each member's share.");

    if (sum !== 10_000n) {
      throw fieldError(path, `Shares add up to ${paisaText(sum)}%; they must make exactly 100%.`);
    }
  }

  if (method === "AMOUNT" && sum !== context.total) {
    throw fieldError(path, `Amounts add up to Rs ${paisaText(sum)}; the team earned Rs ${paisaText(context.total)}.`);
  }

  return {
    method,
    rows: people.map((person, position) => ({
      karigarId: person.karigarId,
      karigarName: person.name,
      position,
      source: person.source,
      included: person.included,
      percent: person.included && method === "PERCENT" ? (person.percent ?? 0).toFixed(2) : null,
      amount: person.included && method === "AMOUNT" ? (person.amount ?? 0).toFixed(2) : null,
      weight: weightOf(person),
    })),
    amounts: context.total > 0n ? splitByWeights(context.total, weights) : new Map<string, bigint>(),
  };
}

/** The people each receipt of an issue pays, with their proportions, in paying order. */
export async function receiptWeights(tx: Tx, issueId: string): Promise<Map<string, Weighted[]>> {
  const rows = await tx.$queryRaw<{ receipt_id: string; karigar_id: string; weight: bigint }[]>`
    SELECT p.receipt_id, p.karigar_id, p.weight FROM stitching_receipt_participants p
    JOIN stitching_receipts r ON r.id = p.receipt_id
    WHERE r.issue_id = ${issueId}::uuid AND p.included ORDER BY p.receipt_id, p.position`;
  const byReceipt = new Map<string, Weighted[]>();

  for (const row of rows) {
    const list = byReceipt.get(row.receipt_id) ?? [];

    list.push({ karigarId: row.karigar_id, weight: row.weight });
    byReceipt.set(row.receipt_id, list);
  }

  return byReceipt;
}

/** The issue's own roster as proportions: the rule for rework resolved before receipts kept their own. */
export const rosterWeights = (roster: RosterMember[], method: SplitMethod): Weighted[] =>
  roster.map((member) => ({
    karigarId: member.karigarId,
    weight: method === "PERCENT" ? BigInt(member.shareHundredths ?? 0) : 1n,
  }));
