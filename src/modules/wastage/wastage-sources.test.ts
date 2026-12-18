import { beforeEach, describe, expect, it } from "vitest";

import { cutLot, karigar, post, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

// Raw rows are untyped; the caller reads the columns it selected.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rows = async (query: string, params: unknown[] = []) => (await sql(query, params)).rows as Record<string, any>[];

interface Source {
  id: string;
  fabric: { id: string; name: string; unit: string };
  batch: { id: string; code: string };
  lot: { lotNumber: string };
  colour: string;
  season: { name: string } | null;
}

/** LOT-1 "Polo" cut from 100 kg of Jersey: Black leaves 0.68 kg of offcut, Blue 0.09 kg. */
async function factory() {
  await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });

  const owner = await loggedInClient("owner@garment.test");
  const fabricId = (
    await post(owner, "/api/v1/fabrics/inwards", { fabricName: "Jersey", unit: "KG", inwardDate: today, quantity: 100, rate: 500 })
  ).inward.fabric.id as string;
  const masterId = await karigar(owner, "Cutter", "CUTTING_MASTER");
  const lot = await cutLot(owner, fabricId, masterId, "Polo", "LOT-1");
  const tailor = await karigar(owner, "Ram");

  return { owner, fabricId, masterId, tailor, ...lot };
}

const sources = async (client: TestClient, query = "") =>
  (await client.get(`/api/v1/wastage/sources${query}`)).body.data.sources as Source[];
const storeKg = async () => Number((await rows("SELECT sum(balance)::float8 AS kg FROM fabric_stock"))[0]!.kg);

const ties = (source: object, masterId: string, extra: object = {}) => ({
  source,
  article: { name: "Tie" },
  lotNumber: "TIE-1",
  cuttingDate: today,
  cuttingMasterId: masterId,
  notes: null,
  outputs: [{ sizeLabel: "Free", quantity: 40 }],
  ...extra,
});

describe("offcut sources", () => {
  it("lists each finalized cutting's offcuts with fabric, origin and season, and no quantity", async () => {
    const { owner, fabricId } = await factory();
    const list = await sources(owner);

    expect(list.map((source) => source.colour).sort()).toEqual(["Black", "Blue"]);
    expect(list[0]).toMatchObject({ fabric: { id: fabricId, name: "Jersey", unit: "KG" }, lot: { lotNumber: "LOT-1" } });
    expect(list[0]!.batch.code).toMatch(/^CUT-\d{4}$/);
    // An offcut is not weighed stock: the picker never shows a quantity to draw down.
    expect(JSON.stringify(list)).not.toMatch(/quantity|remaining|estimate/i);

    expect((await sources(owner, "?search=blue")).map((source) => source.colour)).toEqual(["Blue"]);
    expect(await sources(owner, `?fabricId=${fabricId}`)).toHaveLength(2);
    expect(await sources(owner, "?fabricId=00000000-0000-4000-8000-000000000000")).toHaveLength(0);
  });

  it("an offcut marked used up leaves the picker, with an audit trail, and can be put back", async () => {
    const { owner, masterId } = await factory();
    const [black] = (await sources(owner)).filter((source) => source.colour === "Black");

    expect((await owner.send("post", `/api/v1/wastage/sources/${black!.id}/used-up`, { note: "Swept out" })).status).toBe(200);
    expect((await sources(owner)).map((source) => source.colour)).toEqual(["Blue"]);

    const refused = await owner.send(
      "post",
      "/api/v1/cutting-batches/from-wastage",
      ties({ kind: "LISTED_OFFCUT", cuttingMovementId: black!.id }, masterId),
    );

    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/used up/);

    expect((await owner.send("delete", `/api/v1/wastage/sources/${black!.id}/used-up`)).status).toBe(200);
    expect(await sources(owner)).toHaveLength(2);
    expect(
      (await rows("SELECT event_type FROM audit_events WHERE event_type LIKE 'WASTAGE_SOURCE_%' ORDER BY created_at")).map(
        (row) => row.event_type as string,
      ),
    ).toEqual(["WASTAGE_SOURCE_USED_UP", "WASTAGE_SOURCE_REOPENED"]);
  });
});

