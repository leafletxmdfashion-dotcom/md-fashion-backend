import { beforeEach, describe, expect, it } from "vitest";

import { post, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

// Dispatches and vendor imports are edited (replaced: same number, next revision) and deleted
// (cancelled on their own date, reason optional). Deleting a dispatch returns its pieces; deleting
// an import whose pieces have since been dispatched is blocked and names those dispatches.

beforeEach(resetDatabase);

async function owner() {
  await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });
  return loggedInClient("owner@garment.test");
}

/** 20 Football Set XL bought; returns the item and the import. */
async function bought(client: TestClient, quantity = 20) {
  const data = await post(client, "/api/v1/godown/imports", {
    importDate: today,
    vendor: "Sharma Hosiery",
    billNo: "B-1",
    notes: null,
    lines: [{ article: { name: "Football Set", code: null }, sizeLabel: "XL", quantity, rate: 100 }],
  });
  const imp = data.import as { id: string; number: number; lines: { article: { id: string } }[] };
  return { importId: imp.id, articleId: imp.lines[0]!.article.id };
}

async function send(client: TestClient, articleId: string, quantity: number, party = "Gupta Stores") {
  const data = await post(client, "/api/v1/godown/dispatches", {
    dispatchDate: today,
    party,
    challan: null,
    notes: null,
    lines: [{ articleId, sizeLabel: "XL", quantity }],
  });
  return data.dispatch as { id: string; number: number };
}

async function balance(articleId: string) {
  const { rows } = await sql(
    "SELECT COALESCE(sum(qty_in - qty_out), 0)::int AS balance FROM godown_movements WHERE article_id = $1::uuid",
    [articleId],
  );
  return (rows[0] as { balance: number }).balance;
}

describe("dispatch", () => {
  it("delete returns the pieces, dated on the dispatch, with no reason needed", async () => {
    const client = await owner();
    const { articleId } = await bought(client);
    const dispatch = await send(client, articleId, 15);

    const res = await client.send("delete", `/api/v1/godown/dispatches/${dispatch.id}`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await balance(articleId)).toBe(20);
    const list = (await client.get("/api/v1/godown/dispatches")).body.data;
    expect(list.dispatches).toHaveLength(0);
    expect((await client.get("/api/v1/godown/dispatches?deleted=1")).body.data.dispatches).toHaveLength(1);
    const { rows } = await sql(
      "SELECT movement_date::text AS date FROM godown_movements WHERE type = 'DISPATCH_REVERSAL'",
    );
    expect(rows).toEqual([{ date: today }]);
  });

  it("edit keeps the number, replaces the lines, and refuses more than the godown holds", async () => {
    const client = await owner();
    const { articleId } = await bought(client);
    const dispatch = await send(client, articleId, 15);
    const body = (quantity: number) => ({
      dispatchDate: today,
      party: "Gupta Stores",
      challan: "CH-9",
      notes: null,
      lines: [{ articleId, sizeLabel: "XL", quantity }],
    });

    // 20 held: 15 out now, so up to 20 is fine on edit; 21 is not.
    expect((await client.send("patch", `/api/v1/godown/dispatches/${dispatch.id}`, body(21))).status).toBe(400);
    const res = await client.send("patch", `/api/v1/godown/dispatches/${dispatch.id}`, body(20));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.dispatch).toMatchObject({
      number: dispatch.number,
      pieces: 20,
      challan: "CH-9",
      status: "POSTED",
    });
    expect(res.body.data.dispatch.id).not.toBe(dispatch.id);
    expect(await balance(articleId)).toBe(0);
    expect((await client.get("/api/v1/godown/dispatches?deleted=1")).body.data.dispatches).toHaveLength(1);
  });

  it("edits the party alone in place", async () => {
    const client = await owner();
    const { articleId } = await bought(client);
    const dispatch = await send(client, articleId, 5);

    const res = await client.send("patch", `/api/v1/godown/dispatches/${dispatch.id}`, {
      dispatchDate: today,
      party: "Gupta & Sons",
      challan: null,
      notes: null,
      lines: [{ articleId, sizeLabel: "XL", quantity: 5 }],
    });

    expect(res.body.data.dispatch).toMatchObject({ id: dispatch.id, party: "Gupta & Sons" });
  });
});

describe("vendor import", () => {
  it("delete is blocked while its pieces are out, naming the dispatches", async () => {
    const client = await owner();
    const { importId, articleId } = await bought(client);
    const dispatch = await send(client, articleId, 15);

    const res = await client.send("delete", `/api/v1/godown/imports/${importId}`, {});

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("BLOCKED");
    expect(res.body.error.blockers).toEqual([expect.objectContaining({ kind: "dispatch", id: dispatch.id })]);

    await client.send("delete", `/api/v1/godown/dispatches/${dispatch.id}`, {});
    expect((await client.send("delete", `/api/v1/godown/imports/${importId}`, {})).status).toBe(200);
    expect(await balance(articleId)).toBe(0);
  });

  it("edit lowers the quantity down to what is still held, and keeps the number", async () => {
    const client = await owner();
    const { importId, articleId } = await bought(client);
    await send(client, articleId, 15);
    const body = (quantity: number) => ({
      importDate: today,
      vendor: "Sharma Hosiery",
      billNo: "B-1",
      notes: null,
      lines: [{ article: { id: articleId }, sizeLabel: "XL", quantity, rate: 90 }],
    });

    expect((await client.send("patch", `/api/v1/godown/imports/${importId}`, body(14))).body.error.code).toBe(
      "BLOCKED",
    );
    const res = await client.send("patch", `/api/v1/godown/imports/${importId}`, body(15));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.import).toMatchObject({ pieces: 15, amount: "1350.00", status: "POSTED" });
    expect(await balance(articleId)).toBe(0);
  });

  it("previews Undo everything: the import and the dispatch that used it", async () => {
    const client = await owner();
    const { importId, articleId } = await bought(client);
    const dispatch = await send(client, articleId, 15);

    const impact = (await client.get(`/api/v1/corrections/import/${importId}/impact`)).body.data;

    expect(impact.deletable).toBe(false);
    expect(impact.blockers).toEqual([expect.objectContaining({ id: dispatch.id })]);

    const undo = await client.send("post", `/api/v1/corrections/import/${importId}/undo-chain`, {
      token: impact.chainToken,
    });
    expect(undo.status, JSON.stringify(undo.body)).toBe(200);
    expect(await balance(articleId)).toBe(0);
  });
});
