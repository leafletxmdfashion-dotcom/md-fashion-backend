import { beforeEach, describe, expect, it } from "vitest";

import { karigar, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

/** Sum of every lot cost in paisa: exact. */
async function costs(): Promise<number> {
  const rows = await sql("SELECT COALESCE(round(sum(amount) * 100), 0)::bigint AS paisa FROM lot_costs");

  return Number(rows.rows[0].paisa);
}

function make(client: TestClient, body: object) {
  return client.send("post", "/api/v1/wastage/entries", {
    entryDate: today,
    operation: "Full stitching",
    rate: 8,
    lines: [
      { article: { name: "Baba set", code: null }, sizeLabel: "20", quantity: 10 },
      { article: { name: "Baba set", code: null }, sizeLabel: "22", quantity: 6 },
    ],
    ...body,
  });
}

/** Posts one item made from wastage and returns its entry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are checked by the assertions
async function makeOne(client: TestClient, body: object): Promise<any> {
  const res = await make(client, body);

  expect(res.status, JSON.stringify(res.body)).toBe(201);

  return res.body.data.entries[0];
}

describe("items made from wastage", () => {
  it("saves a separate stitching rate for each item in one entry", async () => {
    const { owner, teamId } = await stitchedLot();
    const res = await owner.send("post", "/api/v1/wastage/entries", {
      entryDate: today,
      operation: "Full stitching",
      teamId,
      items: [
        {
          article: { name: "Baba set", code: null },
          rate: 12.5,
          sizes: [
            { sizeLabel: "20", quantity: 10 },
            { sizeLabel: "22", quantity: 6 },
          ],
        },
        { article: { name: "Kattu", code: null }, rate: 8, sizes: [{ sizeLabel: "M", quantity: 5 }] },
      ],
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.entries.map((entry: { issue: { rate: string } }) => entry.issue.rate)).toEqual([
      "12.50",
      "8.00",
    ]);

    for (const entry of res.body.data.entries) {
      const issue = (await owner.get(`/api/v1/stitching/issues/${entry.issue.id}`)).body.data.issue;
      await post(owner, `/api/v1/stitching/issues/${entry.issue.id}/receipts`, {
        receiptDate: today,
        lines: issue.lines.map((line: { id: string; quantity: number }) => ({
          issueLineId: line.id,
          good: line.quantity,
          rework: 0,
          reject: 0,
        })),
      });
    }
    const totals = await Promise.all(
      res.body.data.entries.map(
        async (entry: { lot: { id: string } }) =>
          (await owner.get(`/api/v1/costing/lots/${entry.lot.id}`)).body.data.lot.total as string,
      ),
    );
    expect(totals).toEqual(["200.00", "40.00"]);
  });

  it("rejects repeated resolved items and leaves no entries", async () => {
    const { owner, teamId } = await stitchedLot();
    const res = await owner.send("post", "/api/v1/wastage/entries", {
      entryDate: today,
      operation: "Full stitching",
      teamId,
      items: [
        { article: { name: "Baba set", code: null }, rate: null, sizes: [{ sizeLabel: "20", quantity: 10 }] },
        { article: { name: "baba SET", code: null }, rate: 0, sizes: [{ sizeLabel: "22", quantity: 5 }] },
      ],
    });
    expect(res.status).toBe(400);
    expect((await sql("SELECT count(*)::int AS n FROM wastage_entries")).rows[0].n).toBe(0);
  });

  it("keeps pending and zero rates distinct and rejects mixed request formats", async () => {
    const { owner, teamId } = await stitchedLot();
    const body = {
      entryDate: today,
      operation: "Full stitching",
      teamId,
      items: [
        { article: { name: "Pending item", code: null }, rate: null, sizes: [{ sizeLabel: "M", quantity: 2 }] },
        { article: { name: "Free item", code: null }, rate: 0, sizes: [{ sizeLabel: "M", quantity: 3 }] },
      ],
    };
    const mixed = await owner.send("post", "/api/v1/wastage/entries", { ...body, rate: 5, lines: [] });
    expect(mixed.status).toBe(400);
    const made = await owner.send("post", "/api/v1/wastage/entries", body);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data.entries.map((entry: { issue: { rate: string | null; ratePending: boolean } }) => entry.issue))
      .toEqual([expect.objectContaining({ rate: null, ratePending: true }), expect.objectContaining({ rate: "0.00", ratePending: false })]);
  });

  it("lists several items in one form: each its own lot, issued to the team, no fabric and no cost", async () => {
    const { owner, teamId } = await stitchedLot();
    const before = await costs();

    const res = await make(owner, {
      teamId,
      lines: [
        { article: { name: "Baba set", code: null }, sizeLabel: "20", quantity: 10 },
        { article: { name: "Kattu", code: null }, sizeLabel: "M", quantity: 5 },
        // Same item as the first row, typed differently: joins its lot.
        { article: { name: "baba SET", code: null }, sizeLabel: "22", quantity: 6 },
      ],
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const [baba, kattu] = res.body.data.entries;

    expect(res.body.data.entries).toHaveLength(2);
    expect(baba).toMatchObject({
      code: "WU-0001",
      status: "POSTED",
      lot: { lotNumber: "W-0001" },
      article: { name: "Baba set" },
      pieces: 16,
      issue: { teamName: "Team Ram", operation: "Full stitching", rate: "8.00", ratePending: false },
      progress: { received: 0, good: 0, packed: 0 },
      reversible: true,
      lines: [
        { size: "20", quantity: 10 },
        { size: "22", quantity: 6 },
      ],
    });
    expect(baba).not.toHaveProperty("fabric");
    expect(baba).not.toHaveProperty("kgUsed");
    expect(kattu).toMatchObject({
      code: "WU-0002",
      lot: { lotNumber: "W-0002" },
      article: { name: "Kattu" },
      pieces: 5,
    });

    // Wastage is not weighed or costed: nothing moves between lots.
    expect(await costs()).toBe(before);

    const lot = (await owner.get(`/api/v1/production-lots/${baba.lot.id}`)).body.data.lot;

    expect(lot).toMatchObject({ lotNumber: "W-0001", fabric: null, source: "WASTAGE" });

    const balance = (await owner.get(`/api/v1/stitching/lots/${baba.lot.id}/balance`)).body.data;

    expect(balance.totals).toMatchObject({ cut: 16, unissued: 0, issued: 16, wip: 16 });

    // The Costing page lists the new lots too, with no fabric.
    const costing = (await owner.get("/api/v1/costing/lots?search=W-000")).body.data;

    expect(costing.lots.map((row: { lotNumber: string }) => row.lotNumber).sort()).toEqual(["W-0001", "W-0002"]);
    expect(costing.lots[0].fabricName).toBeNull();

    const events = await sql("SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'WASTAGE_ENTRY_POSTED'");

    expect(events.rows[0].n).toBe(2);
  });

  it("goes on like any lot, and its pieces join the item's existing sizes in the godown", async () => {
    const { owner, teamId } = await stitchedLot();
    // Polo already has size M from LOT-1; "m" here is the same size.
    const entry = await makeOne(owner, {
      teamId,
      lines: [
        { article: { name: "Polo", code: null }, sizeLabel: "m", quantity: 10 },
        { article: { name: "Polo", code: null }, sizeLabel: "XXL", quantity: 6 },
      ],
    });

    expect(entry.lines).toEqual([
      { size: "M", quantity: 10 },
      { size: "XXL", quantity: 6 },
    ]);

    const issue = (await owner.get(`/api/v1/stitching/issues/${entry.issue.id}`)).body.data.issue as {
      lines: { id: string; sizeLabel: string }[];
    };
    const line = (size: string) => issue.lines.find((item) => item.sizeLabel === size)!.id;

    await post(owner, `/api/v1/stitching/issues/${entry.issue.id}/receipts`, {
      receiptDate: today,
      lines: [
        { issueLineId: line("M"), good: 9, rework: 0, reject: 1, rejectReason: "Hole or tear" },
        { issueLineId: line("XXL"), good: 6, rework: 0, reject: 0 },
      ],
    });

    const packer = await karigar(owner, "Puja", "PACKING_STAFF");

    await post(owner, "/api/v1/packing/entries", {
      lotId: entry.lot.id,
      packerId: packer,
      rate: 1,
      packDate: today,
      lines: [
        { sizeLabel: "M", quantity: 9 },
        { sizeLabel: "XXL", quantity: 6 },
      ],
    });

    const item = (await owner.get("/api/v1/godown/stock?search=Polo")).body.data.items[0];

    expect(item.sizes.map((size: { size: string }) => size.size)).toEqual(["M", "XXL"]);
    expect(item).toMatchObject({ packed: 15, balance: 15 });

    const shown = (await owner.get(`/api/v1/wastage/entries/${entry.id}`)).body.data.entry;

    expect(shown).toMatchObject({ progress: { received: 16, good: 15, packed: 15 }, reversible: false });

    // Its cost is the work done on it: stitching (15 × 8) + packing (15 × 1).
    const sheet = (await owner.get(`/api/v1/costing/lots/${entry.lot.id}`)).body.data.lot;

    expect(sheet.total).toBe("135.00");
    expect(sheet.groups.find((group: { key: string }) => group.key === "FABRIC").amount).toBe("0.00");
    expect(sheet.pieces).toEqual({ cut: 16, good: 15, packed: 15 });

    // Received: the entry can no longer be undone.
    const reverse = await owner.send("post", `/api/v1/wastage/entries/${entry.id}/reverse`, { reason: "Wrong item" });

    expect(reverse.status).toBe(409);
    expect(reverse.body.error.message).toMatch(/received/);
  });

  it("reverses until received: issue and lot cancelled, audited", async () => {
    const { owner, teamId } = await stitchedLot();
    const entry = await makeOne(owner, { teamId });

    // Its pieces cannot be returned from Stitching alone, nor its lot cancelled there.
    const issueReverse = await owner.send("post", `/api/v1/stitching/issues/${entry.issue.id}/reverse`, {
      reason: "Wrong team",
    });

    expect(issueReverse.status).toBe(409);
    expect(issueReverse.body.error.message).toMatch(/Delete WU-0001 on the Made from wastage tab/);
    expect((await owner.send("patch", `/api/v1/production-lots/${entry.lot.id}`, { status: "CANCELLED" })).status).toBe(
      409,
    );

    const reversed = await owner.send("post", `/api/v1/wastage/entries/${entry.id}/reverse`, { reason: "Wrong item" });

    expect(reversed.status, JSON.stringify(reversed.body)).toBe(200);
    expect(reversed.body.data.entry).toMatchObject({
      status: "REVERSED",
      lot: { status: "CANCELLED" },
      reversible: false,
      reversal: { reason: "Wrong item" },
    });

    const issue = (await owner.get(`/api/v1/stitching/issues/${entry.issue.id}`)).body.data.issue;

    expect(issue.status).toBe("REVERSED");
    expect((await owner.send("post", `/api/v1/wastage/entries/${entry.id}/reverse`, { reason: "Again" })).status).toBe(
      409,
    );

    const events = await sql(
      "SELECT event_type FROM audit_events WHERE event_type LIKE 'WASTAGE_%' ORDER BY created_at",
    );

    expect(events.rows.map((row: { event_type: string }) => row.event_type)).toEqual([
      "WASTAGE_ENTRY_POSTED",
      "WASTAGE_ENTRY_REVERSED",
    ]);

    // Reversed entries leave the pieces total.
    expect((await owner.get("/api/v1/wastage/entries")).body.data).toMatchObject({ total: 1, pieces: 0, items: 0 });
  });

  it("never cuts into a wastage lot number, and lists wastage lots apart from cut lots", async () => {
    const { owner, fabricId, teamId, masterId } = await stitchedLot();

    await makeOne(owner, {
      teamId,
      rate: null,
      lines: [{ article: { name: "Baba set", code: null }, sizeLabel: "M", quantity: 4 }],
    });

    const cut = await owner.send("post", "/api/v1/production-lots", {
      lotNumber: "w-0001",
      article: { name: "Baba set" },
      fabricId,
      productionDate: today,
      targetQuantity: null,
      cutting: {
        cuttingMasterId: masterId,
        cuttingDate: today,
        marker: { measuredPalaKg: "2.130", weightSource: "MEASURED", repetitionsPerLayer: 1 },
        sizes: [{ label: "M", piecesPerPala: 1 }],
        colours: [{ name: "Black", rolls: [{ issuedKg: "5" }] }],
      },
    });

    expect(cut.status).toBe(400);
    expect(cut.body.error.details.lotNumber[0]).toMatch(/made from wastage/);

    const lots = (await owner.get("/api/v1/production-lots")).body.data.lots as { lotNumber: string }[];

    expect(lots.map((lot) => lot.lotNumber)).toEqual(["LOT-1"]);

    const list = (await owner.get("/api/v1/wastage/entries?search=baba")).body.data;

    expect(list).toMatchObject({ total: 1, pieces: 4, items: 1 });
    expect(list.entries[0].issue.ratePending).toBe(true);
    expect((await owner.get("/api/v1/wastage/entries?search=WU-1")).body.data.total).toBe(1);
    expect((await owner.get("/api/v1/wastage/entries?search=team ram")).body.data.total).toBe(1);
    expect((await owner.get("/api/v1/wastage/entries?status=REVERSED")).body.data.total).toBe(0);
  });

  it("checks the form: item and size once, one team or karigar, whole pieces, a real item", async () => {
    const { owner, teamId, ram } = await stitchedLot();

    const twice = await make(owner, {
      teamId,
      lines: [
        { article: { name: "Baba set", code: null }, sizeLabel: "M", quantity: 1 },
        { article: { name: "Baba set", code: null }, sizeLabel: "m", quantity: 2 },
      ],
    });

    expect(twice.status).toBe(400);
    expect(twice.body.error.details["lines.1.sizeLabel"]).toEqual(["Listed twice."]);

    // Polo already spells it "M": "m" and "M" are one size even when typed apart.
    const spelled = await make(owner, {
      teamId,
      lines: [
        { article: { name: "Polo", code: null }, sizeLabel: "M", quantity: 1 },
        { article: { name: "polo", code: null }, sizeLabel: "m", quantity: 2 },
      ],
    });

    expect(spelled.status).toBe(400);
    expect(spelled.body.error.details["lines.1.sizeLabel"]).toEqual(["Listed twice."]);

    const both = await make(owner, { teamId, karigarId: ram });

    expect(both.status).toBe(400);
    expect(both.body.error.details.teamId).toBeDefined();
    expect((await make(owner, {})).status).toBe(400);
    expect((await make(owner, { teamId, lines: [] })).status).toBe(400);
    expect(
      (
        await make(owner, {
          teamId,
          lines: [{ article: { name: "Baba set", code: null }, sizeLabel: "M", quantity: 1.5 }],
        })
      ).status,
    ).toBe(400);

    const unknown = await make(owner, {
      teamId,
      lines: [{ article: { id: "00000000-0000-4000-8000-000000000000" }, sizeLabel: "M", quantity: 1 }],
    });

    expect(unknown.status).toBe(400);
    expect(unknown.body.error.details["lines.0.article"]).toBeDefined();
    // Nothing half-posted by the refusals above.
    expect((await owner.get("/api/v1/wastage/entries")).body.data.total).toBe(0);
    // One karigar alone is fine.
    expect((await make(owner, { karigarId: ram })).status).toBe(201);
  });

  it("lets stitching staff make items, hides rates without costing.view, and keeps reversal for those allowed", async () => {
    const { owner, teamId } = await stitchedLot();

    await createUser({ email: "manager@garment.test", role: "MANAGER" });
    await createUser({ email: "viewer@garment.test", role: "VIEWER" });

    const manager = await loggedInClient("manager@garment.test");
    const viewer = await loggedInClient("viewer@garment.test");

    expect((await make(viewer, { teamId })).status).toBe(403);

    const made = await make(manager, { teamId });

    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data.entries[0].issue.rate).toBeNull();
    expect(
      (
        await manager.send("post", `/api/v1/wastage/entries/${made.body.data.entries[0].id}/reverse`, {
          reason: "Oops",
        })
      ).status,
    ).toBe(403);
    expect((await owner.get("/api/v1/wastage/entries")).body.data.entries[0].issue.rate).not.toBeNull();
  });
});
