// Splits a team's earning over its members, in exact paisa (BigInt). The three
// methods of the spec: equal, configured percentages totalling exactly 100%, or
// direct amounts totalling exactly the team earning. Rounding never loses or
// invents a paisa: the leftover of a division goes to members in the order given
// (the issue snapshot lists them by name, as the issue sheet shows them).

export type SplitMethod = "EQUAL" | "PERCENT" | "AMOUNT";

export interface SplitMember {
  karigarId: string;
  /** Hundredths of a percent (33.33% → 3333); PERCENT only. */
  shareHundredths?: number | null;
  /** Paisa; AMOUNT only. */
  amountPaisa?: bigint | null;
}

export type SplitResult = { ok: true; amounts: Map<string, bigint> } | { ok: false; message: string };

/** Rupees with up to 2 decimals → paisa, exactly (string arithmetic, no float rounding). */
export function toPaisa(rupees: number | string): bigint {
  const [whole = "0", fraction = ""] = String(rupees).split(".");

  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
}

export function paisaText(paisa: bigint): string {
  const sign = paisa < 0n ? "-" : "";
  const magnitude = paisa < 0n ? -paisa : paisa;

  return `${sign}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, "0")}`;
}

/** One person's relative share of a payment: 1 each (equal), hundredths of a percent, or agreed paisa. */
export interface Weighted {
  karigarId: string;
  weight: bigint;
}

/**
 * Divides paisa in proportion to the weights. Nothing is lost or invented: the leftover of the
 * division goes out one paisa at a time, in the order given, to people who have a share.
 */
export function splitByWeights(totalPaisa: bigint, members: Weighted[]): Map<string, bigint> {
  const amounts = new Map(members.map((member) => [member.karigarId, 0n]));
  const totalWeight = members.reduce((sum, member) => sum + member.weight, 0n);

  if (totalWeight === 0n) return amounts;

  let given = 0n;

  for (const member of members) {
    const amount = (totalPaisa * member.weight) / totalWeight;

    given += amount;
    amounts.set(member.karigarId, amount);
  }

  for (let index = 0; given < totalPaisa; index = (index + 1) % members.length) {
    const member = members[index]!;

    if (member.weight === 0n) continue;

    amounts.set(member.karigarId, amounts.get(member.karigarId)! + 1n);
    given += 1n;
  }

  return amounts;
}

/**
 * What each person is owed more (or less, negative) when the rate of already paid pieces changes:
 * their share of the pay at the new rate minus their share at the old one. Worked out from the two
 * full splits, so after any number of changes each person holds exactly their share at the last rate.
 */
export function rateDelta(pieces: number, oldRate: string, newRate: string, members: Weighted[]): Map<string, bigint> {
  const before = splitByWeights(BigInt(pieces) * toPaisa(oldRate), members);
  const after = splitByWeights(BigInt(pieces) * toPaisa(newRate), members);

  return new Map(members.map((member) => [member.karigarId, after.get(member.karigarId)! - before.get(member.karigarId)!]));
}

export function splitEarning(totalPaisa: bigint, method: SplitMethod, members: SplitMember[]): SplitResult {
  if (members.length === 0) return { ok: false, message: "The team has no members to pay." };

  const amounts = new Map<string, bigint>();

  if (method === "AMOUNT") {
    let sum = 0n;

    for (const member of members) {
      const amount = member.amountPaisa ?? 0n;

      sum += amount;
      amounts.set(member.karigarId, amount);
    }

    return sum === totalPaisa
      ? { ok: true, amounts }
      : { ok: false, message: `Amounts add up to Rs ${paisaText(sum)}; the team earned Rs ${paisaText(totalPaisa)}.` };
  }

  const weights =
    method === "EQUAL" ? members.map(() => 1n) : members.map((member) => BigInt(member.shareHundredths ?? 0));

  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0n);

  if (method === "PERCENT" && totalWeight !== 10_000n) {
    return { ok: false, message: `Shares add up to ${paisaText(totalWeight)}%; they must make exactly 100%.` };
  }

  return {
    ok: true,
    amounts: splitByWeights(
      totalPaisa,
      members.map((member, index) => ({ karigarId: member.karigarId, weight: weights[index]! })),
    ),
  };
}