describe("cutting from wastage", () => {
  it("40 ties cut from an offcut wait for stitching; 35 issued leaves 5; store stock and the origin are untouched", async () => {
    const { owner, masterId, tailor, lotId } = await factory();
    const [black] = (await sources(owner)).filter((source) => source.colour === "Black");
    const before = {
      store: await storeKg(),
      origin: await rows("SELECT total_wastage_kg::text, fabric_cost::text FROM cutting_batches WHERE lot_id = $1", [lotId]),
      costs: Number((await rows("SELECT count(*) AS n FROM lot_costs"))[0]!.n),
    };

    const body = ties({ kind: "LISTED_OFFCUT", cuttingMovementId: black!.id }, masterId);
    const made = await owner.send("post", "/api/v1/cutting-batches/from-wastage", body, { "Idempotency-Key": "ties-0001" });

    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data.batch).toMatchObject({
      status: "FINALIZED",
      origin: "WASTAGE",
      wastageSource: { kind: "LISTED_OFFCUT", cuttingMovementId: black!.id },
      lot: { lotNumber: "TIE-1", article: { name: "Tie" } },
      outputs: [{ sizeLabel: "Free", accepted: 40, available: 40 }],
    });

    // A retry after a lost reply returns the same cutting: nothing is made twice.
    const again = await owner.send("post", "/api/v1/cutting-batches/from-wastage", body, { "Idempotency-Key": "ties-0001" });

    expect(again.body.data.batch.id).toBe(made.body.data.batch.id);
    expect(await rows("SELECT source FROM production_lots WHERE lot_number = 'TIE-1'")).toEqual([{ source: "WASTAGE_CUT" }]);

    // Nothing left the store, nothing was costed, and the cutting it came from reads as before.
    expect(await storeKg()).toBe(before.store);
    expect(await rows("SELECT total_wastage_kg::text, fabric_cost::text FROM cutting_batches WHERE lot_id = $1", [lotId])).toEqual(before.origin);
    expect(Number((await rows("SELECT count(*) AS n FROM lot_costs"))[0]!.n)).toBe(before.costs);

    const tieLot = made.body.data.batch.lot.id as string;
    const waiting = async () =>
      ((await owner.get(`/api/v1/stitching/lots/${tieLot}/balance`)).body.data.totals as { cut: number; unissued: number; issued: number });

    expect(await waiting()).toMatchObject({ cut: 40, unissued: 40, issued: 0 });

    await post(owner, "/api/v1/stitching/issues", {
      lotId: tieLot,
      operation: "Full stitching",
      rate: 3,
      issueDate: today,
      teams: [{ karigarId: tailor, lines: [{ sizeLabel: "Free", quantity: 35 }] }],
    });

    expect(await waiting()).toMatchObject({ cut: 40, unissued: 5, issued: 35 });
    // Issuing used the lot that was cut: no second lot was made for it.
    expect(Number((await rows("SELECT count(*) AS n FROM production_lots"))[0]!.n)).toBe(2);

    // The same offcut can be cut again for another lot.
    const more = await owner.send(
      "post",
      "/api/v1/cutting-batches/from-wastage",
      ties({ kind: "LISTED_OFFCUT", cuttingMovementId: black!.id }, masterId, { lotNumber: "TIE-2" }),
    );

    expect(more.status, JSON.stringify(more.body)).toBe(201);
    expect(await storeKg()).toBe(before.store);
  });

  it("refuses a source that is not a live offcut, a master who cannot cut, and a taken lot number", async () => {
    const { owner, masterId, tailor } = await factory();
    const [black] = (await sources(owner)).filter((source) => source.colour === "Black");
    const send = (body: object) => owner.send("post", "/api/v1/cutting-batches/from-wastage", body);

    const consume = (await rows("SELECT id FROM cutting_movements WHERE type = 'CONSUME' LIMIT 1"))[0]!.id as string;

    expect((await send(ties({ kind: "LISTED_OFFCUT", cuttingMovementId: consume }, masterId))).status).toBe(400);
    expect((await send(ties({ kind: "FABRIC_REFERENCE", fabricId: "00000000-0000-4000-8000-000000000000" }, masterId))).status).toBe(400);
    expect((await send(ties({ kind: "LISTED_OFFCUT", cuttingMovementId: black!.id }, tailor))).status).toBe(400);
    expect((await send(ties({ kind: "LISTED_OFFCUT", cuttingMovementId: black!.id }, masterId, { lotNumber: "LOT-1" }))).status).toBe(409);
    expect((await send(ties({ kind: "LISTED_OFFCUT", cuttingMovementId: black!.id }, masterId, { outputs: [] }))).status).toBe(400);
    expect(Number((await rows("SELECT count(*) AS n FROM cutting_batches"))[0]!.n)).toBe(1);
  });

  it("the cutting it came from cannot be deleted from under a reuse; deleting the reuse frees it", async () => {
    const { owner, masterId } = await factory();
    const [black] = (await sources(owner)).filter((source) => source.colour === "Black");
    const made = await post(owner, "/api/v1/cutting-batches/from-wastage", ties({ kind: "LISTED_OFFCUT", cuttingMovementId: black!.id }, masterId));

    const impact = (await owner.get(`/api/v1/corrections/cutting-batch/${black!.batch.id}/impact`)).body.data;

    expect(impact.deletable).toBe(false);
    expect(impact.blockers.map((blocker: { id: string }) => blocker.id)).toEqual([made.batch.id]);
    expect((await owner.send("delete", `/api/v1/cutting-batches/${black!.batch.id}`, {})).status).toBe(409);

    // The reuse itself: no fabric to return, its pieces simply stop waiting.
    expect((await owner.send("delete", `/api/v1/cutting-batches/${made.batch.id}`, {})).status).toBe(200);
    expect((await owner.get("/api/v1/stitching/lots")).body.data.lots.map((lot: { lotNumber: string }) => lot.lotNumber)).toEqual(["LOT-1"]);
    expect((await owner.send("delete", `/api/v1/cutting-batches/${black!.batch.id}`, {})).status).toBe(200);
    expect(await sources(owner)).toHaveLength(0);
  });
});

