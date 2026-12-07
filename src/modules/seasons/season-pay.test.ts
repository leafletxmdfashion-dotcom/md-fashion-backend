import { beforeEach, describe, expect, it } from "vitest";

import { cutLot, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql } from "../../test/helpers";

beforeEach(resetDatabase);

const daysAgo = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);

/**
 * Cutter cuts Polo (LOT-1, 84 pieces, all stitched) and Tee (LOT-2, 84 pieces, none stitched yet).
 * Rs 500 advance before the season; in it, Rs 300 advance and Rs 50 expense (kharcha 350).
 */
async function season() {
  const lot = await stitchedLot();
  const { owner, fabricId, masterId } = lot;
  const tee = await cutLot(owner, fabricId, masterId, "Tee", "LOT-2");
  const money = (type: string, amount: number, entryDate: string) =>
    post(owner, "/api/v1/payments/entries", { karigarId: masterId, type, amount, entryDate });

  await money("ADVANCE", 500, daysAgo(40));

  const { id } = (await post(owner, "/api/v1/seasons", { name: "Garmi 2082", startDate: daysAgo(30) })).season as {
    id: string;
  };

  await money("ADVANCE", 300, today);
  await money("EXPENSE", 50, today);

  const rate = (articleId: string, value: number) =>
    owner.send("put", `/api/v1/seasons/${id}/rates`, { articleId, rate: value });

  return { ...lot, id, teeArticleId: tee.articleId, teeLotId: tee.lotId, rate };
}

const labour = async (lotId: string) =>
  (
    await sql(
      "SELECT COALESCE(sum(amount), 0)::text AS amount FROM lot_costs WHERE lot_id = $1 AND kind = 'CUTTING_LABOUR'",
      [lotId],
    )
  ).rows[0].amount as string;

