import { beforeEach, describe, expect, it } from "vitest";

import { prisma } from "../../db/prisma";
import { formatDay } from "../../lib/calendar";
import { cutLot, karigar, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

/** YYYY-MM-DD n days before today (negative: after). */
const daysAgo = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);

const start = (client: TestClient, body: object) =>
  client.send("post", "/api/v1/seasons", {
    name: "Summer 2082",
    startDate: daysAgo(60),
    notes: null,
    ...body,
  });

async function owner() {
  await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });

  return loggedInClient("owner@garment.test");
}

/** Opens a season (in SQL, to set up dates the API would rightly refuse around existing work). */
const openSeason = (name: string, from: string) =>
  sql(
    `INSERT INTO seasons (name, start_date, status, started_by)
     SELECT $1, $2::date, 'OPEN', id FROM users LIMIT 1`,
    [name, from],
  );

const closeOpenSeason = (on: string) =>
  sql(
    `UPDATE seasons SET status = 'CLOSED', end_date = $1::date, closed_by = started_by, closed_at = now()
     WHERE status = 'OPEN'`,
    [on],
  );

describe("seasons", () => {
  it("does not add later receipts to an archived stitching issue", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const fabric = (
      await post(client, "/api/v1/fabrics/inwards", {
        fabricName: "Issue fabric",
        unit: "KG",
        inwardDate: today,
        quantity: 100,
        rate: 10,
      })
    ).inward.fabric.id as string;
    const master = await karigar(client, "Cutter", "CUTTING_MASTER");
    const worker = await karigar(client, "Stitcher");
    const lot = await cutLot(client, fabric, master, "Polo", "PARTIAL-ISSUE");
    const team = (await post(client, "/api/v1/teams", { name: "Team", members: [{ karigarId: worker }] })).team
      .id as string;
    const issue = (
      await post(client, "/api/v1/stitching/issues", {
        lotId: lot.lotId,
        operation: "Full stitching",
        rate: 10,
        issueDate: today,
        teams: [{ teamId: team, lines: [{ sizeLabel: "L", quantity: 20 }] }],
      })
    ).issues[0];
    await post(client, `/api/v1/stitching/issues/${issue.id}/receipts`, {
      receiptDate: today,
      lines: [{ issueLineId: issue.lines[0].id, good: 10, rework: 0, reject: 0 }],
    });
    expect(
      (await client.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId: lot.articleId, rate: 1 })).status,
    ).toBe(200);
    const ended = await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today, payAtCut: true });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await post(client, `/api/v1/stitching/issues/${issue.id}/receipts`, {
      receiptDate: today,
      lines: [{ issueLineId: issue.lines[0].id, good: 10, rework: 0, reject: 0 }],
    });
    const detail = (await client.get(`/api/v1/stitching/issues/${issue.id}?seasonId=${old.id}`)).body.data.issue;
    expect(detail.lines).toMatchObject([{ received: 10, outstanding: 10 }]);
    expect(detail.receipts).toHaveLength(1);
    const list = (await client.get(`/api/v1/stitching/issues?seasonId=${old.id}`)).body.data;
    expect(list.issues).toMatchObject([{ id: issue.id, received: 10, wip: 10 }]);
  });

  it("keeps later stitching-rate changes out of archived earnings", async () => {
    const { owner: client, issueId, articleId } = await stitchedLot();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    expect((await client.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId, rate: 1 })).status).toBe(200);
    const ended = await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today, payAtCut: true });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await post(client, `/api/v1/stitching/issues/${issueId}/rate`, { rate: 12, reason: "Agreed rate" }, 200);
    const summary = (await client.get(`/api/v1/seasons/${old.id}/summary`)).body.data;
    expect(summary.sections.stitching).toMatchObject([{ good: 81, earned: 810 }]);
    const report = (await client.get(`/api/v1/reports/jogadi-work?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`))
      .body.data;
    expect(report.rows).toMatchObject([{ good: 81, earned: 810 }]);
    const detail = (await client.get(`/api/v1/stitching/issues/${issueId}?seasonId=${old.id}`)).body.data.issue;
    expect(detail).toMatchObject({
      rate: "10.00",
      receipts: [{ earning: "810.00", status: "POSTED" }],
      rateChanges: [],
    });
  });

  it("timestamps rate changes after acquiring the season lock", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const purchase = (
      await post(client, "/api/v1/fabrics/inwards", {
        fabricName: "Rate clock",
        unit: "KG",
        inwardDate: today,
        quantity: 100,
        rate: 1,
      })
    ).inward;
    const master = await karigar(client, "Cutter", "CUTTING_MASTER");
    const lot = await cutLot(client, purchase.fabric.id, master, "Rate item", "RATE-CLOCK");
    expect(
      (await client.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId: lot.articleId, rate: 1 })).status,
    ).toBe(200);
    const ended = await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today, payAtCut: true });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await sql(
      `INSERT INTO rate_changes (source_type, source_id, lot_id, old_rate, new_rate, pieces, amount, created_by, created_at)
      SELECT 'PACKING_ENTRY', gen_random_uuid(), $2::uuid, 1, 2, 1, 1, started_by, closed_at - interval '1 second'
      FROM seasons WHERE id = $1::uuid`,
      [old.id, lot.lotId],
    );
    const rows = await sql(
      "SELECT r.created_at > s.closed_at AS after_close FROM rate_changes r CROSS JOIN seasons s WHERE r.lot_id = $1::uuid AND s.id = $2::uuid",
      [lot.lotId, old.id],
    );
    expect(rows.rows[0].after_close).toBe(true);
  });

  it("keeps a later packing-rate change out of the archived register and team totals", async () => {
    const { owner: client, lotId, articleId } = await stitchedLot();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    expect((await client.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId, rate: 1 })).status).toBe(200);
    const packer = await karigar(client, "Packer", "PACKING_STAFF");
    const packed = (
      await post(client, "/api/v1/packing/entries", {
        lotId,
        packerId: packer,
        rate: 1,
        packDate: today,
        lines: [{ sizeLabel: "L", quantity: 10 }],
      })
    ).entry;
    const ended = await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today, payAtCut: true });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await post(client, `/api/v1/packing/entries/${packed.id}/rate`, { rate: 2, reason: "Agreed rate" }, 200);
    const entries = (await client.get(`/api/v1/packing/entries?seasonId=${old.id}`)).body.data;
    expect(entries.entries).toMatchObject([{ id: packed.id, rate: "1.00", earning: "10.00" }]);
    expect(entries.summary.earning).toBe("10.00");
    const staff = (await client.get(`/api/v1/packing/staff?seasonId=${old.id}`)).body.data;
    expect(staff.staff).toMatchObject([{ pieces: 10, earned: "10.00" }]);
    const summary = (await client.get(`/api/v1/seasons/${old.id}/summary`)).body.data;
    expect(summary.sections.packing).toMatchObject([{ pieces: 10, earned: 10 }]);
    const detail = (await client.get(`/api/v1/packing/entries/${packed.id}?seasonId=${old.id}`)).body.data.entry;
    expect(detail).toMatchObject({ rate: "1.00", earning: "10.00" });
  });

  it("finds reversed imports when filtering the open season", async () => {
    const client = await owner();
    const season = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const imported = (
      await post(client, "/api/v1/godown/imports", {
        importDate: today,
        vendor: "Vendor",
        lines: [{ article: { name: "Returned tee", code: null }, sizeLabel: "M", quantity: 5, rate: 10 }],
      })
    ).import;
    await post(client, `/api/v1/godown/imports/${imported.id}/reverse`, { reason: "Correction" }, 200);
    const register = (await client.get(`/api/v1/godown/imports?seasonId=${season.id}&status=REVERSED`)).body.data;
    expect(register.imports).toMatchObject([{ id: imported.id, status: "REVERSED" }]);
  });

  it("keeps later stitching and costs out of the archived wastage report", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const worker = await karigar(client, "Wastage worker");
    const entry = (
      await post(client, "/api/v1/wastage/entries", {
        entryDate: today,
        operation: "Full stitching",
        karigarId: worker,
        rate: 8,
        lines: [{ article: { name: "Archive waste", code: null }, sizeLabel: "M", quantity: 5 }],
      })
    ).entries[0];
    const issue = (await client.get(`/api/v1/stitching/issues/${entry.issue.id}`)).body.data.issue;
    expect((await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today })).status).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await post(client, `/api/v1/stitching/issues/${entry.issue.id}/receipts`, {
      receiptDate: today,
      lines: [{ issueLineId: issue.lines[0].id, good: 5, rework: 0, reject: 0 }],
    });
    const report = (await client.get(`/api/v1/reports/wastage-items?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`))
      .body.data;
    expect(report.rows).toMatchObject([{ item: "Archive waste", good: 0, packed: 0, cost: 0 }]);
  });

  it("keeps a wastage lot in its archived season when it is later reversed", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const worker = await karigar(client, "Wastage worker");
    const entry = (
      await post(client, "/api/v1/wastage/entries", {
        entryDate: today,
        operation: "Full stitching",
        karigarId: worker,
        rate: 8,
        lines: [{ article: { name: "Archive waste", code: null }, sizeLabel: "M", quantity: 5 }],
      })
    ).entries[0];
    expect((await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today })).status).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await post(client, `/api/v1/wastage/entries/${entry.id}/reverse`, { reason: "Correction" }, 200);
    const report = (await client.get(`/api/v1/reports/wastage-items?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`))
      .body.data;
    expect(report.rows).toMatchObject([{ item: "Archive waste", status: "Posted", pieces: 5 }]);
    const list = (await client.get(`/api/v1/costing/lots?seasonId=${old.id}`)).body.data;
    expect(list.lots.find((row: { id: string }) => row.id === entry.lot.id)).toMatchObject({ pieces: { cut: 5 } });
  });

  it("keeps later fabric recosting out of archived cutting reports", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const purchase = (
      await post(client, "/api/v1/fabrics/inwards", {
        fabricName: "Unbilled fabric",
        unit: "KG",
        inwardDate: today,
        quantity: 100,
        billPending: true,
      })
    ).inward;
    const master = await karigar(client, "Cutter", "CUTTING_MASTER");
    const lot = await cutLot(client, purchase.fabric.id, master, "Polo", "UNBILLED-CUT");
    expect(
      (await client.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId: lot.articleId, rate: 1 })).status,
    ).toBe(200);
    const ended = await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today, payAtCut: true });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    const report = async () =>
      (await client.get(`/api/v1/reports/fabric-consumption?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)).body
        .data.rows as { lot: string; cost: number }[];
    const before = (await report()).find((row) => row.lot === "UNBILLED-CUT")!;
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await post(client, `/api/v1/fabrics/inwards/${purchase.id}/bill`, { rate: 100 }, 200);
    expect((await report()).find((row) => row.lot === "UNBILLED-CUT")!.cost).toBe(before.cost);
  });

  it("timestamps a late bill after acquiring the season lock", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const purchase = (
      await post(client, "/api/v1/fabrics/inwards", {
        fabricName: "Concurrent bill",
        unit: "KG",
        inwardDate: today,
        quantity: 1,
        billPending: true,
      })
    ).inward;
    expect((await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today })).status).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await sql(
      "UPDATE fabric_inwards SET rate = 100, bill_status = 'BILLED', billed_at = (SELECT closed_at - interval '1 second' FROM seasons WHERE id = $1::uuid), billed_by = (SELECT started_by FROM seasons WHERE id = $1::uuid) WHERE id = $2::uuid",
      [old.id, purchase.id],
    );
    const rows = await sql(
      "SELECT i.billed_at > s.closed_at AS after_close FROM fabric_inwards i CROSS JOIN seasons s WHERE i.id = $1::uuid AND s.id = $2::uuid",
      [purchase.id, old.id],
    );
    expect(rows.rows[0].after_close).toBe(true);
  });

  it("keeps later lot costs out of the archived costing list", async () => {
    const { owner: client, lotId, articleId } = await stitchedLot();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    expect((await client.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId, rate: 1 })).status).toBe(200);
    const packer = await karigar(client, "Packer", "PACKING_STAFF");
    await post(client, "/api/v1/packing/entries", {
      lotId,
      packerId: packer,
      rate: 0,
      packDate: today,
      lines: [{ sizeLabel: "L", quantity: 10 }],
    });
    const ended = await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today, payAtCut: true });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    const list = async () =>
      (
        (await client.get(`/api/v1/costing/lots?seasonId=${old.id}`)).body.data.lots as {
          id: string;
          total: string;
          pieces: { cut: number; good: number; packed: number };
          perPiece: string | null;
        }[]
      ).find((lot) => lot.id === lotId)!;
    const original = await list();
    expect(original).toBeDefined();
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await post(client, `/api/v1/costing/lots/${lotId}/costs`, {
      kind: "ACCESSORIES",
      amount: 250,
      entryDate: today,
      note: "Later buttons",
    });
    await post(client, "/api/v1/packing/entries", {
      lotId,
      packerId: packer,
      rate: 0,
      packDate: today,
      lines: [{ sizeLabel: "L", quantity: 5 }],
    });
    expect((await list()).total).toBe(original.total);
    expect((await list()).pieces).toEqual(original.pieces);
    expect((await list()).perPiece).toBe(original.perPiece);
    const archivedSheet = (await client.get(`/api/v1/costing/lots/${lotId}?seasonId=${old.id}`)).body.data;
    expect(archivedSheet.lot.total).toBe(original.total);
    expect(archivedSheet.lot.pieces).toEqual(original.pieces);
    expect(archivedSheet.lines.some((line: { description: string }) => line.description === "Later buttons")).toBe(
      false,
    );
    const current = (await client.get(`/api/v1/costing/lots`)).body.data.lots.find(
      (lot: { id: string }) => lot.id === lotId,
    );
    expect(Number(current.total)).toBeCloseTo(Number(original.total) + 250, 2);
  });

  it("keeps a late fabric bill out of the previous season's purchase totals", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const purchase = (
      await post(client, "/api/v1/fabrics/inwards", {
        fabricName: "Pending bill",
        unit: "KG",
        inwardDate: today,
        quantity: 10,
        billPending: true,
      })
    ).inward;
    expect((await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today })).status).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await post(client, `/api/v1/fabrics/inwards/${purchase.id}/bill`, { rate: 100 }, 200);
    const report = (
      await client.get(`/api/v1/reports/fabric-purchases?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)
    ).body.data;
    expect(report.rows).toMatchObject([{ bill: "Pending", rate: null, amount: null }]);
    const summary = (await client.get(`/api/v1/seasons/${old.id}/summary`)).body.data;
    expect(summary.sections.purchases).toMatchObject([{ pendingBills: 1, amount: null }]);
  });

  it("keeps archived dispatches and stock when goods return in the next season", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const imported = (
      await post(client, "/api/v1/godown/imports", {
        importDate: today,
        vendor: "Vendor",
        lines: [{ article: { name: "Tee", code: null }, sizeLabel: "M", quantity: 10, rate: 5 }],
      })
    ).import;
    const articleId = imported.lines[0].article.id as string;
    const dispatch = (
      await post(client, "/api/v1/godown/dispatches", {
        dispatchDate: today,
        party: "Shop",
        lines: [{ articleId, sizeLabel: "M", quantity: 4 }],
      })
    ).dispatch;
    expect((await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today })).status).toBe(200);
    const next = await start(client, { name: "Next", startDate: today });
    expect(next.status).toBe(201);
    await post(client, `/api/v1/godown/dispatches/${dispatch.id}/reverse`, { reason: "Returned" }, 200);
    const report = (await client.get(`/api/v1/reports/dispatches?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`))
      .body.data;
    expect(report.rows).toMatchObject([{ party: "Shop", pieces: 4 }]);
    const oldStock = (await client.get(`/api/v1/godown/stock?asOf=${today}&seasonId=${old.id}`)).body.data;
    const newStock = (await client.get(`/api/v1/godown/stock?asOf=${today}&seasonId=${next.body.data.season.id}`)).body
      .data;
    expect(oldStock.items[0]).toMatchObject({ balance: 6, value: "30.00" });
    expect(newStock.items[0]).toMatchObject({ balance: 10, value: "50.00" });
    const exported = await client.get(`/api/v1/godown/stock/export?asOf=${today}&seasonId=${old.id}`);
    expect(exported.status).toBe(200);
    expect(exported.text).not.toContain("In production");
    expect(exported.text).toContain("Tee");
  });

  it("retains archived cutting in reports after a later reversal", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const fabric = (
      await post(client, "/api/v1/fabrics/inwards", {
        fabricName: "Cut fabric",
        unit: "KG",
        inwardDate: today,
        quantity: 100,
        rate: 500,
      })
    ).inward.fabric.id as string;
    const master = await karigar(client, "Cutter", "CUTTING_MASTER");
    const lot = await cutLot(client, fabric, master, "Polo", "ARCHIVE-CUT");
    const batch = (await sql("SELECT id FROM cutting_batches WHERE lot_id = $1::uuid", [lot.lotId])).rows[0]
      .id as string;
    expect(
      (await client.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId: lot.articleId, rate: 1 })).status,
    ).toBe(200);
    const ended = await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today, payAtCut: true });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    // A closed record is only corrected on request, in the season open today.
    expect((await client.send("post", `/api/v1/cutting-batches/${batch}/reverse`, { reason: "Correction" })).status).toBe(409);
    expect(
      (await client.send("delete", `/api/v1/cutting-batches/${batch}`, { currentSeason: true, reason: "Correction" })).status,
    ).toBe(200);
    const summary = (await client.get(`/api/v1/seasons/${old.id}/summary`)).body.data;
    expect(summary.lots.find((row: { lotId: string }) => row.lotId === lot.lotId)).toMatchObject({ cut: 84 });
    expect(summary.sections.cutting.byItem).toMatchObject([{ pieces: 84 }]);
    const dashboard = (await client.get(`/api/v1/dashboard?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)).body
      .data;
    expect(dashboard.flow.totals.cut).toBe(84);
    const report = (
      await client.get(`/api/v1/reports/fabric-consumption?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)
    ).body.data;
    expect(report.rows).toMatchObject([{ lot: "ARCHIVE-CUT", cuttings: 1 }]);
    const sizes = (await client.get(`/api/v1/reports/size-cutting?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`))
      .body.data;
    expect(sizes.rows.reduce((sum: number, row: { pieces: number }) => sum + row.pieces, 0)).toBe(84);
  });

  it("does not assign a posting to a season that closes while the posting waits", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    let unlock!: () => void;
    let locked!: () => void;
    const acquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const release = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const transition = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('seasons'))`;
        locked();
        await release;
        await tx.$executeRaw`UPDATE seasons SET status = 'CLOSED', end_date = ${today}::date, closed_at = clock_timestamp(), closed_by = started_by WHERE id = ${old.id}::uuid`;
        await tx.$executeRaw`INSERT INTO seasons (name, start_date, status, started_by) SELECT 'Concurrent next', ${today}::date, 'OPEN', started_by FROM seasons WHERE id = ${old.id}::uuid`;
      },
      { timeout: 15000 },
    );
    await acquired;
    const posting = client.send("post", "/api/v1/fabrics/inwards", {
      fabricName: "Concurrent posting",
      unit: "KG",
      inwardDate: today,
      quantity: 1,
      rate: 100,
    });
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        const rows = await sql(
          "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted) AS waiting",
        );
        waiting = rows.rows[0].waiting;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
    } finally {
      unlock();
    }
    await transition;
    const result = await posting;
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    const rows = await sql(
      "SELECT s.name FROM fabric_inwards i JOIN seasons s ON s.id = i.season_id WHERE i.id = $1::uuid",
      [result.body.data.inward.id],
    );
    expect(rows.rows[0].name).toBe("Concurrent next");
  });

  it("retains archived stitching after its receipt is reversed in a later season", async () => {
    const { owner: client, lotId, articleId, receiptId, issueId } = await stitchedLot();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    expect((await client.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId, rate: 1 })).status).toBe(200);
    const ended = await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today, payAtCut: true });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    expect((await client.send("post", `/api/v1/stitching/receipts/${receiptId}/reverse`, { reason: "Correction" })).status).toBe(409);
    expect(
      (await client.send("delete", `/api/v1/stitching/receipts/${receiptId}`, { currentSeason: true, reason: "Correction" })).status,
    ).toBe(200);
    const summary = (await client.get(`/api/v1/seasons/${old.id}/summary`)).body.data;
    expect(summary.lots.find((lot: { lotId: string }) => lot.lotId === lotId)).toMatchObject({ stitched: 81 });
    expect(summary.sections.stitching).toMatchObject([{ good: 81 }]);
    const dashboard = (await client.get(`/api/v1/dashboard?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)).body
      .data;
    expect(dashboard.flow.totals.good).toBe(81);
    expect(dashboard.teams.jogadi).toMatchObject([{ pieces: 81 }]);
    expect(dashboard.rejects).toEqual({ rejected: 1, sentToRework: 2 });
    const report = (await client.get(`/api/v1/reports/jogadi-work?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`))
      .body.data;
    expect(report.rows).toMatchObject([{ good: 81, reject: 1, rework: 2 }]);
    const quality = (
      await client.get(`/api/v1/reports/rework-reject?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)
    ).body.data;
    expect(quality.rows).toMatchObject([{ stage: "Stitching receipt", pieces: 1 }]);
    const detail = (await client.get(`/api/v1/stitching/issues/${issueId}?seasonId=${old.id}`)).body.data.issue;
    expect(detail.receipts).toMatchObject([{ id: receiptId, status: "POSTED", reversal: null }]);
    expect(detail.lines.reduce((sum: number, line: { received: number }) => sum + line.received, 0)).toBe(84);
  });

  it("retains packed pieces in an archived season after a later reversal", async () => {
    const { owner: client, lotId, articleId } = await stitchedLot();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    expect((await client.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId, rate: 1 })).status).toBe(200);
    const packer = await karigar(client, "Puja", "PACKING_STAFF");
    const packed = (
      await post(client, "/api/v1/packing/entries", {
        lotId,
        packerId: packer,
        rate: 1,
        packDate: today,
        lines: [{ sizeLabel: "L", quantity: 10 }],
      })
    ).entry;
    const ended = await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today, payAtCut: true });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    const next = await start(client, { name: "Next", startDate: today });
    expect(next.status).toBe(201);
    expect((await client.send("post", `/api/v1/packing/entries/${packed.id}/reverse`, { reason: "Correction" })).status).toBe(409);
    expect(
      (await client.send("delete", `/api/v1/packing/entries/${packed.id}`, { currentSeason: true, reason: "Correction" })).status,
    ).toBe(200);
    const summary = (await client.get(`/api/v1/seasons/${old.id}/summary`)).body.data;
    expect(summary.sections.packing).toMatchObject([{ pieces: 10 }]);
    expect(summary.lots.find((lot: { lotId: string }) => lot.lotId === lotId)).toMatchObject({ packed: 10 });
    const dashboard = (await client.get(`/api/v1/dashboard?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)).body
      .data;
    expect(dashboard.flow.totals.packed).toBe(10);
    expect(dashboard.teams.packing).toMatchObject([{ pieces: 10 }]);
    expect(dashboard.items.packed).toMatchObject([{ pieces: 10 }]);
    const godown = (await client.get(`/api/v1/godown/stock?asOf=${today}&seasonId=${old.id}`)).body.data;
    expect(godown.items.find((row: { article: { name: string } }) => row.article.name === "Polo")).toMatchObject({
      packed: 10,
      toPack: 71,
      inProduction: 2,
    });
    const entries = (await client.get(`/api/v1/packing/entries?seasonId=${old.id}`)).body.data;
    expect(entries.summary.pieces).toBe(10);
    expect(
      (await client.get(`/api/v1/packing/entries?seasonId=${old.id}&status=POSTED`)).body.data.entries,
    ).toMatchObject([{ id: packed.id, status: "POSTED" }]);
    const lines = (await client.get(`/api/v1/packing/lines?seasonId=${old.id}`)).body.data;
    expect(lines.pieces).toBe(10);
    const staff = (await client.get(`/api/v1/packing/staff?seasonId=${old.id}`)).body.data;
    expect(staff.staff).toMatchObject([{ pieces: 10 }]);
    const carried = (await client.get(`/api/v1/seasons/${next.body.data.season.id}/summary`)).body.data.sections
      .carried;
    expect(carried.find((row: { lotId: string }) => row.lotId === lotId)).toMatchObject({ toPack: 71, leftNow: 83 });
  });

  it("timestamps a reversal after it acquires the season lock", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const purchase = await post(client, "/api/v1/fabrics/inwards", {
      fabricName: "Concurrent fabric",
      unit: "KG",
      inwardDate: today,
      quantity: 1,
      rate: 100,
    });
    expect((await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today })).status).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    // Simulate a request whose application timestamp was captured while the close held the lock.
    await sql(
      "UPDATE fabric_inwards SET reversed_at = (SELECT closed_at - interval '1 second' FROM seasons WHERE id = $1::uuid), reversed_by = (SELECT started_by FROM seasons WHERE id = $1::uuid), reversal_reason = 'Correction' WHERE id = $2::uuid",
      [old.id, purchase.inward.id],
    );
    const rows = await sql(
      "SELECT i.reversed_at > s.closed_at AS after_close FROM fabric_inwards i CROSS JOIN seasons s WHERE i.id = $1::uuid AND s.id = $2::uuid",
      [purchase.inward.id, old.id],
    );
    expect(rows.rows[0].after_close).toBe(true);
  });

  it("keeps archived purchases and imported stock when reversed in the next season", async () => {
    const client = await owner();
    const old = (await start(client, { startDate: daysAgo(1) })).body.data.season;
    const purchase = await post(client, "/api/v1/fabrics/inwards", {
      fabricName: "Archive fabric",
      unit: "KG",
      inwardDate: today,
      quantity: 10,
      rate: 100,
    });
    const imported = await post(client, "/api/v1/godown/imports", {
      importDate: today,
      vendor: "Vendor",
      lines: [{ article: { name: "Archive tee", code: null }, sizeLabel: "M", quantity: 5, rate: 10 }],
    });
    expect((await client.send("post", `/api/v1/seasons/${old.id}/end`, { endDate: today })).status).toBe(200);
    expect((await start(client, { name: "Next", startDate: today })).status).toBe(201);
    await post(client, `/api/v1/fabrics/inwards/${purchase.inward.id}/reverse`, { reason: "Correction" }, 200);
    await post(client, `/api/v1/godown/imports/${imported.import.id}/reverse`, { reason: "Correction" }, 200);
    const summary = (await client.get(`/api/v1/seasons/${old.id}/summary`)).body.data;
    expect(summary.sections.purchases).toMatchObject([{ fabric: "Archive fabric", quantity: 10 }]);
    const report = (
      await client.get(`/api/v1/reports/fabric-purchases?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)
    ).body.data;
    expect(report.rows).toMatchObject([{ fabric: "Archive fabric" }]);
    const dashboard = (await client.get(`/api/v1/dashboard?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)).body
      .data;
    expect(dashboard.fabric).toMatchObject({ purchases: 1, purchasedAmount: "1000.00" });
    const stock = (await client.get(`/api/v1/godown/stock?asOf=${today}&seasonId=${old.id}`)).body.data;
    expect(stock.items.find((row: { article: { name: string } }) => row.article.name === "Archive tee")).toMatchObject({
      balance: 5,
      value: "50.00",
    });
    const imports = (
      await client.get(`/api/v1/reports/vendor-imports?from=${daysAgo(1)}&to=${today}&seasonId=${old.id}`)
    ).body.data;
    expect(imports.rows).toMatchObject([{ item: "Archive tee", status: "Posted", pieces: 5 }]);
    const register = (await client.get(`/api/v1/godown/imports?seasonId=${old.id}&status=POSTED`)).body.data;
    expect(register.summary).toMatchObject({ pieces: 5, amount: "50.00" });
    expect(register.imports).toMatchObject([{ id: imported.import.id, status: "POSTED", reversal: null }]);
    const detail = (await client.get(`/api/v1/godown/imports/${imported.import.id}?seasonId=${old.id}`)).body.data
      .import;
    expect(detail).toMatchObject({ status: "POSTED", reversal: null });
  });

  it("records the season of each posting so it does not change when another season starts", async () => {
    const client = await owner();
    const first = (await start(client, { name: "First season", startDate: daysAgo(5) })).body.data.season;
    const purchase = (fabricName: string, inwardDate: string) =>
      client.send("post", "/api/v1/fabrics/inwards", {
        fabricName,
        unit: "KG",
        inwardDate,
        quantity: 10,
        rate: 100,
      });
    expect((await purchase("Old season fabric", daysAgo(2))).status).toBe(201);
    expect((await client.send("post", `/api/v1/seasons/${first.id}/end`, { endDate: daysAgo(1) })).status).toBe(200);
    const second = (await start(client, { name: "Next season", startDate: today })).body.data.season;
    expect((await purchase("New season fabric", today)).status).toBe(201);

    const rows = await sql(`SELECT f.name, i.season_id::text AS season_id
      FROM fabric_inwards i JOIN fabrics f ON f.id = i.fabric_id ORDER BY f.name`);
    expect(rows.rows).toEqual([
      { name: "New season fabric", season_id: second.id },
      { name: "Old season fabric", season_id: first.id },
    ]);
  });

  it("assigns pre-existing postings to the first season covering them", async () => {
    const client = await owner();
    const purchase = await client.send("post", "/api/v1/fabrics/inwards", {
      fabricName: "Existing fabric",
      unit: "KG",
      inwardDate: daysAgo(2),
      quantity: 10,
      rate: 100,
    });
    expect(purchase.status).toBe(201);
    const first = await start(client, { startDate: daysAgo(5) });
    expect(first.status).toBe(201);
    const rows = await sql("SELECT season_id::text FROM fabric_inwards");
    expect(rows.rows[0].season_id).toBe(first.body.data.season.id);
  });

  it("separates same-day purchases across a season transition", async () => {
    const client = await owner();
    const oldSeason = (await start(client, { name: "First season", startDate: daysAgo(1) })).body.data.season;
    const purchase = (fabricName: string, quantity: number) =>
      client.send("post", "/api/v1/fabrics/inwards", {
        fabricName,
        unit: "KG",
        inwardDate: today,
        quantity,
        rate: 100,
      });
    const importItems = (quantity: number, rate: number) =>
      client.send("post", "/api/v1/godown/imports", {
        importDate: today,
        vendor: "Vendor",
        lines: [{ article: { name: "Season Tee", code: null }, sizeLabel: "M", quantity, rate }],
      });
    expect((await purchase("Before transition", 10)).status).toBe(201);
    expect((await importItems(5, 10)).status).toBe(201);
    expect((await client.send("post", `/api/v1/seasons/${oldSeason.id}/end`, { endDate: today })).status).toBe(200);
    const nextSeason = await start(client, { name: "Next season", startDate: today });
    expect(nextSeason.status, JSON.stringify(nextSeason.body)).toBe(201);
    expect((await purchase("After transition", 20)).status).toBe(201);
    expect((await importItems(7, 20)).status).toBe(201);
    const oldSummary = (await client.get(`/api/v1/seasons/${oldSeason.id}/summary`)).body.data;
    const newSummary = (await client.get(`/api/v1/seasons/${nextSeason.body.data.season.id}/summary`)).body.data;
    expect(oldSummary.sections.purchases.map((row: { fabric: string }) => row.fabric)).toEqual(["Before transition"]);
    expect(newSummary.sections.purchases.map((row: { fabric: string }) => row.fabric)).toEqual(["After transition"]);
    const oldList = (await client.get(`/api/v1/fabrics/inwards?seasonId=${oldSeason.id}`)).body.data;
    const newList = (await client.get(`/api/v1/fabrics/inwards?seasonId=${nextSeason.body.data.season.id}`)).body.data;
    expect(oldList.inwards.map((row: { fabric: { name: string } }) => row.fabric.name)).toEqual(["Before transition"]);
    expect(newList.inwards.map((row: { fabric: { name: string } }) => row.fabric.name)).toEqual(["After transition"]);
    const oldStock = (await client.get(`/api/v1/fabrics?asOf=${today}&seasonId=${oldSeason.id}`)).body.data;
    expect(oldStock.fabrics.map((row: { name: string }) => row.name)).toContain("Before transition");
    expect(oldStock.fabrics.map((row: { name: string }) => row.name)).not.toContain("After transition");
    const oldGodown = (
      await client.get(`/api/v1/godown/stock?asOf=${today}&from=${daysAgo(1)}&seasonId=${oldSeason.id}`)
    ).body.data;
    const tee = oldGodown.items.find((row: { article: { name: string } }) => row.article.name === "Season Tee");
    expect(tee).toMatchObject({ balance: 5, value: "50.00" });
    const oldReport = (
      await client.get(`/api/v1/reports/fabric-purchases?from=${daysAgo(1)}&to=${today}&seasonId=${oldSeason.id}`)
    ).body.data;
    expect(oldReport.rows.map((row: { fabric: string }) => row.fabric)).toEqual(["Before transition"]);
    const oldDashboard = (await client.get(`/api/v1/dashboard?from=${daysAgo(1)}&to=${today}&seasonId=${oldSeason.id}`))
      .body.data;
    const newDashboard = (
      await client.get(`/api/v1/dashboard?from=${today}&to=${today}&seasonId=${nextSeason.body.data.season.id}`)
    ).body.data;
    expect(oldDashboard.fabric).toMatchObject({ purchases: 1, purchasedAmount: "1000.00" });
    expect(newDashboard.fabric).toMatchObject({ purchases: 1, purchasedAmount: "2000.00" });
    expect(
      (
        await client.send("post", "/api/v1/fabrics/inwards", {
          fabricName: "Future pending",
          unit: "KG",
          inwardDate: today,
          quantity: 2,
          billPending: true,
        })
      ).status,
    ).toBe(201);
    const oldWithCarried = (
      await client.get(`/api/v1/fabrics/inwards?seasonId=${oldSeason.id}&carried=1&dateFrom=${today}&dateTo=${today}`)
    ).body.data;
    expect(oldWithCarried.inwards.map((row: { fabric: { name: string } }) => row.fabric.name)).toEqual([
      "Before transition",
    ]);
  });

  it("are started, edited and ended by hand: one open at a time, with adjacent dates", async () => {
    const client = await owner();
    const empty = (await client.get("/api/v1/seasons")).body.data;

    expect(empty).toMatchObject({ seasons: [], current: null, next: { lastEnd: null } });

    const summer = await start(client, {});

    expect(summer.status, JSON.stringify(summer.body)).toBe(201);
    expect(summer.body.data.season).toMatchObject({
      name: "Summer 2082",
      status: "OPEN",
      startDate: daysAgo(60),
      endDate: null,
      days: 61,
      startedBy: "Olivia Owner",
    });

    const id = summer.body.data.season.id as string;

    // Only one open season, and the next is never started for you.
    expect((await start(client, { name: "Winter 2082" })).body.error.message).toMatch(/Summer 2082 is still open/);

    const renamed = await client.send("patch", `/api/v1/seasons/${id}`, { name: "Garmi 2082", notes: "Renamed" });

    expect(renamed.body.data.season).toMatchObject({ name: "Garmi 2082", notes: "Renamed" });
    expect((await client.send("patch", `/api/v1/seasons/${id}`, { name: "" })).status).toBe(400);
    expect((await client.send("post", `/api/v1/seasons/${id}/end`, { endDate: daysAgo(61) })).status).toBe(400);

    const ended = await client.send("post", `/api/v1/seasons/${id}/end`, { endDate: daysAgo(10) });

    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.data.season).toMatchObject({ status: "CLOSED", endDate: daysAgo(10), days: 51 });
    expect((await client.send("post", `/api/v1/seasons/${id}/end`, {})).status).toBe(409);
    expect((await client.send("patch", `/api/v1/seasons/${id}`, { name: "Late" })).status).toBe(409);

    // With none open, nothing can be posted.
    const blocked = await client.send("post", "/api/v1/fabrics/inwards", {
      fabricName: "Jersey",
      unit: "KG",
      inwardDate: today,
      quantity: 10,
      rate: 100,
    });

    expect(blocked.status).toBe(409);
    // A code of its own, so the web app can offer to start the next season.
    expect(blocked.body.error).toEqual({
      code: "SEASON_NOT_OPEN",
      message: "No season is open. Start the next season on the Seasons page first.",
    });

    // A date inside the season that just ended says the same: there is no current season to use.
    const inEnded = await client.send("post", "/api/v1/fabrics/inwards", {
      fabricName: "Jersey",
      unit: "KG",
      inwardDate: daysAgo(20),
      quantity: 10,
      rate: 100,
    });

    expect(inEnded.status).toBe(409);
    expect(inEnded.body.error.code).toBe("SEASON_NOT_OPEN");

    // The next can start on any day (even inside the last season), under a name of its own.
    const list = (await client.get("/api/v1/seasons")).body.data;

    expect(list.next).toMatchObject({ lastEnd: daysAgo(10), suggestedStart: daysAgo(10), lastName: "Garmi 2082" });
    expect((await start(client, { name: "garmi 2082", startDate: daysAgo(9) })).status).toBe(400);

    const winter = await start(client, { name: "Winter 2082", startDate: daysAgo(9) });

    expect(winter.status, JSON.stringify(winter.body)).toBe(201);

    const seasons = (await client.get("/api/v1/seasons")).body.data;

    expect(seasons.seasons.map((season: { name: string }) => season.name)).toEqual(["Winter 2082", "Garmi 2082"]);
    expect(seasons.current.name).toBe("Winter 2082");

    const events = await sql(
      "SELECT event_type FROM audit_events WHERE event_type LIKE 'SEASON_%' ORDER BY created_at",
    );

    expect(events.rows.map((row: { event_type: string }) => row.event_type)).toEqual([
      "SEASON_STARTED",
      "SEASON_UPDATED",
      "SEASON_ENDED",
      "SEASON_STARTED",
    ]);
  });

  it("cannot end before work already posted, and the first season is offered to cover it", async () => {
    const { owner: client } = await stitchedLot();
    const next = (await client.get("/api/v1/seasons")).body.data.next;

    expect(next).toMatchObject({ lastEnd: null, firstPosting: today, suggestedStart: today });

    const id = (await start(client, {})).body.data.season.id as string;
    const early = await client.send("post", `/api/v1/seasons/${id}/end`, { endDate: daysAgo(1) });

    expect(early.status).toBe(400);
    expect(early.body.error.details.endDate[0]).toBe(
      `Work in Summer 2082 is dated up to ${formatDay(today, "AD")}. End the season on or after that date.`,
    );

    // Work in hand carries on (it never blocks): the same counts as the dashboard's pipeline.
    const pipeline = (await client.get("/api/v1/dashboard")).body.data.pipeline;
    const inHand = (await client.get(`/api/v1/seasons/${id}/close-check`)).body.data.inHand as Record<string, number>;

    expect(inHand).toEqual({ ...pipeline, pendingBills: expect.any(Number) });
    expect(inHand.withTeams! + inHand.toPack! + inHand.inGodown!).toBeGreaterThan(0);

    // The cutting master's season pay needs the item's rate before the season can end.
    const noRate = await client.send("post", `/api/v1/seasons/${id}/end`, {});

    expect(noRate.status).toBe(409);
    expect(noRate.body.error.message).toBe("Set the cutting rate first for: Polo (Cutter).");

    const articleId = (await sql("SELECT id FROM articles")).rows[0].id as string;

    expect((await client.send("put", `/api/v1/seasons/${id}/rates`, { articleId, rate: 1 })).status).toBe(200);
    expect((await client.send("post", `/api/v1/seasons/${id}/end`, {})).status).toBe(200);
    expect((await client.get(`/api/v1/seasons/${id}/close-check`)).body.data.inHand).toBeNull();
  });

  it("lock a closed season's dates in every part of the system; today's work goes on", async () => {
    const { owner: client, lotId, articleId, teamId, ram, fabricId, masterId } = await stitchedLot();

    await openSeason("Summer 2082", daysAgo(40));
    await closeOpenSeason(daysAgo(20));
    await openSeason("Winter 2082", daysAgo(19));

    const closed = daysAgo(25);
    const packer = await karigar(client, "Puja", "PACKING_STAFF");
    const rework = (await client.get("/api/v1/stitching/rework")).body.data.items[0] as { id: string };
    const attempts: [string, string, object][] = [
      [
        "fabric purchase",
        "/api/v1/fabrics/inwards",
        { fabricName: "Rib", unit: "KG", inwardDate: closed, quantity: 5, rate: 100 },
      ],
      [
        "payment",
        "/api/v1/payments/entries",
        { karigarId: ram, type: "PAYMENT", amount: 100, entryDate: closed, method: "CASH" },
      ],
      [
        "cutting",
        "/api/v1/production-lots",
        {
          lotNumber: "LOT-9",
          article: { name: "Polo" },
          fabricId,
          productionDate: closed,
          targetQuantity: null,
          cutting: {
            cuttingMasterId: masterId,
            cuttingDate: closed,
            marker: { measuredPalaKg: "2.130", weightSource: "MEASURED", repetitionsPerLayer: 1 },
            sizes: [{ label: "M", piecesPerPala: 1 }],
            colours: [{ name: "Black", rolls: [{ issuedKg: "5" }] }],
          },
        },
      ],
      ["rework", `/api/v1/stitching/rework/${rework.id}/resolve`, { resolvedOn: closed, recovered: 1, failed: 0 }],
      [
        "packing",
        "/api/v1/packing/entries",
        { lotId, packerId: packer, rate: 1, packDate: closed, lines: [{ sizeLabel: "M", quantity: 5 }] },
      ],
      [
        "lot cost",
        `/api/v1/costing/lots/${lotId}/costs`,
        { kind: "ACCESSORIES", amount: 10, entryDate: closed, note: "Buttons" },
      ],
      [
        "import",
        "/api/v1/godown/imports",
        {
          importDate: closed,
          vendor: "Sharma",
          billNo: null,
          notes: null,
          lines: [{ article: { id: articleId }, sizeLabel: "M", quantity: 1, rate: 10 }],
        },
      ],
      [
        "wastage items",
        "/api/v1/wastage/entries",
        {
          entryDate: closed,
          operation: "Full stitching",
          rate: null,
          teamId,
          lines: [{ article: { name: "Baba set", code: null }, sizeLabel: "M", quantity: 1 }],
        },
      ],
    ];

    for (const [what, url, body] of attempts) {
      const res = await client.send("post", url, body);

      expect(res.status, `${what}: ${JSON.stringify(res.body)}`).toBe(409);
      // A season is open, so this is a refused date, not a missing season.
      expect(res.body.error.code, what).toBe("CONFLICT");
      expect(res.body.error.message, what).toMatch(
        /^Summer 2082 is closed, so nothing can be dated .+\. Use a date in the current season; corrections go in today\.$/,
      );
    }

    // A gap before the open season is refused too, saying when it started.
    const gap = await client.send("post", "/api/v1/payments/entries", {
      karigarId: ram,
      type: "PAYMENT",
      amount: 100,
      entryDate: daysAgo(60),
      method: "CASH",
    });

    expect(gap.status).toBe(409);
    expect(gap.body.error.message).toMatch(/is before Winter 2082 started/);

    // Nothing was half-posted, and today's work in the open season goes through.
    expect(
      (await sql("SELECT count(*)::int AS n FROM karigar_ledger WHERE entry_date < $1", [daysAgo(19)])).rows[0].n,
    ).toBe(0);
    expect(
      (
        await client.send("post", "/api/v1/payments/entries", {
          karigarId: ram,
          type: "PAYMENT",
          amount: 100,
          entryDate: today,
          method: "CASH",
        })
      ).status,
    ).toBe(201);
  });

  it("let a closed season's documents be reversed and their pending rates set: both land today", async () => {
    const { owner: client, lotId, ram } = await stitchedLot();

    // Summer is open while these are posted 25 days ago; then it ends 20 days ago.
    await openSeason("Summer 2082", daysAgo(40));

    const packer = await karigar(client, "Puja", "PACKING_STAFF");
    const paid = (
      await post(client, "/api/v1/payments/entries", {
        karigarId: ram,
        type: "PAYMENT",
        amount: 100,
        entryDate: daysAgo(25),
        method: "CASH",
      })
    ).entry as { id: string };
    const packed = (
      await post(client, "/api/v1/packing/entries", {
        lotId,
        packerId: packer,
        rate: null,
        packDate: daysAgo(25),
        lines: [{ sizeLabel: "M", quantity: 10 }],
      })
    ).entry as { id: string };

    await closeOpenSeason(daysAgo(20));
    await openSeason("Winter 2082", daysAgo(19));
    await post(client, `/api/v1/payments/entries/${paid.id}/reverse`, { reason: "Paid twice" }, 200);
    await post(client, `/api/v1/packing/entries/${packed.id}/rate`, { rate: 2 }, 200);

    const rows = await sql(
      `SELECT type, entry_date::text AS day FROM karigar_ledger
       WHERE type IN ('ENTRY_REVERSAL', 'EARNING') AND source_type IN ('MANUAL', 'PACKING') ORDER BY seq`,
    );

    expect(rows.rows).toEqual([
      { type: "ENTRY_REVERSAL", day: today },
      { type: "EARNING", day: today },
    ]);
    // The documents themselves keep their dates in Summer.
    expect((await sql("SELECT pack_date::text AS day FROM packing_entries")).rows[0].day).toBe(daysAgo(25));
  });

  it("refuse anyone signed out, writes without the CSRF token, and odd input", async () => {
    const client = await owner();
    const id = (await start(client, {})).body.data.season.id as string;
    const anonymous = new TestClient();

    expect((await anonymous.get("/api/v1/seasons")).status).toBe(401);
    expect((await anonymous.send("post", `/api/v1/seasons/${id}/end`, {})).status).toBe(401);

    // Signed in, but no CSRF token: refused before anything runs.
    const forged = await client.agent.post(`/api/v1/seasons/${id}/end`).send({});

    expect(forged.status).toBe(403);
    expect((await client.get(`/api/v1/seasons/${id}`)).body.data.season.status).toBe("OPEN");

    // Bad ids, unknown fields, impossible dates and injection-shaped text are refused or stored as text.
    expect((await client.get("/api/v1/seasons/not-a-uuid")).status).toBe(400);
    expect((await client.get("/api/v1/seasons/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await client.send("patch", `/api/v1/seasons/${id}`, { status: "CLOSED" })).status).toBe(400);
    expect((await client.send("post", `/api/v1/seasons/${id}/end`, { endDate: "2026-02-30" })).status).toBe(400);
    expect((await client.send("post", `/api/v1/seasons/${id}/end`, { endDate: "31/12/2025" })).status).toBe(400);
    expect((await start(client, { kind: "SUMMER" })).status).toBe(400);

    const sly = await client.send("patch", `/api/v1/seasons/${id}`, { name: "Robert'); DROP TABLE seasons;--" });

    expect(sly.status).toBe(200);
    expect(sly.body.data.season.name).toBe("Robert'); DROP TABLE seasons;--");
    expect((await sql("SELECT count(*)::int AS n FROM seasons")).rows[0].n).toBe(1);

    // Season reads that take dates validate them too.
    expect((await client.get("/api/v1/fabrics?asOf=yesterday")).status).toBe(400);
    expect((await client.get("/api/v1/godown/stock?asOf=2026-13-40")).status).toBe(400);
    expect((await client.get("/api/v1/payments/people?asOf=1;select")).status).toBe(400);
  });

  it("let only one of two simultaneous starts through", async () => {
    const client = await owner();
    const results = await Promise.all([start(client, { name: "Summer 2082" }), start(client, { name: "Winter 2082" })]);

    expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
    expect((await sql("SELECT count(*)::int AS n FROM seasons WHERE status = 'OPEN'")).rows[0].n).toBe(1);
  });

  it("are seen by production staff and started or ended only by the Owner and Admin", async () => {
    await owner();
    await createUser({ email: "manager@garment.test", role: "MANAGER" });

    const manager = await loggedInClient("manager@garment.test");

    expect((await manager.get("/api/v1/seasons")).status).toBe(200);
    expect((await start(manager, {})).status).toBe(403);
  });
});
