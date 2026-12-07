import { beforeEach, describe, expect, it } from "vitest";

import { cutLot, karigar, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

async function ledgerTotal(lotId: string) {
  const { rows } = await sql(
    "SELECT COALESCE(sum(amount), 0)::numeric(14, 2)::text AS t FROM lot_costs WHERE lot_id = $1",
    [lotId],
  );

  return rows[0].t as string;
}

interface Sheet {
  lot: {
    total: string;
    perPiece: string | null;
    final: boolean;
    pieces: { cut: number; good: number; packed: number };
    groups: { key: string; amount: string }[];
  };
  lines: { id: string; source: string; removable: boolean; label: string; description: string; amount: string }[];
}

async function sheet(client: TestClient, lotId: string): Promise<Sheet> {
  const res = await client.get(`/api/v1/costing/lots/${lotId}`);

  expect(res.status, JSON.stringify(res.body)).toBe(200);

  return res.body.data as Sheet;
}

const addCost = (client: TestClient, lotId: string, body: object) =>
  client.send("post", `/api/v1/costing/lots/${lotId}/costs`, { entryDate: today, ...body });

describe("costing", () => {
  it("shows a lot's automatic costs, adds and removes hand costs, and gives cost per packed piece", async () => {
    const { owner, lotId } = await stitchedLot();
    const before = await sheet(owner, lotId);

    // The sheet adds up exactly what the documents posted.
    expect(before.lot.total).toBe(await ledgerTotal(lotId));
    expect(before.lot.pieces).toMatchObject({ cut: 84, good: 81, packed: 0 });
    // Nothing packed yet: no cost per piece (not 0, no division by zero).
    expect(before.lot.perPiece).toBeNull();
    expect(before.lines.every((line) => line.source === "AUTO" && !line.removable)).toBe(true);
    expect(before.lines.some((line) => line.description.startsWith("CUT-"))).toBe(true);

    // Only the hand-added kinds, and only with what they are for.
    expect((await addCost(owner, lotId, { kind: "STITCHING_LABOUR", amount: 10, note: "Sneaky" })).status).toBe(400);
    expect((await addCost(owner, lotId, { kind: "ACCESSORIES", amount: 10 })).status).toBe(400);

    const added = await addCost(owner, lotId, {
      kind: "ACCESSORIES",
      amount: 1500,
      note: "Zips and buttons",
      reference: "B-12",
    });

    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.data.lot.groups.find((group: { key: string }) => group.key === "ACCESSORIES").amount).toBe(
      "1500.00",
    );

    const packer = await karigar(owner, "Puja", "PACKING_STAFF");

    await post(owner, "/api/v1/packing/entries", {
      lotId,
      packerId: packer,
      rate: 2,
      packDate: today,
      lines: [{ sizeLabel: "M", quantity: 40 }],
    });

    const after = await sheet(owner, lotId);
    const total = Number(after.lot.total);

    expect(after.lot.total).toBe(await ledgerTotal(lotId));
    expect(after.lot.pieces.packed).toBe(40);
    expect(after.lot.perPiece).toBe((total / 40).toFixed(2));
    expect(after.lot.final).toBe(false);

    const manual = after.lines.find((line) => line.source === "MANUAL")!;

    expect(manual).toMatchObject({ label: "Accessories", description: "Zips and buttons", removable: true });
    expect((await owner.send("post", `/api/v1/costing/costs/${manual.id}/remove`, { reason: "x" })).status).toBe(400);

    const removed = await owner.send("post", `/api/v1/costing/costs/${manual.id}/remove`, { reason: "Wrong lot" });

    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(Number(removed.body.data.lot.total)).toBeCloseTo(total - 1500, 2);
    expect((await owner.send("post", `/api/v1/costing/costs/${manual.id}/remove`, { reason: "Again" })).status).toBe(
      409,
    );

    // An automatic cost cannot be removed here.
    const auto = after.lines.find((line) => line.source === "AUTO")!;

    expect((await owner.send("post", `/api/v1/costing/costs/${auto.id}/remove`, { reason: "Nope" })).status).toBe(409);

    // Completing the lot makes the per-piece figure final.
    await sql("UPDATE production_lots SET status = 'COMPLETED' WHERE id = $1", [lotId]);

    expect((await sheet(owner, lotId)).lot.final).toBe(true);
    expect((await owner.get("/api/v1/costing/lots?status=COMPLETED")).body.data.total).toBe(1);
  });

  it("is for people who see prices; adding costs needs Add lot costs too", async () => {
    const { lotId } = await stitchedLot();

    await createUser({ email: "manager@garment.test", role: "MANAGER" });
    await createUser({ email: "accounts@garment.test", role: "ACCOUNTANT" });

    const manager = await loggedInClient("manager@garment.test");

    expect((await manager.get("/api/v1/costing/lots")).status).toBe(403);

    // The accountant is given prices on their own, but not Add lot costs.
    await sql(
      `INSERT INTO user_permission_overrides (user_id, permission, effect, reason)
       SELECT id, 'costing.view', 'ALLOW', 'Books' FROM users WHERE email = 'accounts@garment.test'`,
    );

    const accounts = await loggedInClient("accounts@garment.test");

    expect((await accounts.get(`/api/v1/costing/lots/${lotId}`)).status).toBe(200);
    expect((await addCost(accounts, lotId, { kind: "OTHER_DIRECT", amount: 5, note: "Tea" })).status).toBe(403);
  });
});