describe("fabric masters for scrap", () => {
  it("adds a fabric with no purchase or stock, finds an existing one, and lists every fabric on request", async () => {
    const { owner, masterId } = await factory();
    const created = await owner.send("post", "/api/v1/fabrics", { name: "Silk scrap", unit: "METER" });

    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({ existing: false, fabric: { name: "Silk scrap", unit: "METER", balance: 0 } });
    expect(Number((await rows("SELECT count(*) AS n FROM fabric_inwards"))[0]!.n)).toBe(1);
    expect(Number((await rows("SELECT count(*) AS n FROM fabric_movements WHERE fabric_id = $1", [created.body.data.fabric.id]))[0]!.n)).toBe(0);

    // The same name again (any case or spacing) is the same fabric, not a second one.
    const same = await owner.send("post", "/api/v1/fabrics", { name: "  silk SCRAP ", unit: "METER" });

    expect(same.status).toBe(200);
    expect(same.body.data).toMatchObject({ existing: true, fabric: { id: created.body.data.fabric.id } });
    expect((await owner.send("post", "/api/v1/fabrics", { name: "Silk scrap", unit: "KG" })).status).toBe(400);

    const names = async (query: string) =>
      ((await owner.get(`/api/v1/fabrics/options${query}`)).body.data.fabrics as { name: string }[]).map((fabric) => fabric.name);

    expect(await names("")).toEqual(["Jersey"]);
    expect(await names("?scope=all")).toEqual(["Jersey", "Silk scrap"]);
    expect(await names("?scope=all&search=silk")).toEqual(["Silk scrap"]);
    expect(await names("?scope=all&page=2&pageSize=1")).toEqual(["Silk scrap"]);

    // Scrap of a fabric with no listed offcut: the fabric is the reference.
    const made = await owner.send(
      "post",
      "/api/v1/cutting-batches/from-wastage",
      ties({ kind: "FABRIC_REFERENCE", fabricId: created.body.data.fabric.id }, masterId),
    );

    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data.batch.wastageSource).toMatchObject({ kind: "FABRIC_REFERENCE", fabricId: created.body.data.fabric.id });

    await createUser({ email: "viewer@garment.test", role: "VIEWER", name: "Vik Viewer" });

    const viewer = await loggedInClient("viewer@garment.test");

    expect((await viewer.send("post", "/api/v1/fabrics", { name: "Net", unit: "KG" })).status).toBe(403);
  });
});

