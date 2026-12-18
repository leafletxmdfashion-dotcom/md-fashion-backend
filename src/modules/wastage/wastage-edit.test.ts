import { beforeEach, describe, expect, it } from "vitest";

import { post, stitchedLot, today } from "../../test/fixtures";
import { resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

/** Posts one item made from wastage (10 of size 20, 6 of size 22) and returns its entry. */
async function makeOne(
  client: TestClient,
  body: { teamId: string; name?: string; rate?: number | null; operation?: string },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are checked by the assertions
): Promise<any> {
  const res = await client.send("post", "/api/v1/wastage/entries", {
    entryDate: today,
    operation: body.operation ?? "Full stitching",
    teamId: body.teamId,
    items: [
      {
        article: { name: body.name ?? "Baba set", code: null },
        rate: body.rate === undefined ? 8 : body.rate,
        sizes: [
          { sizeLabel: "20", quantity: 10 },
          { sizeLabel: "22", quantity: 6 },
        ],
      },
    ],
  });

  expect(res.status, JSON.stringify(res.body)).toBe(201);

  return res.body.data.entries[0];
}

interface Line {
  id: string;
  sizeLabel: string;
  quantity: number;
}

async function linesOf(client: TestClient, issueId: string): Promise<Line[]> {
  return (await client.get(`/api/v1/stitching/issues/${issueId}`)).body.data.issue.lines as Line[];
}

describe("edit and delete an item made from wastage", () => {
  it("edits pieces, work, rate and notes through its issue; the entry and its lot follow", async () => {
    const { owner, teamId } = await stitchedLot();
    const entry = await makeOne(owner, { teamId, rate: null });
    const lines = await linesOf(owner, entry.issue.id);
    const edited = await owner.send("patch", `/api/v1/stitching/issues/${entry.issue.id}`, {
      operation: "Overlock",
      notes: "Counted again",
      rate: 9,
      lines: lines.map((line) => ({ id: line.id, quantity: line.sizeLabel === "20" ? 12 : line.quantity })),
    });

    expect(edited.status, JSON.stringify(edited.body)).toBe(200);

    const shown = (await owner.get(`/api/v1/wastage/entries/${entry.id}`)).body.data.entry;

    expect(shown).toMatchObject({
      pieces: 18,
      notes: "Counted again",
      issue: { operation: "Overlock", rate: "9.00", ratePending: false },
    });
    expect(shown.lines).toEqual([
      { size: "20", quantity: 12 },
      { size: "22", quantity: 6 },
    ]);

    const lot = await sql("SELECT target_quantity FROM production_lots WHERE id = $1", [entry.lot.id]);

    expect(lot.rows[0].target_quantity).toBe(18);

    // Fewer than have come back is still refused.
    await post(owner, `/api/v1/stitching/issues/${entry.issue.id}/receipts`, {
      receiptDate: today,
      lines: lines.map((line) => ({
        issueLineId: line.id,
        good: line.sizeLabel === "20" ? 5 : 0,
        rework: 0,
        reject: 0,
      })),
    });

    const tooFew = await owner.send("patch", `/api/v1/stitching/issues/${entry.issue.id}`, {
      operation: "Overlock",
      notes: null,
      lines: lines.map((line) => ({ id: line.id, quantity: line.sizeLabel === "20" ? 4 : line.quantity })),
    });

    expect(tooFew.status).toBe(400);
  });

  it("deletes like any other entry: receipts stop it, otherwise the lot is cancelled and the issue undone", async () => {
    const { owner, teamId } = await stitchedLot();
    const received = await makeOne(owner, { teamId, name: "Kattu" });
    const lines = await linesOf(owner, received.issue.id);

    await post(owner, `/api/v1/stitching/issues/${received.issue.id}/receipts`, {
      receiptDate: today,
      lines: lines.map((line) => ({ issueLineId: line.id, good: line.quantity, rework: 0, reject: 0 })),
    });

    const impact = (await owner.get(`/api/v1/corrections/wastage-entry/${received.id}/impact`)).body.data;

    expect(JSON.stringify(impact)).toMatch(/SR-\d{4}/);
    expect((await owner.send("delete", `/api/v1/wastage/entries/${received.id}`, {})).status).toBe(409);

    const entry = await makeOne(owner, { teamId });
    const deleted = await owner.send("delete", `/api/v1/wastage/entries/${entry.id}`, { reason: "Wrong item" });

    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const shown = (await owner.get(`/api/v1/wastage/entries/${entry.id}`)).body.data.entry;

    expect(shown).toMatchObject({
      status: "REVERSED",
      lot: { status: "CANCELLED" },
      reversal: { reason: "Wrong item" },
    });
    expect((await owner.get(`/api/v1/stitching/issues/${entry.issue.id}`)).body.data.issue.status).toBe("REVERSED");
    expect((await owner.send("delete", `/api/v1/wastage/entries/${entry.id}`, {})).status).toBe(404);
  });

  it("filters by where the pieces are and by rate pending, searches the work, and sums what teams hold", async () => {
    const { owner, teamId } = await stitchedLot();
    const done = await makeOne(owner, { teamId, name: "Kattu" });
    const open = await makeOne(owner, { teamId, name: "Baba set", rate: null, operation: "Overlock" });
    const lines = await linesOf(owner, done.issue.id);

    await post(owner, `/api/v1/stitching/issues/${done.issue.id}/receipts`, {
      receiptDate: today,
      lines: lines.map((line) => ({ issueLineId: line.id, good: line.quantity, rework: 0, reject: 0 })),
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are checked by the assertions
    const list = async (query: string): Promise<any> => (await owner.get(`/api/v1/wastage/entries?${query}`)).body.data;
    const ids = (page: { entries: { id: string }[] }) => page.entries.map((entry) => entry.id);

    expect(await list("")).toMatchObject({ total: 2, pieces: 32, items: 2, withTeam: 16, ratePending: 1 });
    expect(ids(await list("stage=WITH_TEAM"))).toEqual([open.id]);
    expect(ids(await list("stage=TO_PACK"))).toEqual([done.id]);
    expect(ids(await list("stage=DONE"))).toEqual([]);
    expect(ids(await list("ratePending=1"))).toEqual([open.id]);
    expect(ids(await list("search=overlock"))).toEqual([open.id]);
    expect(ids(await list(`search=${done.issue.code}`))).toEqual([done.id]);
  });
});