describe("cutting master season pay", () => {
  it("keeps same-day cutting rates and payments with the season that accepted them", async () => {
    const { owner, id, masterId, articleId, teeArticleId, lotId, fabricId, rate } = await season();
    expect((await rate(articleId, 2)).status).toBe(200);
    expect((await rate(teeArticleId, 3)).status).toBe(200);
    expect((await owner.send("post", `/api/v1/seasons/${id}/end`, { payAtCut: true })).status).toBe(200);
    const next = (await post(owner, "/api/v1/seasons", { name: "Next season", startDate: today })).season as { id: string };
    await post(owner, "/api/v1/fabrics/inwards", { fabricName: "Jersey", unit: "KG", inwardDate: today, quantity: 100, rate: 100 });
    const newLot = await cutLot(owner, fabricId, masterId, "Polo", "LOT-NEXT");
    expect((await owner.send("put", `/api/v1/seasons/${next.id}/rates`, { articleId: newLot.articleId, rate: 5 })).status).toBe(200);
    expect(await labour(lotId)).toBe("168.00");
    expect(await labour(newLot.lotId)).toBe("420.00");
    const oldSheet = (await owner.get(`/api/v1/seasons/${id}/cutting-pay/${masterId}`)).body.data;
    const newSheet = (await owner.get(`/api/v1/seasons/${next.id}/cutting-pay/${masterId}`)).body.data;
    expect(oldSheet.totals).toMatchObject({ cut: 168, earned: "420.00" });
    expect(newSheet.totals).toMatchObject({ cut: 84, earned: "0.00" });
    await post(owner, "/api/v1/payments/entries", { karigarId: masterId, type: "EXPENSE", amount: 25, entryDate: today });
    const oldAccount = (await owner.get(`/api/v1/payments/people/${masterId}?from=${daysAgo(30)}&to=${today}&seasonId=${id}`)).body.data;
    const newAccount = (await owner.get(`/api/v1/payments/people/${masterId}?from=${today}&to=${today}&seasonId=${next.id}`)).body.data;
    expect(oldAccount.period).toMatchObject({ opening: "-500.00", change: "70.00", balance: "-430.00" });
    expect(newAccount.period).toMatchObject({ opening: "-430.00", change: "-25.00", balance: "-455.00" });
  });
  it("shows the sheet: per item C and S pieces, rate, amount, kharcha, opening and what remains", async () => {
    const { owner, id, masterId, articleId, teeArticleId, lotId, teeLotId, rate } = await season();
    const url = `/api/v1/seasons/${id}/cutting-pay/${masterId}`;
    const before = (await owner.get(url)).body.data;

    expect(
      before.lines.map((line: { item: string; cut: number; stitched: number; rate: null }) => [
        line.item,
        line.cut,
        line.stitched,
        line.rate,
      ]),
    ).toEqual([
      ["Polo", 84, 84, null],
      ["Tee", 84, 0, null],
    ]);
    expect(before.missingRates).toEqual(["Polo", "Tee"]);
    // No rate yet: the lot's cutting labour waits.
    expect(await labour(lotId)).toBe("0");

    expect((await rate(articleId, 2)).status).toBe(200);
    expect((await rate(teeArticleId, 3)).status).toBe(200);

    const sheet = (await owner.get(url)).body.data;

    expect(sheet.lines.map((line: { amount: string; pending: number }) => [line.amount, line.pending])).toEqual([
      ["168.00", 0],
      ["0.00", 84],
    ]);
    // Opening −500 (advance before the season) + earned 168 − kharcha 350 = −682.
    expect(sheet.totals).toMatchObject({
      cut: 168,
      stitched: 84,
      pending: 84,
      earned: "168.00",
      opening: "-500.00",
      kharcha: "350.00",
      other: "0.00",
      net: "-682.00",
    });
    expect(sheet.entries).toHaveLength(2);
    // Each entry says whether it is kharcha; the taken ones add up to the kharcha total.
    expect(sheet.entries.map((entry: { kind: string; taken: boolean }) => [entry.kind, entry.taken])).toEqual([
      ["ADVANCE", true],
      ["EXPENSE", true],
    ]);
    // The lot cost is the season rate × pieces cut.
    expect([await labour(lotId), await labour(teeLotId)]).toEqual(["168.00", "252.00"]);

    // A new rate re-prices the item's cuttings in the season.
    expect((await rate(articleId, 2.5)).status).toBe(200);
    expect(await labour(lotId)).toBe("210.00");
    expect((await owner.get(url)).body.data.totals.earned).toBe("210.00");

    const list = (await owner.get(`/api/v1/seasons/${id}/cutting-pay`)).body.data.masters;

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ karigar: { name: "Cutter" }, settled: false, items: 2, missingRates: [] });

    const csv = await owner.get(`${url}/export`);

    expect(csv.status).toBe(200);
    expect(csv.text).toContain("C Pics");
    expect(csv.text).toContain("Polo");
  });

  it("settles into the ledger when the season ends, and takes it back when the Owner reopens it", async () => {
    const { owner, id, masterId, articleId, teeArticleId, rate } = await season();
    const end = (body: object) => owner.send("post", `/api/v1/seasons/${id}/end`, body);

    expect((await end({})).body.error.message).toBe("Set the cutting rate first for: Polo (Cutter), Tee (Cutter).");
    await rate(articleId, 2);
    await rate(teeArticleId, 3);

    const unstitched = await end({});

    expect(unstitched.status).toBe(409);
    expect(unstitched.body.error.message).toContain("not stitched yet: Cutter 84");

    expect((await end({ payAtCut: true })).status).toBe(200);

    const settled = (await owner.get(`/api/v1/seasons/${id}/cutting-pay/${masterId}`)).body.data;

    // Polo 84 × 2 + Tee 84 × 3 (paid at the cut count) = 420; −500 + 420 − 350 = −430.
    expect(settled).toMatchObject({ settled: true, paidAtCut: 84 });
    expect(settled.totals).toMatchObject({ earned: "420.00", net: "-430.00" });

    const ledger = async () =>
      (await sql("SELECT type, amount::text AS amount FROM karigar_ledger WHERE source_type = 'SEASON' ORDER BY seq"))
        .rows as { type: string; amount: string }[];

    expect(await ledger()).toEqual([{ type: "EARNING", amount: "420.00" }]);
    expect((await rate(articleId, 9)).status).toBe(409);

    // Only the Owner reopens, with a reason.
    await createUser({ email: "staff@garment.test", role: "STAFF" });
    const staff = await loggedInClient("staff@garment.test");

    expect((await staff.send("post", `/api/v1/seasons/${id}/reopen`, { reason: "Wrong rate" })).status).toBe(403);
    expect((await owner.send("post", `/api/v1/seasons/${id}/reopen`, { reason: "" })).status).toBe(400);
    expect((await owner.send("post", `/api/v1/seasons/${id}/reopen`, { reason: "Wrong rate" })).status).toBe(200);
    expect(await ledger()).toEqual([
      { type: "EARNING", amount: "420.00" },
      { type: "EARNING_REVERSAL", amount: "-420.00" },
    ]);
    expect((await owner.get(`/api/v1/seasons/${id}/cutting-pay/${masterId}`)).body.data.settled).toBe(false);

    // Ends again with the fixed rate.
    await rate(articleId, 2.5);
    expect((await end({ payAtCut: true })).status).toBe(200);
    expect((await ledger()).at(-1)).toEqual({ type: "EARNING", amount: "462.00" });
  });

  it("sums the season up: its figures and every lot worked in it; money only for those who may see it", async () => {
    const { owner, id, articleId, teeArticleId, rate } = await season();

    await rate(articleId, 2);
    await rate(teeArticleId, 3);

    const live = (await owner.get(`/api/v1/seasons/${id}/summary`)).body.data;

    expect(live.figures).toMatchObject({ cut: 168, stitched: 81, openLots: 2, cuttingPay: 0 });
    expect(live.figures.cost).toBeGreaterThan(0);
    expect(
      live.lots.map((lot: { lotNumber: string; cut: number; stitched: number; carriedIn: boolean }) => [
        lot.lotNumber,
        lot.cut,
        lot.stitched,
        lot.carriedIn,
      ]),
    ).toEqual([
      ["LOT-1", 84, 81, false],
      ["LOT-2", 84, 0, false],
    ]);

    // Area by area, agreeing with the figures, and every ledger row adds up.
    type Rows = Record<string, number>[];
    const sum = (rows: Rows, key: string) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
    const { sections } = live;

    expect(sum(sections.cutting.byItem, "pieces")).toBe(168);
    expect(sum(sections.cutting.byMaster, "pieces")).toBe(168);
    expect(sum(sections.stitching, "good")).toBe(81);
    expect(sum(sections.purchases, "quantity")).toBe(live.figures.fabricBought);
    expect(sum(sections.fabric, "closing")).toBeCloseTo(live.figures.fabricLeft, 3);
    // Per unit, agreeing with the fabric sections unit by unit (kg and metres never added together).
    for (const line of live.figures.fabric as { unit: string; bought: number; used: number; left: number }[]) {
      const ofUnit = (rows: Rows) => (rows as (Record<string, number> & { unit: unknown })[]).filter((row) => row.unit === (line.unit === "METER" ? "m" : "kg"));

      expect(sum(ofUnit(sections.purchases), "quantity")).toBeCloseTo(line.bought, 3);
      expect(sum(ofUnit(sections.fabric), "toCutting")).toBeCloseTo(line.used, 3);
      expect(sum(ofUnit(sections.fabric), "closing")).toBeCloseTo(line.left, 3);
    }
    expect(live.figures.fabric.map((line: { unit: string }) => line.unit)).toEqual(["KG"]);
    expect(sum(sections.costs, "amount")).toBeCloseTo(live.figures.cost, 2);
    expect(sections.quality.received).toBe(sum(sections.stitching, "received"));
    for (const row of sections.fabric as Rows) {
      expect(row.opening! + row.bought! - row.toCutting! + row.other!).toBeCloseTo(row.closing!, 3);
    }
    for (const row of sections.payments as Rows) {
      expect(row.opening! + row.earned! - row.paid! + row.other!).toBeCloseTo(row.closing!, 2);
    }

    await post(owner, `/api/v1/seasons/${id}/end`, { payAtCut: true }, 200);

    // Ended: the saved figures; both lots are still open, so they carry on into the next season.
    const ended = (await owner.get(`/api/v1/seasons/${id}/summary`)).body.data;

    expect(ended.figures).toMatchObject({ cut: 168, cuttingPay: 420 });
    expect(ended.season.figures).toEqual(ended.figures);
    expect(ended.lots.every((lot: { carriesOn: boolean }) => lot.carriesOn)).toBe(true);

    // Seasons ended before fabric was saved per unit get it worked out again, matching what was saved.
    await sql(`UPDATE seasons SET closing = closing - 'fabric' WHERE id = '${id}'`);
    const legacy = (await owner.get(`/api/v1/seasons/${id}/summary`)).body.data;

    expect(legacy.figures.fabric).toEqual(ended.figures.fabric);
    expect((await owner.get("/api/v1/seasons")).body.data.seasons[0].figures.fabric).toEqual(ended.figures.fabric);

    // A store keeper sees the work but not the money.
    await createUser({ email: "store@garment.test", role: "STORE_KEEPER" });
    const store = await loggedInClient("store@garment.test");
    const seen = (await store.get(`/api/v1/seasons/${id}/summary`)).body.data;

    expect(seen.figures).toMatchObject({ cut: 168, cost: null, cuttingPay: null, payable: null });
    expect(seen.sections).toMatchObject({ payments: null, costs: null });
    expect(seen.sections.purchases.every((row: { amount: unknown }) => row.amount === null)).toBe(true);
    expect((await store.get("/api/v1/seasons")).body.data.seasons[0].figures.cost).toBeNull();
    expect((await store.get(`/api/v1/seasons/${id}/close-check`)).body.data.cuttingPay[0].earned).toBeNull();
  });

  it("refuses bad rates and people who may not see pay", async () => {
    const { owner, id, masterId, articleId, rate } = await season();

    expect((await rate(articleId, -1)).status).toBe(400);
    expect((await rate(articleId, 1.234)).status).toBe(400);
    expect((await owner.send("put", `/api/v1/seasons/${id}/rates`, { articleId: "nope", rate: 1 })).status).toBe(400);
    expect((await owner.get(`/api/v1/seasons/not-a-uuid/cutting-pay`)).status).toBe(400);

    await createUser({ email: "viewer@garment.test", role: "VIEWER" });
    const viewer = await loggedInClient("viewer@garment.test");

    expect((await viewer.get(`/api/v1/seasons/${id}/cutting-pay/${masterId}`)).status).toBe(403);
    expect((await viewer.send("put", `/api/v1/seasons/${id}/rates`, { articleId, rate: 1 })).status).toBe(403);
  });
});
