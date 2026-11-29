import { beforeEach, describe, expect, it } from "vitest";

import { karigar, packingTeam, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

interface StockItem {
  article: { id: string; name: string };
  sizes: { size: string; in: number; out: number; balance: number }[];
  lots: number;
  packed: number;
  imported: number;
  dispatched: number;
  balance: number;
}

/** Polo from LOT-1 packed into the godown: S 20, M 40, L 21. */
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

async function item(client: TestClient, name: string): Promise<StockItem> {
  const items = (await client.get(`/api/v1/godown/stock?search=${encodeURIComponent(name)}`)).body.data
    .items as StockItem[];

  return items.find((row) => row.article.name === name)!;
}

const bill = (articleId: string) => ({
  importDate: today,
  vendor: "Sharma Hosiery",
  billNo: "B-771",
  notes: null,
  lines: [
    // An item the factory also makes, and a new one bought ready-made.
    { article: { id: articleId }, sizeLabel: "M", quantity: 30, rate: 185.5 },
    { article: { name: "Football Set", code: null }, sizeLabel: "XL", quantity: 12, rate: 650 },
    { article: { name: "Football Set", code: null }, sizeLabel: "2XL", quantity: 7, rate: 650.25 },
  ],
});

describe("vendor imports", () => {
  it("puts bought items into the same godown stock, with the bill's exact amount", async () => {
    const { owner, articleId } = await setup();
    const res = await owner.send("post", "/api/v1/godown/imports", bill(articleId));

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.import).toMatchObject({
      code: "IM-0001",
      status: "POSTED",
      vendor: "Sharma Hosiery",
      billNo: "B-771",
      pieces: 49,
      items: 2,
      // 30 × 185.50 + 12 × 650 + 7 × 650.25
      amount: "17916.75",
      lines: [
        { article: { name: "Polo" }, sizeLabel: "M", quantity: 30, rate: "185.50", amount: "5565.00" },
        { article: { name: "Football Set" }, sizeLabel: "XL", quantity: 12, rate: "650.00", amount: "7800.00" },
        { article: { name: "Football Set" }, sizeLabel: "2XL", quantity: 7, rate: "650.25", amount: "4551.75" },
      ],
    });

    // Polo: made and bought in one row; the new item has stock and no lots.
    expect(await item(owner, "Polo")).toMatchObject({ lots: 1, packed: 81, imported: 30, balance: 111 });
    expect((await item(owner, "Polo")).sizes.find((size) => size.size === "M")).toMatchObject({
      size: "M",
      in: 70,
      out: 0,
      balance: 70,
    });
    expect(await item(owner, "Football Set")).toMatchObject({ lots: 0, packed: 0, imported: 19, balance: 19 });

    const moves = (await owner.get("/api/v1/godown/movements?search=sharma")).body.data;

    expect(moves.total).toBe(3);
    expect(moves.movements[0]).toMatchObject({
      type: "IMPORT_IN",
      direction: "IN",
      reference: "IM-0001 · Sharma Hosiery",
    });

    const list = (await owner.get("/api/v1/godown/imports?search=football")).body.data;

    expect(list).toMatchObject({ total: 1, summary: { pieces: 49, amount: "17916.75", vendors: 1 } });
    expect((await owner.get("/api/v1/godown/imports?search=IM-1")).body.data.total).toBe(1);
    expect((await owner.get("/api/v1/godown/imports/vendors")).body.data.vendors).toEqual(["Sharma Hosiery"]);

    // The godown's monthly in-count includes imports.
    expect((await owner.get("/api/v1/godown/stock")).body.data.summary).toMatchObject({
      pieces: 130,
      inThisMonth: 130,
    });
  });

  it("goes out by dispatch, and cannot be reversed while its pieces are out", async () => {
    const { owner, articleId } = await setup();
    const created = (await post(owner, "/api/v1/godown/imports", bill(articleId))).import as { id: string };
    const football = (await item(owner, "Football Set")).article.id;

    const dispatch = (
      await post(owner, "/api/v1/godown/dispatches", {
        dispatchDate: today,
        party: "City Mart",
        challan: null,
        lines: [{ articleId: football, sizeLabel: "XL", quantity: 5 }],
      })
    ).dispatch as { id: string };

    const blocked = await owner.send("post", `/api/v1/godown/imports/${created.id}/reverse`, { reason: "Wrong bill" });

    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toMatch(/Football Set XL \(7 pieces left of 12\)/);

    await post(owner, `/api/v1/godown/dispatches/${dispatch.id}/reverse`, { reason: "Returned" }, 200);

    const reversed = await owner.send("post", `/api/v1/godown/imports/${created.id}/reverse`, { reason: "Wrong bill" });

    expect(reversed.status, JSON.stringify(reversed.body)).toBe(200);
    expect(reversed.body.data.import).toMatchObject({ status: "REVERSED", reversal: { reason: "Wrong bill" } });
    expect(await item(owner, "Polo")).toMatchObject({ imported: 0, balance: 81 });
    expect(await item(owner, "Football Set")).toMatchObject({ imported: 0, balance: 0 });
    expect((await owner.send("post", `/api/v1/godown/imports/${created.id}/reverse`, { reason: "Again" })).status).toBe(
      409,
    );
    // Reversed bills leave the totals.
    expect((await owner.get("/api/v1/godown/imports")).body.data.summary).toMatchObject({
      pieces: 0,
      amount: "0.00",
    });

    const events = await sql(
      "SELECT event_type FROM audit_events WHERE event_type LIKE 'IMPORT_%' ORDER BY created_at",
    );

    expect(events.rows.map((row: { event_type: string }) => row.event_type)).toEqual([
      "IMPORT_POSTED",
      "IMPORT_REVERSED",
    ]);
  });

  it("checks the bill: one line per item and size, sensible rates and pieces", async () => {
    const { owner, articleId } = await setup();
    const send = (lines: object[]) => owner.send("post", "/api/v1/godown/imports", { ...bill(articleId), lines });

    const twice = await send([
      { article: { name: "Football Set", code: null }, sizeLabel: "XL", quantity: 1, rate: 1 },
      { article: { name: "football  set", code: null }, sizeLabel: "xl", quantity: 1, rate: 1 },
    ]);

    expect(twice.status).toBe(400);
    expect(twice.body.error.details["lines.1.sizeLabel"]).toEqual(["Listed twice."]);

    // The same item picked by id and by name is still the same line.
    const mixed = await send([
      { article: { id: articleId }, sizeLabel: "M", quantity: 1, rate: 1 },
      { article: { name: "POLO", code: null }, sizeLabel: "M", quantity: 1, rate: 1 },
    ]);

    expect(mixed.status).toBe(400);
    expect(mixed.body.error.details["lines.1.sizeLabel"]).toEqual(["Listed twice."]);
    expect((await send([{ article: { id: articleId }, sizeLabel: "M", quantity: 1, rate: -1 }])).status).toBe(400);
    expect((await send([{ article: { id: articleId }, sizeLabel: "M", quantity: 1, rate: 1.555 }])).status).toBe(400);
    expect((await send([{ article: { id: articleId }, sizeLabel: "M", quantity: 0, rate: 1 }])).status).toBe(400);
    expect((await send([])).status).toBe(400);
    const tooLarge = await send([{ article: { id: articleId }, sizeLabel: "M", quantity: 1_000_000, rate: 9_999_999 }]);
    expect(tooLarge.status).toBe(400);
    expect((await owner.send("post", "/api/v1/godown/imports", { ...bill(articleId), vendor: " " })).status).toBe(400);
    // Nothing was posted by any of them.
    expect((await sql("SELECT count(*)::int AS n FROM vendor_imports")).rows[0].n).toBe(0);
  });

  it("is recorded by the Owner and Admin; godown staff only look, and see no money without costing.view", async () => {
    const { owner, articleId } = await setup();

    await createUser({ email: "admin@garment.test", role: "ADMIN" });
    await createUser({ email: "godown@garment.test", role: "GODOWN_STAFF" });

    const admin = await loggedInClient("admin@garment.test");
    const godown = await loggedInClient("godown@garment.test");

    expect((await godown.send("post", "/api/v1/godown/imports", bill(articleId))).status).toBe(403);

    const made = await admin.send("post", "/api/v1/godown/imports", bill(articleId));

    expect(made.status, JSON.stringify(made.body)).toBe(201);

    const seen = (await godown.get(`/api/v1/godown/imports/${made.body.data.import.id}`)).body.data.import;

    expect(seen).toMatchObject({ code: "IM-0001", amount: null, pieces: 49 });
    expect(seen.lines[0]).toMatchObject({ rate: null, amount: null, quantity: 30 });
    expect((await godown.get("/api/v1/godown/imports")).body.data.summary.amount).toBeNull();
    expect(
      (await godown.send("post", `/api/v1/godown/imports/${made.body.data.import.id}/reverse`, { reason: "No" }))
        .status,
    ).toBe(403);
    expect((await owner.get("/api/v1/godown/imports")).body.data.imports[0].amount).toBe("17916.75");
  });

  it("tops up an item the factory makes: made + bought go out together in one dispatch, traced", async () => {
    const { owner, articleId } = await setup();
    const articlesBefore = (await sql("SELECT count(*)::int AS n FROM articles")).rows[0].n as number;

    // 40 M made and packed; a shop wants 90, so 50 more are bought. Typed as "polo" / "m", it is
    // still the existing Polo M: no new item, no look-alike size.
    const created = (
      await post(owner, "/api/v1/godown/imports", {
        importDate: today,
        vendor: "Sharma Hosiery",
        billNo: "B-900",
        notes: null,
        lines: [{ article: { name: "polo", code: null }, sizeLabel: "m", quantity: 50, rate: 200 }],
      })
    ).import as { id: string; code: string; lines: { article: { id: string }; sizeLabel: string }[] };

    expect(created.lines[0]).toMatchObject({ article: { id: articleId }, sizeLabel: "M" });
    expect((await sql("SELECT count(*)::int AS n FROM articles")).rows[0].n).toBe(articlesBefore);

    const polo = await item(owner, "Polo");

    expect(polo).toMatchObject({ packed: 81, imported: 50, balance: 131 });
    expect(polo.sizes.map((size) => [size.size, size.balance])).toEqual([
      ["S", 20],
      ["M", 90],
      ["L", 21],
    ]);

    // One dispatch of all 90 M: made and bought pieces leave together.
    await post(owner, "/api/v1/godown/dispatches", {
      dispatchDate: today,
      party: "City Mart",
      challan: null,
      lines: [{ articleId, sizeLabel: "M", quantity: 90 }],
    });

    expect((await item(owner, "Polo")).sizes.find((size) => size.size === "M")!.balance).toBe(0);

    // History: the item's ledger shows packed in, bought in (with vendor) and dispatched.
    const moves = (await owner.get(`/api/v1/godown/movements?articleId=${articleId}`)).body.data.movements as {
      type: string;
      sizeLabel: string;
      quantity: number;
      reference: string | null;
    }[];
    const m = moves.filter((move) => move.sizeLabel === "M");

    expect(m.map((move) => [move.type, move.quantity]).sort()).toEqual([
      ["DISPATCH", 90],
      ["IMPORT_IN", 50],
      ["PACKED_IN", 40],
    ]);
    expect(m.find((move) => move.type === "IMPORT_IN")!.reference).toBe(`${created.code} · Sharma Hosiery`);

    // The audit says what stock the bill joined.
    const audit = await sql("SELECT metadata FROM audit_events WHERE event_type = 'IMPORT_POSTED'");

    expect(audit.rows[0].metadata.lines).toEqual(["Polo M: 40 + 50 = 90"]);

    // Valued at cost: the bought pieces at their rate, averaged with the made ones.
    const value = (await owner.get("/api/v1/godown/stock?search=Polo")).body.data.items[0].value;

    expect(value).not.toBeNull();
  });

  it("follows an item merge", async () => {
    const { owner, articleId } = await setup();

    await post(owner, "/api/v1/godown/imports", bill(articleId));

    const football = (await item(owner, "Football Set")).article.id;

    await post(owner, "/api/v1/articles/merge", { targetId: articleId, sourceIds: [football] }, 200);

    const lines = await sql("SELECT DISTINCT a.name FROM vendor_import_lines l JOIN articles a ON a.id = l.article_id");

    expect(lines.rows).toEqual([{ name: "Polo" }]);
    expect(await item(owner, "Polo")).toMatchObject({ imported: 49, balance: 130 });
  });
});
