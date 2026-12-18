import { beforeEach, describe, expect, it } from "vitest";

import { cutLot, karigar, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

// Raw rows are untyped; each caller reads the columns it selected.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rows = async (query: string, params: unknown[] = []) => (await sql(query, params)).rows as Record<string, any>[];
const fabricLeft = async () => (await rows("SELECT balance::text AS balance FROM fabric_stock"))[0]!.balance as string;
const liveBatch = async () =>
  (await rows("SELECT id FROM cutting_batches WHERE status = 'FINALIZED' ORDER BY revision DESC"))[0]!.id as string;

/** The fixture's cutting form, with the Thaan weights to use: 2.13 kg a Pala, S1 M2 L1 a Pala. */
const draft = (masterId: string, black: string, blue = "15", extra: object = {}) => ({
  cuttingMasterId: masterId,
  cuttingDate: today,
  marker: { measuredPalaKg: "2.130", weightSource: "MEASURED", repetitionsPerLayer: 1 },
  sizes: [
    { label: "S", piecesPerPala: 1 },
    { label: "M", piecesPerPala: 2 },
    { label: "L", piecesPerPala: 1 },
  ],
  colours: [
    { name: "Black", rolls: [{ issuedKg: black }] },
    { name: "Blue", rolls: [{ issuedKg: blue }] },
  ],
  ...extra,
});

/** Owner, 100 kg of Jersey, a cutting master, and LOT-1 with a cutting still in draft. */
async function draftLot() {
  await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });

  const owner = await loggedInClient("owner@garment.test");
  const fabricId = (
    await post(owner, "/api/v1/fabrics/inwards", { fabricName: "Jersey", unit: "KG", inwardDate: today, quantity: 100, rate: 500 })
  ).inward.fabric.id as string;
  const masterId = await karigar(owner, "Cutter", "CUTTING_MASTER");
  const created = await post(owner, "/api/v1/production-lots", {
    lotNumber: "LOT-1",
    article: { name: "Polo" },
    fabricId,
    productionDate: today,
    targetQuantity: null,
    cutting: draft(masterId, "30.5"),
  });

  return { owner, fabricId, masterId, lotId: created.lot.id as string, batchId: created.batch.id as string };
}

const edit = (client: TestClient, id: string, body: object) => client.send("put", `/api/v1/cutting-batches/${id}`, body);
const listed = async (client: TestClient, query = "") =>
  ((await client.get(`/api/v1/cutting-batches${query}`)).body.data.batches as { id: string; status: string }[]).map(
    (batch) => [batch.id, batch.status],
  );

describe("deleting a cutting before it is finalized", () => {
  it("keeps a draft as a tombstone with nothing posted", async () => {
    const { owner, batchId } = await draftLot();
    const gone = await owner.send("delete", `/api/v1/cutting-batches/${batchId}`, {});

    expect(gone.status, JSON.stringify(gone.body)).toBe(200);

    const { batch } = (await owner.get(`/api/v1/cutting-batches/${batchId}`)).body.data;

    expect(batch).toMatchObject({ status: "DELETED", reversal: { by: "Olivia Owner" } });
    expect(await fabricLeft()).toBe("100.000");
    expect(await rows("SELECT 1 FROM fabric_movements WHERE type LIKE 'CUTTING%'")).toHaveLength(0);
    expect(await rows("SELECT 1 FROM karigar_ledger")).toHaveLength(0);
    // Out of the working list, in the Deleted view, and on its own timeline.
    expect(await listed(owner)).toEqual([]);
    expect(await listed(owner, "?deleted=true")).toEqual([[batchId, "DELETED"]]);
    expect(await rows("SELECT 1 FROM audit_events WHERE event_type = 'CUTTING_DRAFT_DELETED'")).toHaveLength(1);
    // Deleting it again changes nothing.
    expect((await owner.send("delete", `/api/v1/cutting-batches/${batchId}`, {})).status).toBe(409);
  });

  it("returns issued fabric to the store when an issued cutting is deleted", async () => {
    const { owner, batchId } = await draftLot();

    await post(owner, `/api/v1/cutting-batches/${batchId}/issue`, {});
    expect(await fabricLeft()).toBe("54.500");

    const impact = (await owner.get(`/api/v1/corrections/cutting-batch/${batchId}/impact`)).body.data;

    expect(impact).toMatchObject({ deletable: true, hardBlockers: [] });

    const gone = await owner.send("delete", `/api/v1/cutting-batches/${batchId}`, { reason: "Wrong fabric" });

    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect(await fabricLeft()).toBe("100.000");
    expect((await owner.get(`/api/v1/cutting-batches/${batchId}`)).body.data.batch).toMatchObject({
      status: "DELETED",
      reversal: { reason: "Wrong fabric" },
    });
    expect(await rows("SELECT 1 FROM lot_costs")).toHaveLength(0);
  });
});

