import { beforeEach, describe, expect, it } from "vitest";

import { cutLot, karigar, post, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

// Purchases are edited and deleted, not reversed. An edit of the date, quantity or rate posts a new
// revision under the same number and cancels the old one; supplier, invoice and notes change in place.
// Cutting that used the fabric blocks a change that would take it away.

beforeEach(resetDatabase);

async function owner(): Promise<TestClient> {
  await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });
  return loggedInClient("owner@garment.test");
}

async function buy(client: TestClient, quantity = 100, extra: object = {}) {
  const data = await post(client, "/api/v1/fabrics/inwards", {
    fabricName: "Jersey",
    unit: "KG",
    inwardDate: today,
    quantity,
    rate: 500,
    supplier: "Shah Textiles",
    ...extra,
  });
  return data.inward as { id: string; number: number; fabric: { id: string } };
}

const edit = (client: TestClient, id: string, body: object) =>
  client.send("patch", `/api/v1/fabrics/inwards/${id}`, {
    inwardDate: today,
    quantity: 100,
    supplier: "Shah Textiles",
    invoiceRef: null,
    notes: null,
    ...body,
  });

async function stock(fabricId: string) {
  const { rows } = await sql(
    "SELECT balance::float8 AS balance, purchased_qty::float8 AS qty, purchased_amount::float8 AS amount FROM fabric_stock WHERE fabric_id = $1",
    [fabricId],
  );
  return rows[0] as { balance: number; qty: number; amount: number };
}