interface Completion {
  canComplete: boolean;
  blockers: string[];
  warnings: string[];
}

async function completion(client: TestClient, lotId: string): Promise<Completion> {
  return (await client.get(`/api/v1/costing/lots/${lotId}`)).body.data.completion as Completion;
}

describe("completing a lot", () => {
  it("is refused while work that adds cost is open, then fixes the cost until reopened", async () => {
    const { owner, lotId } = await stitchedLot();

    // LOT-1: 2 pieces in rework and nothing packed.
    const first = await completion(owner, lotId);

    expect(first.canComplete).toBe(false);
    expect(first.blockers.join(" ")).toMatch(/2 pieces still in rework/);
    expect(first.blockers.join(" ")).toMatch(/Nothing is packed yet/);

    const refused = await owner.send("post", `/api/v1/costing/lots/${lotId}/complete`, {});

    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/rework/);
    // The lot's own edit applies the same rules.
    expect(
      (await owner.send("patch", `/api/v1/production-lots/${lotId}`, { status: "COMPLETED" })).body.error.message,
    ).toMatch(/rework/);

    const rework = (await owner.get("/api/v1/stitching/rework")).body.data.items[0] as { id: string };

    await post(owner, `/api/v1/stitching/rework/${rework.id}/resolve`, {
      resolvedOn: today,
      recovered: 1,
      failed: 1,
      failedReason: "Hole or tear",
    });

    // Packed at a pending rate: the pay is not in the cost yet.
    const packer = await karigar(owner, "Puja", "PACKING_STAFF");
    const entry = (
      await post(owner, "/api/v1/packing/entries", {
        lotId,
        packerId: packer,
        rate: null,
        packDate: today,
        lines: [{ sizeLabel: "M", quantity: 40 }],
      })
    ).entry as { id: string };

    expect((await completion(owner, lotId)).blockers.join(" ")).toMatch(/1 rate is still pending/);

    await post(owner, `/api/v1/packing/entries/${entry.id}/rate`, { rate: 2 }, 200);

    // Ready: what is left over only warns.
    const ready = await completion(owner, lotId);

    expect(ready).toMatchObject({ canComplete: true, blockers: [] });
    expect(ready.warnings.join(" ")).toMatch(/42 pieces Good but not packed/);

    const done = await owner.send("post", `/api/v1/costing/lots/${lotId}/complete`, {});

    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data.lot).toMatchObject({ status: "COMPLETED", final: true });
    expect(done.body.data.completion.canComplete).toBe(false);
    expect((await owner.get("/api/v1/costing/lots?status=COMPLETED")).body.data.total).toBe(1);

    const perPiece = done.body.data.lot.perPiece as string;

    // Completed: nothing posts to it, so the final figure cannot move.
    const blocked = [
      await addCost(owner, lotId, { kind: "ACCESSORIES", amount: 10, note: "Late buttons" }),
      await owner.send("post", "/api/v1/packing/entries", {
        lotId,
        packerId: packer,
        rate: 2,
        packDate: today,
        lines: [{ sizeLabel: "S", quantity: 1 }],
      }),
      await owner.send("post", `/api/v1/packing/entries/${entry.id}/reverse`, { reason: "Recount" }),
      await owner.send("post", `/api/v1/costing/lots/${lotId}/complete`, {}),
    ];

    expect(blocked.map((res) => res.status)).toEqual([409, 409, 409, 409]);
    expect(blocked[0]!.body.error.message).toMatch(/completed.*Reopen it on the Costing page/);
    expect((await sheet(owner, lotId)).lot.perPiece).toBe(perPiece);

    // Reopening needs a reason, and makes the figure provisional again.
    expect((await owner.send("post", `/api/v1/costing/lots/${lotId}/reopen`, {})).status).toBe(400);

    const reopened = await owner.send("post", `/api/v1/costing/lots/${lotId}/reopen`, { reason: "Late bill" });

    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
    expect(reopened.body.data.lot).toMatchObject({ status: "ACTIVE", final: false });
    expect((await addCost(owner, lotId, { kind: "ACCESSORIES", amount: 10, note: "Late buttons" })).status).toBe(201);
    expect((await owner.send("post", `/api/v1/costing/lots/${lotId}/reopen`, { reason: "Again" })).status).toBe(409);

    const events = await sql(
      "SELECT event_type FROM audit_events WHERE event_type IN ('LOT_COMPLETED', 'LOT_REOPENED') ORDER BY created_at",
    );

    expect(events.rows.map((row: { event_type: string }) => row.event_type)).toEqual(["LOT_COMPLETED", "LOT_REOPENED"]);
  });

  it("needs production rights as well as prices", async () => {
    const { lotId } = await stitchedLot();

    await createUser({ email: "accounts@garment.test", role: "ACCOUNTANT" });
    await sql(
      `INSERT INTO user_permission_overrides (user_id, permission, effect, reason)
       SELECT id, 'costing.view', 'ALLOW', 'Books' FROM users WHERE email = 'accounts@garment.test'`,
    );
    await sql(
      `INSERT INTO user_permission_overrides (user_id, permission, effect, reason)
       SELECT id, 'production.manage', 'DENY', 'Books only' FROM users WHERE email = 'accounts@garment.test'`,
    );

    const accounts = await loggedInClient("accounts@garment.test");

    expect((await accounts.send("post", `/api/v1/costing/lots/${lotId}/complete`, {})).status).toBe(403);
  });
});