describe("made directly in stitching", () => {
  it("records the source on a wastage entry, keeps older entries readable, and posts once per key", async () => {
    const { owner, fabricId, tailor } = await factory();
    const [blue] = (await sources(owner)).filter((source) => source.colour === "Blue");
    const entry = (source?: object) => ({
      entryDate: today,
      operation: "Full stitching",
      karigarId: tailor,
      notes: null,
      ...(source ? { source } : {}),
      items: [{ article: { name: "Scrunchie" }, rate: 1, sizes: [{ sizeLabel: "Free", quantity: 12 }] }],
    });

    const listed = await owner.send("post", "/api/v1/wastage/entries", entry({ kind: "LISTED_OFFCUT", cuttingMovementId: blue!.id }), {
      "Idempotency-Key": "scrunchie-1",
    });

    expect(listed.status, JSON.stringify(listed.body)).toBe(201);
    expect(listed.body.data.entries[0].source).toMatchObject({ kind: "LISTED_OFFCUT", cuttingMovementId: blue!.id });

    const retry = await owner.send("post", "/api/v1/wastage/entries", entry({ kind: "LISTED_OFFCUT", cuttingMovementId: blue!.id }), {
      "Idempotency-Key": "scrunchie-1",
    });

    expect(retry.body.data.entries[0].id).toBe(listed.body.data.entries[0].id);
    expect(Number((await rows("SELECT count(*) AS n FROM wastage_entries"))[0]!.n)).toBe(1);

    const byFabric = await post(owner, "/api/v1/wastage/entries", entry({ kind: "FABRIC_REFERENCE", fabricId }));

    expect(byFabric.entries[0].source).toMatchObject({ kind: "FABRIC_REFERENCE", fabricId, label: expect.stringContaining("Jersey") });

    // An entry from before sources were kept: still listed, with no source.
    const plain = await post(owner, "/api/v1/wastage/entries", entry());

    expect(plain.entries[0].source).toBeNull();
    expect((await owner.get("/api/v1/wastage/entries")).body.data.total).toBe(3);
    expect((await owner.send("post", "/api/v1/wastage/entries", entry({ kind: "LISTED_OFFCUT", cuttingMovementId: fabricId }))).status).toBe(400);
  });
});

describe("wastage register", () => {
  it("shows each offcut with its estimate and every reuse, filters by status and fabric, and exports", async () => {
    const { owner, fabricId, masterId, tailor } = await factory();
    const list = await sources(owner);
    const black = list.find((source) => source.colour === "Black")!;
    const blue = list.find((source) => source.colour === "Blue")!;

    await post(owner, "/api/v1/cutting-batches/from-wastage", ties({ kind: "LISTED_OFFCUT", cuttingMovementId: black.id }, masterId));
    await post(owner, "/api/v1/wastage/entries", {
      entryDate: today,
      operation: "Full stitching",
      karigarId: tailor,
      notes: null,
      source: { kind: "LISTED_OFFCUT", cuttingMovementId: black.id },
      items: [{ article: { name: "Scrunchie" }, rate: 1, sizes: [{ sizeLabel: "Free", quantity: 12 }] }],
    });
    await owner.send("post", `/api/v1/wastage/sources/${blue.id}/used-up`, {});

    interface Row {
      id: string;
      colour: string;
      status: string;
      estimate: { quantity: string; unit: string } | null;
      reuses: { kind: string; code: string; lotNumber: string; pieces: number; by: string }[];
    }
    const register = async (query = "") => (await owner.get(`/api/v1/wastage/register${query}`)).body.data as { rows: Row[]; total: number };
    const all = await register();

    expect(all.total).toBe(2);

    const row = all.rows.find((item) => item.id === black.id)!;

    // The estimate is what the cutting worked out, in the fabric's unit; reuse is counted in pieces.
    expect(row).toMatchObject({ status: "AVAILABLE", estimate: { quantity: "0.680", unit: "KG" } });
    expect(row.reuses.map((reuse) => [reuse.kind, reuse.lotNumber, reuse.pieces, reuse.by])).toEqual([
      ["CUTTING", "TIE-1", 40, "Olivia Owner"],
      ["STITCHING", "W-0001", 12, "Olivia Owner"],
    ]);
    expect(all.rows.find((item) => item.id === blue.id)).toMatchObject({ status: "USED_UP", reuses: [] });

    expect((await register("?status=USED_UP")).rows.map((item) => item.colour)).toEqual(["Blue"]);
    expect((await register("?status=AVAILABLE")).rows.map((item) => item.colour)).toEqual(["Black"]);
    expect((await register(`?fabricId=${fabricId}&pageSize=1`)).rows).toHaveLength(1);

    const csv = await owner.get("/api/v1/wastage/register/export");

    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toMatch(/text\/csv/);
    expect(csv.text).toMatch(/TIE-1/);
    expect(csv.text).toMatch(/Estimated/);
  });
});