describe("edit a purchase", () => {
  it("changes supplier, invoice and notes in place without touching stock", async () => {
    const client = await owner();
    const inward = await buy(client);

    const res = await edit(client, inward.id, { supplier: "Mehta Mills", notes: "Second bale" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.inward).toMatchObject({
      id: inward.id,
      revision: 0,
      supplier: "Mehta Mills",
      notes: "Second bale",
    });
    const { rows } = await sql("SELECT count(*)::int AS n FROM fabric_movements WHERE fabric_id = $1", [
      inward.fabric.id,
    ]);
    expect(rows[0].n).toBe(1);
    const { rows: events } = await sql("SELECT metadata FROM audit_events WHERE event_type = 'FABRIC_INWARD_EDITED'");
    expect(events[0].metadata).toMatchObject({
      inwardId: inward.id,
      before: { supplier: "Shah Textiles", notes: null },
      after: { supplier: "Mehta Mills", notes: "Second bale" },
    });
  });

  it("posts a corrected revision under the same number when the quantity or rate changes", async () => {
    const client = await owner();
    const inward = await buy(client);

    const res = await edit(client, inward.id, { quantity: 80, rate: 450 });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const next = res.body.data.inward;
    expect(next).toMatchObject({ number: inward.number, revision: 1, replacesId: inward.id, quantity: 80, rate: 450 });
    expect(next.id).not.toBe(inward.id);
    expect(await stock(inward.fabric.id)).toEqual({ balance: 80, qty: 80, amount: 36_000 });

    const old = (await client.get(`/api/v1/fabrics/inwards/${inward.id}`)).body.data.inward;
    expect(old).toMatchObject({ replacedById: next.id });
    expect(old.reversal).not.toBeNull();

    // The register lists the live version only.
    const list = (await client.get("/api/v1/fabrics/inwards")).body.data;
    expect(list.inwards.map((row: { id: string }) => row.id)).toEqual([next.id]);

    // Editing the old version again is refused.
    expect((await edit(client, inward.id, { quantity: 70 })).status).toBe(409);
  });

  it("is blocked while cutting needs the fabric, naming the cuttings", async () => {
    const client = await owner();
    const inward = await buy(client, 50);
    const masterId = await karigar(client, "Cutter", "CUTTING_MASTER");
    await cutLot(client, inward.fabric.id, masterId, "Polo", "LOT-1");

    const res = await edit(client, inward.id, { quantity: 40 });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("BLOCKED");
    expect(res.body.error.blockers).toEqual([
      expect.objectContaining({ kind: "cutting-batch", label: expect.stringContaining("LOT-1") }),
    ]);

    // Raising the quantity takes nothing away: allowed.
    expect((await edit(client, inward.id, { quantity: 60 })).status).toBe(200);
  });

  it("keeps prices away from people who cannot see them", async () => {
    await owner();
    await createUser({ email: "store@garment.test", role: "STORE_KEEPER" });
    await sql(
      "DELETE FROM role_permissions WHERE permission = 'costing.view' AND role_id = (SELECT id FROM roles WHERE key = 'STORE_KEEPER')",
    );
    const store = await loggedInClient("store@garment.test");
    const inward = await buy(store, 100, { rate: undefined, billPending: true });

    expect((await edit(store, inward.id, { quantity: 90, rate: 10 })).status).toBe(403);
    expect((await edit(store, inward.id, { quantity: 90 })).status).toBe(200);
  });
});

describe("delete a purchase", () => {
  it("takes the stock back on the purchase's own date, with an optional reason", async () => {
    const client = await owner();
    const inward = await buy(client);

    const res = await client.send("delete", `/api/v1/fabrics/inwards/${inward.id}`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stock(inward.fabric.id)).toEqual({ balance: 0, qty: 0, amount: 0 });
    const { rows } = await sql(
      "SELECT movement_date::text AS date FROM fabric_movements WHERE inward_id = $1 AND type = 'PURCHASE_REVERSAL'",
      [inward.id],
    );
    expect(rows).toEqual([{ date: today }]);

    expect((await client.get("/api/v1/fabrics/inwards")).body.data.inwards).toEqual([]);
    const withDeleted = (await client.get("/api/v1/fabrics/inwards?deleted=1")).body.data.inwards;
    expect(withDeleted).toEqual([
      expect.objectContaining({ id: inward.id, reversal: expect.objectContaining({ reason: null }) }),
    ]);
    expect((await client.send("delete", `/api/v1/fabrics/inwards/${inward.id}`, {})).status).toBe(409);
  });

  it("leaves edited and deleted purchases out of the stock ledger unless Show deleted", async () => {
    const client = await owner();
    const first = await buy(client, 250);
    const revised = (await edit(client, first.id, { quantity: 240 })).body.data.inward;

    expect((await client.send("delete", `/api/v1/fabrics/inwards/${revised.id}`, {})).status).toBe(200);

    const kept = await buy(client, 250);
    const ledger = (await client.get(`/api/v1/fabrics/movements?fabricId=${kept.fabric.id}`)).body.data;

    expect(ledger.movements).toEqual([expect.objectContaining({ type: "PURCHASE_IN", qtyIn: 250, balance: 250 })]);
    expect(ledger.total).toBe(1);
    expect(ledger.summary).toEqual({ opening: 0, totalIn: 250, totalOut: 0, closing: 250 });

    const all = (await client.get(`/api/v1/fabrics/movements?fabricId=${kept.fabric.id}&deleted=1`)).body.data;

    expect(all.total).toBe(5);
    expect(all.movements[0]).toMatchObject({ balance: 250 });

    // One purchase's history: every version of its number, the cancelled ones included.
    const history = (await client.get(`/api/v1/fabrics/movements?purchaseId=${revised.id}`)).body.data;

    expect(history.movements.map((m: { type: string }) => m.type)).toEqual([
      "PURCHASE_REVERSAL",
      "PURCHASE_REVERSAL",
      "PURCHASE_IN",
      "PURCHASE_IN",
    ]);
  });

  it("previews the cuttings that stop it", async () => {
    const client = await owner();
    const inward = await buy(client, 50);
    const masterId = await karigar(client, "Cutter", "CUTTING_MASTER");
    await cutLot(client, inward.fabric.id, masterId, "Polo", "LOT-1");

    const impact = (await client.get(`/api/v1/corrections/inward/${inward.id}/impact`)).body.data;

    expect(impact.deletable).toBe(false);
    expect(impact.blockers).toEqual([expect.objectContaining({ kind: "cutting-batch" })]);
    expect((await client.send("delete", `/api/v1/fabrics/inwards/${inward.id}`, {})).status).toBe(409);
  });

  it("lets the person who entered it delete it with Fix own entries, and nobody else", async () => {
    await owner();
    await createUser({ email: "a@garment.test", role: "STORE_KEEPER" });
    await createUser({ email: "b@garment.test", role: "STORE_KEEPER" });
    await sql(
      "DELETE FROM role_permissions WHERE permission = 'fabric.reverse' AND role_id = (SELECT id FROM roles WHERE key = 'STORE_KEEPER')",
    );
    const a = await loggedInClient("a@garment.test");
    const b = await loggedInClient("b@garment.test");
    const inward = await buy(a);

    expect((await b.send("delete", `/api/v1/fabrics/inwards/${inward.id}`, {})).status).toBe(403);
    expect((await a.send("delete", `/api/v1/fabrics/inwards/${inward.id}`, { reason: "Typed twice" })).status).toBe(
      200,
    );
  });
});

describe("re-costing after a billed purchase changes", () => {
  async function fabricCost(lotId: string) {
    const { rows } = await sql(
      `SELECT COALESCE(sum(amount), 0)::float8 AS amount FROM lot_costs
       WHERE lot_id = $1 AND kind IN ('FABRIC_CONSUMED', 'FABRIC_WASTAGE')`,
      [lotId],
    );
    return rows[0].amount as number;
  }

  it("re-prices cutting of open lots at the corrected rate", async () => {
    const client = await owner();
    const inward = await buy(client, 100);
    const masterId = await karigar(client, "Cutter", "CUTTING_MASTER");
    const { lotId } = await cutLot(client, inward.fabric.id, masterId, "Polo", "LOT-1");
    const before = await fabricCost(lotId);

    expect((await edit(client, inward.id, { rate: 600 })).status).toBe(200);

    expect(await fabricCost(lotId)).toBeCloseTo(before * 1.2, 1);
  });

  it("leaves a completed lot's cost as it was", async () => {
    const client = await owner();
    const inward = await buy(client, 100);
    const masterId = await karigar(client, "Cutter", "CUTTING_MASTER");
    const { lotId } = await cutLot(client, inward.fabric.id, masterId, "Polo", "LOT-1");
    const before = await fabricCost(lotId);
    await sql("UPDATE production_lots SET status = 'COMPLETED' WHERE id = $1", [lotId]);

    expect((await edit(client, inward.id, { rate: 600 })).status).toBe(200);

    expect(await fabricCost(lotId)).toBe(before);
  });
});

describe("wrong fabric on a purchase", () => {
  it("moves the purchase to the right fabric and hides the emptied one", async () => {
    const client = await owner();
    const wrong = await buy(client, 100);
    const cotton = await buy(client, 50, { fabricName: "Cotton" });
    await buy(client, 10, { fabricName: "Jersey" });

    const res = await edit(client, wrong.id, { fabricName: "cotton" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.inward).toMatchObject({ number: wrong.number, revision: 1, fabric: { id: cotton.fabric.id } });
    expect((await stock(wrong.fabric.id)).balance).toBe(10);
    expect((await stock(cotton.fabric.id)).balance).toBe(150);
  });

  it("renames a typo fabric that has nothing but this purchase", async () => {
    const client = await owner();
    const typo = await buy(client, 100, { fabricName: "Jersy" });

    const res = await edit(client, typo.id, { fabricName: "Jersey" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.inward).toMatchObject({
      id: typo.id,
      revision: 0,
      fabric: { id: typo.fabric.id, name: "Jersey" },
    });
  });

  it("puts the purchase on a new fabric when the old one has other entries", async () => {
    const client = await owner();
    const first = await buy(client, 100);
    await buy(client, 20);

    const res = await edit(client, first.id, { fabricName: "Rib" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.inward.fabric).toMatchObject({ name: "Rib", unit: "KG" });
    expect(res.body.data.inward.fabric.id).not.toBe(first.fabric.id);
    expect((await stock(first.fabric.id)).balance).toBe(20);
  });

  it("refuses a fabric bought in another unit", async () => {
    const client = await owner();
    const inward = await buy(client, 100);
    await buy(client, 30, { fabricName: "Lining", unit: "METER" });

    const res = await edit(client, inward.id, { fabricName: "Lining" });

    expect(res.status).toBe(400);
    expect(res.body.error.details.fabricName).toBeDefined();
  });

  it("lists fabrics with no stock, no purchase and no lot no more", async () => {
    const client = await owner();
    const inward = await buy(client, 100);
    await client.send("delete", `/api/v1/fabrics/inwards/${inward.id}`, {});

    expect((await client.get("/api/v1/fabrics")).body.data.fabrics).toEqual([]);
    expect((await client.get("/api/v1/fabrics/options")).body.data.fabrics).toEqual([]);
  });
});

describe("fabric overview", () => {
  it("sums what the season bought and used, pending bills, and the lots cut from it", async () => {
    const client = await owner();
    const inward = await buy(client, 100);
    await buy(client, 10, { rate: undefined, billPending: true });
    const masterId = await karigar(client, "Cutter", "CUTTING_MASTER");
    const { lotId } = await cutLot(client, inward.fabric.id, masterId, "Polo", "LOT-1");
    const { rows } = await sql(
      "SELECT sum(qty_out - qty_in)::float8 AS used FROM fabric_movements WHERE fabric_id = $1 AND cutting_batch_id IS NOT NULL",
      [inward.fabric.id],
    );

    const res = await client.get(`/api/v1/fabrics/${inward.fabric.id}/overview`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({
      bought: 110,
      used: rows[0].used,
      pendingBills: 1,
      lots: [{ id: lotId, lotNumber: "LOT-1", article: "Polo", status: expect.any(String), used: rows[0].used }],
    });
  });
});

describe("purchase history", () => {
  it("shows every revision's events from any of its ids", async () => {
    const client = await owner();
    const inward = await buy(client, 100);
    const next = (await edit(client, inward.id, { quantity: 90 })).body.data.inward;

    for (const id of [inward.id, next.id]) {
      const events = (await client.get(`/api/v1/history/inward/${id}`)).body.data.events;
      expect(events.map((event: { type: string }) => event.type)).toEqual([
        "FABRIC_INWARD_EDITED",
        "FABRIC_INWARD_POSTED",
      ]);
    }
  });
});