describe("editing a finalized cutting", () => {
  it("replaces it under the same number and posts everything exactly once", async () => {
    const { owner, masterId, fabricId, batchId } = await draftLot();

    await post(owner, `/api/v1/cutting-batches/${batchId}/finalize`, {});
    expect(await fabricLeft()).toBe("54.500");

    // Black was 20 kg, not 30.5: 9 Pala (19.17 kg) instead of 14.
    const res = await edit(owner, batchId, draft(masterId, "20"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const next = res.body.data.batch;

    expect(next.id).not.toBe(batchId);
    expect(next).toMatchObject({ status: "FINALIZED", revision: 1, replacesId: batchId });
    expect(next.posted).toMatchObject({ acceptedPieces: 64, pala: 16 });
    expect(await fabricLeft()).toBe("65.000");

    const old = (await owner.get(`/api/v1/cutting-batches/${batchId}`)).body.data.batch;

    expect(old).toMatchObject({ status: "REVERSED", number: next.number, replacedById: next.id });
    // One current cutting under the number; the old revision is history, not a second row.
    expect(await listed(owner)).toEqual([[next.id, "FINALIZED"]]);
    expect(await listed(owner, "?deleted=true")).toEqual([]);

    // Fabric cost: 35 kg at Rs 500, once. The old posting is cancelled, not removed.
    const costs = await rows(
      "SELECT COALESCE(sum(amount), 0)::text AS amount, count(*)::int AS rows FROM lot_costs WHERE kind LIKE 'FABRIC_%'",
    );

    expect(costs[0]).toEqual({ amount: "17500.00", rows: 6 });
    expect((await rows("SELECT balance::text AS balance FROM fabric_stock WHERE fabric_id = $1", [fabricId]))[0]!.balance).toBe("65.000");

    // The timeline of either id tells the whole story.
    const history = (await owner.get(`/api/v1/history/cuttingBatch/${next.id}`)).body.data.events as { type: string }[];

    expect(history.map((event) => event.type)).toEqual(expect.arrayContaining(["CUTTING_EDITED", "CUTTING_FINALIZED"]));
  });

  it("changes notes in place, with stitching already on it", async () => {
    const { owner, masterId } = await stitchedLot();
    const id = await liveBatch();
    const res = await edit(owner, id, draft(masterId, "30.5", "15", { notes: "Second table" }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.batch).toMatchObject({ id, status: "FINALIZED", revision: 0, notes: "Second table" });
    expect(await rows("SELECT 1 FROM audit_events WHERE event_type = 'CUTTING_EDITED'")).toHaveLength(1);
  });

  it("keeps the pieces stitching holds when the corrected cutting still covers them", async () => {
    const { owner, masterId, issueId } = await stitchedLot();
    const id = await liveBatch();
    // Two more Pala of Black: 16 Pala → S16 M32 L16 Black, 92 pieces in all.
    const res = await edit(owner, id, draft(masterId, "34.76"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const next = res.body.data.batch;

    expect(next.posted.acceptedPieces).toBe(92);
    // The 84 already in stitching stay taken; only the 8 new ones wait.
    expect(next.outputs.reduce((sum: number, output: { available: number }) => sum + output.available, 0)).toBe(8);

    const held = await rows(`
      SELECT b.status, sum(a.quantity)::int AS pieces
      FROM stitching_issue_allocations a
      JOIN cutting_outputs o ON o.id = a.cutting_output_id JOIN cutting_batches b ON b.id = o.batch_id
      GROUP BY b.status`);

    expect(held).toEqual([{ status: "FINALIZED", pieces: 84 }]);
    expect((await owner.get(`/api/v1/stitching/issues/${issueId}`)).body.data.issue.status).toBe("POSTED");
    expect(await fabricLeft()).toBe("50.240");
  });

  it("refuses a change that leaves one size short, naming the size and the issue", async () => {
    await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });

    const owner = await loggedInClient("owner@garment.test");
    const fabricId = (
      await post(owner, "/api/v1/fabrics/inwards", { fabricName: "Jersey", unit: "KG", inwardDate: today, quantity: 100, rate: 500 })
    ).inward.fabric.id as string;
    const masterId = await karigar(owner, "Cutter", "CUTTING_MASTER");
    const ram = await karigar(owner, "Ram");
    const lot = await cutLot(owner, fabricId, masterId, "Polo", "LOT-1");

    // Only S goes to stitching: all 21 of it.
    await post(owner, "/api/v1/stitching/issues", {
      lotId: lot.lotId,
      operation: "Full stitching",
      rate: 10,
      issueDate: today,
      teams: [{ karigarId: ram, lines: [{ sizeLabel: "S", quantity: 21 }] }],
    });

    const id = await liveBatch();
    const before = await rows("SELECT count(*)::int AS n FROM cutting_movements");
    // One Pala less of Blue: S would be 20, but 21 are with Ram.
    const res = await edit(owner, id, draft(masterId, "30.5", "12.78"));

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("BLOCKED");
    expect(res.body.error.message).toMatch(/Blue S/);
    expect(res.body.error.message).not.toMatch(/Blue M|Black/);
    expect(JSON.stringify(res.body.error)).toContain("stitching-issue");
    // Nothing moved.
    expect(await liveBatch()).toBe(id);
    expect(await rows("SELECT count(*)::int AS n FROM cutting_movements")).toEqual(before);
    expect(await fabricLeft()).toBe("54.500");
  });

  it("leaves the old cutting untouched when the corrected one cannot post", async () => {
    const { owner, masterId, batchId } = await draftLot();

    await post(owner, `/api/v1/cutting-batches/${batchId}/finalize`, {});

    const before = await rows("SELECT (SELECT count(*) FROM cutting_movements)::int AS moves, (SELECT count(*) FROM lot_costs)::int AS costs, (SELECT count(*) FROM audit_events)::int AS audit");
    // 150 kg of Black: the store only ever had 100.
    const res = await edit(owner, batchId, draft(masterId, "150"));

    expect(res.status).toBe(400);
    expect(await liveBatch()).toBe(batchId);
    expect(await fabricLeft()).toBe("54.500");
    expect(
      await rows("SELECT (SELECT count(*) FROM cutting_movements)::int AS moves, (SELECT count(*) FROM lot_costs)::int AS costs, (SELECT count(*) FROM audit_events)::int AS audit"),
    ).toEqual(before);
  });

  it("needs Edit & delete rights, and refuses a completed lot", async () => {
    const { owner, masterId, batchId, lotId } = await draftLot();

    await post(owner, `/api/v1/cutting-batches/${batchId}/finalize`, {});
    await createUser({ email: "staff@garment.test", role: "STAFF" });

    const staff = await loggedInClient("staff@garment.test");

    // Staff did not enter this cutting and may not edit other people's.
    expect((await edit(staff, batchId, draft(masterId, "20"))).status).toBe(403);

    await sql("UPDATE production_lots SET status = 'COMPLETED' WHERE id = $1", [lotId]);
    expect((await edit(owner, batchId, draft(masterId, "20"))).status).toBe(409);
    expect(await liveBatch()).toBe(batchId);
  });

  it("counts a season-paid master's pieces once after an edit", async () => {
    const { owner, masterId, batchId, lotId } = await draftLot();

    await post(owner, `/api/v1/cutting-batches/${batchId}/finalize`, {});

    const season = (await owner.get("/api/v1/seasons")).body.data.seasons?.[0] as { id: string } | undefined;
    const seasonId =
      season?.id ?? ((await post(owner, "/api/v1/seasons", { name: "Test season", startDate: today })).season.id as string);
    const articleId = (await rows("SELECT article_id FROM production_lots WHERE id = $1", [lotId]))[0]!.article_id as string;

    expect((await owner.send("put", `/api/v1/seasons/${seasonId}/rates`, { articleId, rate: 2 })).status).toBe(200);

    const labour = async () =>
      (await rows("SELECT COALESCE(sum(amount), 0)::text AS amount FROM lot_costs WHERE kind = 'CUTTING_LABOUR'"))[0]!.amount as string;

    expect(await labour()).toBe("168.00");

    const paid = await post(owner, "/api/v1/payments/entries", { karigarId: masterId, type: "ADVANCE", amount: 100, entryDate: today });
    const res = await edit(owner, batchId, draft(masterId, "20"));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // 64 pieces at Rs 2, once; the advance already paid is as it was.
    expect(await labour()).toBe("128.00");
    expect((await owner.get(`/api/v1/seasons/${seasonId}/cutting-pay/${masterId}`)).body.data.totals).toMatchObject({ cut: 64 });
    expect(await rows("SELECT amount::text FROM karigar_ledger WHERE type = 'ADVANCE'")).toEqual([{ amount: "-100.00" }]);
    expect(paid).toBeTruthy();
  });
});