describe("the costing list", () => {
  it("sorts, filters, sums and exports the same lots", async () => {
    const { owner, lotId, fabricId, masterId } = await stitchedLot();
    const second = await cutLot(owner, fabricId, masterId, "Tee", "LOT-2");
    const packer = await karigar(owner, "Puja", "PACKING_STAFF");

    await post(owner, "/api/v1/packing/entries", {
      lotId,
      packerId: packer,
      rate: 2,
      packDate: today,
      lines: [{ sizeLabel: "M", quantity: 40 }],
    });

    const one = Number(await ledgerTotal(lotId));
    const two = Number(await ledgerTotal(second.lotId));
    const lots = async (query: string) =>
      (await owner.get(`/api/v1/costing/lots?${query}`)).body.data.lots.map(
        (lot: { lotNumber: string }) => lot.lotNumber,
      ) as string[];

    expect(await lots(`sort=total&dir=${one > two ? "desc" : "asc"}`)).toEqual(["LOT-1", "LOT-2"]);
    expect(await lots("packedMin=1")).toEqual(["LOT-1"]);
    expect(await lots("lot=tee")).toEqual(["LOT-2"]);
    expect(await lots("search=polo")).toEqual(["LOT-1"]);
    expect(await lots("status=COMPLETED")).toEqual([]);
    expect(await lots("source=WASTAGE")).toEqual([]);
    expect((await owner.get("/api/v1/costing/lots?sort=nope")).status).toBe(400);

    const row = (await owner.get("/api/v1/costing/lots?lot=polo")).body.data.lots[0];

    expect(row).toMatchObject({ source: "CUTTING", pieces: { packed: 40 } });
    expect(Number(row.split.fabric) + Number(row.split.labour) + Number(row.split.other)).toBeCloseTo(one, 2);

    // Stats over the same filters: totals add up, the average is over packed lots only.
    const overview = (await owner.get("/api/v1/costing/overview")).body.data;

    expect(overview).toMatchObject({ lots: 2, completed: 0, provisional: 2, unpacked: 1 });
    expect(Number(overview.totalCost)).toBeCloseTo(one + two, 2);
    expect(overview.avgPerPiece).toBe((one / 40).toFixed(2));
    expect(
      overview.groups.reduce((sum: number, group: { amount: string }) => sum + Number(group.amount), 0),
    ).toBeCloseTo(one + two, 2);
    expect(overview.statuses).toMatchObject({ ACTIVE: 2, COMPLETED: 0 });
    expect(overview.trend).toHaveLength(12);
    expect(Number(overview.trend[11].total)).toBeCloseTo(one + two, 2);

    const narrowed = (await owner.get("/api/v1/costing/overview?lot=tee")).body.data;

    expect(narrowed).toMatchObject({ lots: 1, avgPerPiece: null });
    // Tabs keep counting every status under the other filters.
    expect((await owner.get("/api/v1/costing/overview?status=COMPLETED")).body.data.statuses.ACTIVE).toBe(2);

    const csv = await owner.get("/api/v1/costing/lots/export?sort=lot");

    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toMatch(/text\/csv/);
    expect(csv.text).toMatch(/Lot,Item \/ design,.*Total cost,Cost per piece,Final/);
    expect(csv.text.indexOf("LOT-1")).toBeLessThan(csv.text.indexOf("LOT-2"));
  });
});
