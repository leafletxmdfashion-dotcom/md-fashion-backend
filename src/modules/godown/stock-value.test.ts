import { beforeEach, describe, expect, it } from "vitest";

import { karigar, packingTeam, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

interface Size {
  size: string;
  balance: number;
  avgCost: string | null;
  value: string | null;
}

interface Item {
  article: { id: string; name: string };
  sizes: Size[];
  balance: number;
  value: string | null;
  unvalued: number;
  provisional: boolean;
}

/** Polo LOT-1 packed into the godown: S 20, M 40, L 21 (81 pieces). */
async function setup() {
  const lot = await stitchedLot();
  const packer = await karigar(lot.owner, "Puja", "PACKING_STAFF", 1);

  await post(lot.owner, "/api/v1/packing/entries", {
    lotId: lot.lotId,
    teamId: await packingTeam(lot.owner, "Pack A", [packer]),
    rate: 1,
    packDate: today,
    lines: [
      { sizeLabel: "S", quantity: 20 },
      { sizeLabel: "M", quantity: 40 },
      { sizeLabel: "L", quantity: 21 },
    ],
  });

  return lot;
}

async function polo(client: TestClient): Promise<{ item: Item; totals: Record<string, number | null> }> {
  const data = (await client.get("/api/v1/godown/stock?search=Polo")).body.data;

  return { item: data.items[0] as Item, totals: data.totals };
}

const size = (item: Item, label: string) => item.sizes.find((entry) => entry.size === label)!;

/** Everything booked on the lot, in paisa. */
async function lotCost(lotId: string): Promise<number> {
  const rows = await sql("SELECT round(sum(amount) * 100)::bigint AS paisa FROM lot_costs WHERE lot_id = $1", [lotId]);

  return Number(rows.rows[0].paisa);
}

const paisa = (value: string | number | null | undefined) => Math.round(Number(value) * 100);

describe("godown stock value at cost", () => {
  it("carries a lot's whole cost on its packed pieces, provisional until the lot is completed", async () => {
    const { owner, lotId } = await setup();
    const total = await lotCost(lotId);
    const { item, totals } = await polo(owner);

    // Every packed piece is still in the godown: the stock is worth what the lot cost (to rounding per size).
    expect(Math.abs(paisa(item.value) - total)).toBeLessThanOrEqual(2);
    expect(paisa(totals.value)).toBe(paisa(item.value));
    expect(paisa(size(item, "M").value)).toBe(Math.round((total * 40) / 81));
    expect(item).toMatchObject({ unvalued: 0, provisional: true });

    // The cost per piece is the Costing page's.
    const sheet = (await owner.get(`/api/v1/costing/lots/${lotId}`)).body.data.lot;

    expect(size(item, "M").avgCost).toBe(sheet.perPiece);

    // Completing the lot makes the value final (once its 2 rework pieces are settled).
    const rework = (await owner.get("/api/v1/stitching/rework")).body.data.items[0] as { id: string };

    await post(owner, `/api/v1/stitching/rework/${rework.id}/resolve`, {
      resolvedOn: today,
      recovered: 0,
      failed: 2,
      failedReason: "Hole or tear",
    });

    const done = await owner.send("patch", `/api/v1/production-lots/${lotId}`, { status: "COMPLETED" });

    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await polo(owner)).item.provisional).toBe(false);
  });

  it("averages made and imported pieces, and sends pieces out at that average", async () => {
    const { owner, lotId, articleId } = await setup();
    const total = await lotCost(lotId);

    await post(owner, "/api/v1/godown/imports", {
      importDate: today,
      vendor: "Sharma Hosiery",
      billNo: null,
      notes: null,
      lines: [{ article: { id: articleId }, sizeLabel: "M", quantity: 30, rate: 185.5 }],
    });

    // M: 40 made at the lot's cost per piece + 30 bought at 185.50, over 70.
    const valueIn = (total * 40) / 81 + 30 * 18550;
    const before = size((await polo(owner)).item, "M");

    expect(before.balance).toBe(70);
    expect(paisa(before.avgCost)).toBe(Math.round(valueIn / 70));
    expect(paisa(before.value)).toBe(Math.round(valueIn));

    await post(owner, "/api/v1/godown/dispatches", {
      dispatchDate: today,
      party: "City Mart",
      challan: null,
      lines: [{ articleId, sizeLabel: "M", quantity: 10 }],
    });

    const after = size((await polo(owner)).item, "M");

    // Same average; ten pieces fewer.
    expect(after.avgCost).toBe(before.avgCost);
    expect(paisa(after.value)).toBe(Math.round((valueIn * 60) / 70));
  });

  it("leaves counted-in pieces with no cost unvalued, and shows no money without costing.view", async () => {
    const { owner, articleId } = await setup();

    await post(owner, "/api/v1/godown/adjustments", {
      date: today,
      articleId,
      sizeLabel: "XXL",
      counted: 5,
      reason: "Found in the back room",
    });

    const { item } = await polo(owner);

    expect(size(item, "XXL")).toMatchObject({ balance: 5, avgCost: null, value: null });
    expect(item.unvalued).toBe(5);

    await createUser({ email: "godown@garment.test", role: "GODOWN_STAFF" });

    const godown = await loggedInClient("godown@garment.test");
    const seen = await polo(godown);

    expect(seen.item.value).toBeNull();
    expect(seen.item.sizes.every((entry) => entry.value === null && entry.avgCost === null)).toBe(true);
    expect(seen.totals.value).toBeNull();
  });

  it("puts the value in the finished-goods report, totalled", async () => {
    const { owner } = await setup();
    const report = (await owner.get("/api/v1/reports/finished-goods")).body.data;
    const { item } = await polo(owner);

    expect(report.columns.map((column: { key: string }) => column.key)).toEqual(
      expect.arrayContaining(["inGodown", "avgCost", "value", "basis"]),
    );
    expect(report.rows).toHaveLength(3);
    expect(report.rows[0]).toMatchObject({ item: "Polo", basis: "Provisional (lot open)" });
    expect(paisa(report.totals.value)).toBe(paisa(item.value));
    expect(report.totals.inGodown).toBe(81);
  });
});
