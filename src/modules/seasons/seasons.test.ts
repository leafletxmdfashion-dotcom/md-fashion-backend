import { beforeEach, describe, expect, it } from "vitest";

import { karigar, post, stitchedLot, today } from "../../test/fixtures";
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
  it("are started, edited and ended by hand: one open at a time, never overlapping", async () => {
    const client = await owner();
    const empty = (await client.get("/api/v1/seasons")).body.data;

    expect(empty).toMatchObject({ seasons: [], current: null, next: { earliestStart: null } });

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
    expect(blocked.body.error.message).toBe("No season is open. Start the next season on the Seasons page first.");

    // The next starts after the last one ended, under a name of its own.
    const list = (await client.get("/api/v1/seasons")).body.data;

    expect(list.next).toMatchObject({ earliestStart: daysAgo(9), suggestedStart: daysAgo(9), lastName: "Garmi 2082" });
    expect((await start(client, { name: "Winter 2082", startDate: daysAgo(10) })).status).toBe(400);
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

    expect(next).toMatchObject({ earliestStart: null, firstPosting: today, suggestedStart: today });

    const id = (await start(client, {})).body.data.season.id as string;
    const early = await client.send("post", `/api/v1/seasons/${id}/end`, { endDate: daysAgo(1) });

    expect(early.status).toBe(400);
    expect(early.body.error.details.endDate[0]).toBe(
      `Work is posted up to ${today}. End the season on or after that date.`,
    );

    // The cutting master's season pay needs the item's rate before the season can end.
    const noRate = await client.send("post", `/api/v1/seasons/${id}/end`, {});

    expect(noRate.status).toBe(409);
    expect(noRate.body.error.message).toBe("Set the cutting rate first for: Polo (Cutter).");

    const articleId = (await sql("SELECT id FROM articles")).rows[0].id as string;

    expect((await client.send("put", `/api/v1/seasons/${id}/rates`, { articleId, rate: 1 })).status).toBe(200);
    expect((await client.send("post", `/api/v1/seasons/${id}/end`, {})).status).toBe(200);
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
    expect((await client.send("post", `/api/v1/seasons/${id}/end`, { endDate: "2999-01-01" })).status).toBe(400);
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
