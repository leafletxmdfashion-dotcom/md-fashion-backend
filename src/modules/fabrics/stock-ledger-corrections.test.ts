import { beforeEach, describe, expect, it } from "vitest";

import { karigar, post, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

const daysAgo = (days: number) => new Date(Date.parse(today) - days * 86_400_000).toISOString().slice(0, 10);

interface Ledger {
  movements: { type: string; qtyIn: number; qtyOut: number; balance: number }[];
  summary: { opening: number; totalIn: number; totalOut: number; closing: number };
}

const ledger = async (client: TestClient, fabricId: string, query = "") =>
  (await client.get(`/api/v1/fabrics/movements?fabricId=${fabricId}&sort=date&dir=asc${query}`)).body.data as Ledger;
const lines = (data: Ledger) => data.movements.map((row) => `${row.type} ${row.qtyIn - row.qtyOut}`);
const stock = async () =>
  (await sql("SELECT balance::float8 AS balance, (SELECT sum(qty_in - qty_out)::float8 FROM fabric_movements) AS posted FROM fabric_stock"))
    .rows[0] as { balance: number; posted: number };

/** 100 kg bought, then 60 kg, then 30 kg cut: 130 kg in the store. */
async function factory() {
  await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });

  const owner = await loggedInClient("owner@garment.test");
  const buy = async (quantity: number) =>
    (await post(owner, "/api/v1/fabrics/inwards", { fabricName: "Jersey", unit: "KG", inwardDate: today, quantity, rate: 500 }))
      .inward as { id: string; fabric: { id: string } };
  const first = await buy(100);
  const second = await buy(60);
  const masterId = await karigar(owner, "Cutter", "CUTTING_MASTER");
  const created = await post(owner, "/api/v1/production-lots", {
    lotNumber: "LOT-1",
    article: { name: "Polo" },
    fabricId: first.fabric.id,
    productionDate: today,
    targetQuantity: null,
    cutting: {
      cuttingMasterId: masterId,
      cuttingDate: today,
      marker: { measuredPalaKg: "2", weightSource: "MEASURED", repetitionsPerLayer: 1 },
      sizes: [{ label: "M", piecesPerPala: 1 }],
      colours: [{ name: "Black", rolls: [{ issuedKg: "30" }] }],
    },
  });

  await post(owner, `/api/v1/cutting-batches/${created.batch.id}/finalize`, {});

  return { owner, fabricId: first.fabric.id, first, second, articleId: created.lot.article.id as string };
}

describe("stock ledger after purchase corrections", () => {
  it("100 + 60 − 30 = 130; first edited to 80 → 110; the 60 deleted → 50", async () => {
    const { owner, fabricId, first, second } = await factory();

    expect((await ledger(owner, fabricId)).summary).toMatchObject({ totalIn: 160, totalOut: 30, closing: 130 });

    const edited = await owner.send("patch", `/api/v1/fabrics/inwards/${first.id}`, {
      inwardDate: today,
      quantity: 80,
      supplier: null,
      invoiceRef: null,
      notes: null,
    });

    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect((await ledger(owner, fabricId)).summary).toMatchObject({ totalIn: 140, totalOut: 30, closing: 110 });

    expect((await owner.send("delete", `/api/v1/fabrics/inwards/${second.id}`, {})).status).toBe(200);

    // The working view: only what counts. One purchase of 80, 30 used.
    const view = await ledger(owner, fabricId);

    // Same day: newest posting first. The corrected purchase was posted last, so it carries the balance.
    expect(lines(view)).toEqual(["PURCHASE_IN 80", "CUTTING_ISSUE -30"]);
    expect(view.summary).toMatchObject({ opening: 0, totalIn: 80, totalOut: 30, closing: 50 });
    expect(view.movements[0]!.balance).toBe(50);

    // History: every signed row, and the same closing balance.
    const raw = await ledger(owner, fabricId, "&deleted=1");

    expect(lines(raw).sort()).toEqual([
      "CUTTING_ISSUE -30",
      "PURCHASE_IN 100",
      "PURCHASE_IN 60",
      "PURCHASE_IN 80",
      "PURCHASE_REVERSAL -100",
      "PURCHASE_REVERSAL -60",
    ]);
    expect(raw.summary.closing).toBe(50);
    expect(raw.movements[0]!.balance).toBe(50);
    // Nothing posted twice: the stock figure is the sum of the ledger.
    expect(await stock()).toEqual({ balance: 50, posted: 50 });
    // The same answer through a date filter.
    expect((await ledger(owner, fabricId, `&from=${today}&to=${today}`)).summary).toMatchObject({ closing: 50 });
  });

  it("a closed season keeps its 60 kg; the correction shows as −60 in the current season", async () => {
    const { owner, fabricId, second, articleId } = await factory();
    const old = (await post(owner, "/api/v1/seasons", { name: "Old season", startDate: daysAgo(30) })).season as { id: string };

    expect((await owner.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId, rate: 2 })).status).toBe(200);
    expect((await owner.send("post", `/api/v1/seasons/${old.id}/end`, { payAtCut: true })).status).toBe(200);

    const next = (await post(owner, "/api/v1/seasons", { name: "New season", startDate: today })).season as { id: string };

    // Deleting it the ordinary way would rewrite the closed season: refused.
    expect((await owner.send("delete", `/api/v1/fabrics/inwards/${second.id}`, {})).status).toBe(409);

    const fixed = await owner.send("delete", `/api/v1/fabrics/inwards/${second.id}`, {
      currentSeason: true,
      reason: "Bale was never delivered",
    });

    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);

    const then = await ledger(owner, fabricId, `&seasonId=${old.id}`);
    const now = await ledger(owner, fabricId, `&seasonId=${next.id}`);

    expect(lines(then).sort()).toEqual(["CUTTING_ISSUE -30", "PURCHASE_IN 100", "PURCHASE_IN 60"]);
    expect(then.summary).toMatchObject({ totalIn: 160, totalOut: 30, closing: 130 });
    expect(lines(now)).toEqual(["PURCHASE_REVERSAL -60"]);
    expect(now.summary).toMatchObject({ opening: 130, totalIn: 0, totalOut: 60, closing: 70 });
    expect(await stock()).toEqual({ balance: 70, posted: 70 });

    // The purchase list agrees: gone from today's list, still in the season that closed with it.
    const listed = async (query: string) =>
      ((await owner.get(`/api/v1/fabrics/inwards?fabricId=${fabricId}${query}`)).body.data.inwards as { quantity: number }[])
        .map((inward) => inward.quantity)
        .sort((a, b) => a - b);

    expect(await listed("")).toEqual([100]);
    expect(await listed(`&seasonId=${old.id}`)).toEqual([60, 100]);
  });
});
