import { beforeEach, describe, expect, it } from "vitest";

import { cutLot, karigar, packingTeam, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

// Raw rows are untyped; the caller reads the columns it selected.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rows = async (query: string, params: unknown[] = []) => (await sql(query, params)).rows as Record<string, any>[];

interface Issue {
  id: string;
  operation: string;
  notes: string | null;
  lines: { id: string; sizeLabel: string; quantity: number; received: number }[];
  receipts: { id: string; number: number; status: string; good: number; earning: string | null }[];
}

const lineOf = (issue: Issue, size: string) => issue.lines.find((line) => line.sizeLabel === size)!;
const getIssue = async (client: TestClient, id: string) =>
  (await client.get(`/api/v1/stitching/issues/${id}`)).body.data.issue as Issue;

/** The fixture receipt (S 20 + 1 reject, M 40 + 2 rework, L 21) with its lines replaced. */
const receiptBody = (issue: Issue, lines: Record<string, { good: number; rework?: number; reject?: number }>) => ({
  receiptDate: today,
  lines: Object.entries(lines).map(([size, line]) => ({
    issueLineId: lineOf(issue, size).id,
    good: line.good,
    rework: line.rework ?? 0,
    reject: line.reject ?? 0,
    ...(line.reject ? { rejectReason: "Hole or tear" } : {}),
  })),
});

const pay = async () =>
  rows(
    `SELECT k.name, sum(l.amount)::text AS amount FROM karigar_ledger l JOIN karigars k ON k.id = l.karigar_id
     WHERE l.source_type = 'STITCHING' GROUP BY k.name ORDER BY k.name`,
  );

describe("edit a stitching receipt", () => {
  it("replaces lines under the same number and re-posts pay once", async () => {
    const lot = await stitchedLot();
    const before = await getIssue(lot.owner, lot.issueId);

    const res = await lot.owner.send(
      "patch",
      `/api/v1/stitching/receipts/${lot.receiptId}`,
      receiptBody(before, { S: { good: 21 }, M: { good: 42 }, L: { good: 20, reject: 1 } }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const issue = res.body.data.issue as Issue;

    // One receipt shows: the corrected one, same number, new row.
    expect(issue.receipts).toHaveLength(1);
    expect(issue.receipts[0]).toMatchObject({ number: before.receipts[0]!.number, status: "POSTED", good: 83, earning: "830.00" });
    expect(issue.receipts[0]!.id).not.toBe(lot.receiptId);
    expect(issue.lines.map((line) => line.received)).toEqual([21, 42, 21]);

    expect(
      await rows("SELECT revision, status, replaces_id IS NOT NULL AS replaces FROM stitching_receipts ORDER BY revision"),
    ).toEqual([
      { revision: 0, status: "REVERSED", replaces: false },
      { revision: 1, status: "POSTED", replaces: true },
    ]);
    // 810 paid, 810 taken back, 830 paid: each of the two gets 415 in the end.
    expect(await pay()).toEqual([
      { name: "Ram", amount: "415.00" },
      { name: "Sita", amount: "415.00" },
    ]);
    expect((await rows("SELECT sum(amount)::text AS cost FROM lot_costs WHERE kind = 'STITCHING_LABOUR'"))[0]!.cost).toBe("830.00");
    // The old receipt's rework is gone with it; the new one has none.
    expect(await rows("SELECT status, quantity FROM rework_items ORDER BY status")).toEqual([{ status: "CANCELLED", quantity: 2 }]);

    const audit = await rows("SELECT metadata FROM audit_events WHERE event_type = 'STITCHING_RECEIPT_EDITED'");

    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({ replacesId: lot.receiptId, receiptId: issue.receipts[0]!.id, good: 83 });

    // The version that was replaced cannot be edited again.
    const stale = await lot.owner.send(
      "patch",
      `/api/v1/stitching/receipts/${lot.receiptId}`,
      receiptBody(before, { S: { good: 21 }, M: { good: 42 }, L: { good: 21 } }),
    );

    expect(stale.status).toBe(409);
  });

  it("cannot leave fewer Good pieces than are packed, and never takes more than was issued", async () => {
    const lot = await stitchedLot();
    const packTeam = await packingTeam(lot.owner, "Packers", [await karigar(lot.owner, "Gita", "PACKING_STAFF")]);

    await post(lot.owner, "/api/v1/packing/entries", {
      lotId: lot.lotId,
      teamId: packTeam,
      rate: 2,
      packDate: today,
      lines: [{ sizeLabel: "S", quantity: 15 }],
    });

    const issue = await getIssue(lot.owner, lot.issueId);
    const edit = (lines: Parameters<typeof receiptBody>[1]) =>
      lot.owner.send("patch", `/api/v1/stitching/receipts/${lot.receiptId}`, receiptBody(issue, lines));

    const short = await edit({ S: { good: 10, reject: 11 }, M: { good: 40, rework: 2 }, L: { good: 21 } });

    expect(short.status).toBe(409);
    expect(short.body.error.message).toMatch(/packed/);

    const over = await edit({ S: { good: 22 }, M: { good: 40, rework: 2 }, L: { good: 21 } });

    expect(over.status).toBe(400);
    // Nothing moved in either refusal.
    expect(await rows("SELECT status, good FROM stitching_receipts")).toEqual([{ status: "POSTED", good: 81 }]);

    // Still covering the packing: allowed, although packing sits on this receipt.
    const fine = await edit({ S: { good: 16, reject: 5 }, M: { good: 40, rework: 2 }, L: { good: 21 } });

    expect(fine.status, JSON.stringify(fine.body)).toBe(200);
    expect((fine.body.data.issue as Issue).receipts[0]).toMatchObject({ good: 77 });
  });

  it("needs Edit & delete for stitching, and hides pay without See prices", async () => {
    const lot = await stitchedLot();
    const issue = await getIssue(lot.owner, lot.issueId);
    const body = receiptBody(issue, { S: { good: 21 }, M: { good: 42 }, L: { good: 21 } });

    await createUser({ email: "viewer@garment.test", role: "VIEWER", name: "Vik Viewer" });

    const viewer = await loggedInClient("viewer@garment.test");

    expect((await viewer.send("patch", `/api/v1/stitching/receipts/${lot.receiptId}`, body)).status).toBe(403);
    expect((await viewer.send("patch", `/api/v1/stitching/issues/${lot.issueId}`, { operation: "Hem", notes: null })).status).toBe(403);
  });
});

describe("edit a stitching issue", () => {
  /** LOT-1 cut (S21 M42 L21, Black + Blue); 10 S issued to Team Ram, nothing received. */
  async function issued() {
    await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });

    const owner = await loggedInClient("owner@garment.test");
    const fabricId = (
      await post(owner, "/api/v1/fabrics/inwards", { fabricName: "Jersey", unit: "KG", inwardDate: today, quantity: 100, rate: 500 })
    ).inward.fabric.id as string;
    const lot = await cutLot(owner, fabricId, await karigar(owner, "Cutter", "CUTTING_MASTER"), "Polo", "LOT-1");
    const teamId = (
      await post(owner, "/api/v1/teams", {
        name: "Team Ram",
        members: [{ karigarId: await karigar(owner, "Ram") }, { karigarId: await karigar(owner, "Sita") }],
      })
    ).team.id as string;
    const issue = (
      await post(owner, "/api/v1/stitching/issues", {
        lotId: lot.lotId,
        operation: "Full stitching",
        rate: 10,
        issueDate: today,
        teams: [{ teamId, lines: [{ sizeLabel: "S", quantity: 10 }] }],
      })
    ).issues[0] as Issue;

    return { owner, issue, ...lot };
  }

  const waiting = async () =>
    Number((await rows("SELECT sum(available_for_stitching) AS n FROM cutting_outputs WHERE size_label = 'S'"))[0]!.n);
  const held = async () =>
    rows(
      `SELECT o.colour_name AS colour, a.quantity FROM stitching_issue_allocations a
       JOIN cutting_outputs o ON o.id = a.cutting_output_id ORDER BY a.position`,
    );
  const edit = (client: TestClient, issue: Issue, quantity: number, extra: object = {}) =>
    client.send("patch", `/api/v1/stitching/issues/${issue.id}`, {
      operation: issue.operation,
      notes: issue.notes,
      lines: [{ id: lineOf(issue, "S").id, quantity }],
      ...extra,
    });

  it("changes the work and notes, and moves unreceived pieces to and from the exact cut outputs", async () => {
    const { owner, issue } = await issued();

    expect(await waiting()).toBe(11);

    const before = await held();
    const more = await edit(owner, issue, 18, { operation: "Hemming", notes: "Rush" });

    expect(more.status, JSON.stringify(more.body)).toBe(200);
    expect(more.body.data.issue).toMatchObject({ id: issue.id, operation: "Hemming", notes: "Rush" });
    expect(lineOf(more.body.data.issue as Issue, "S").quantity).toBe(18);
    expect(await waiting()).toBe(3);
    expect((await held()).reduce((sum, row) => sum + Number(row.quantity), 0)).toBe(18);

    const fewer = await edit(owner, issue, 10);

    expect(fewer.status, JSON.stringify(fewer.body)).toBe(200);
    expect(await waiting()).toBe(11);
    // Back where it started: the same outputs hold the same pieces.
    expect(await held()).toEqual(before);

    const audit = await rows("SELECT metadata FROM audit_events WHERE event_type = 'STITCHING_ISSUE_EDITED' ORDER BY created_at");

    expect(audit).toHaveLength(2);
    expect(audit[0]!.metadata).toMatchObject({ issueId: issue.id, before: { operation: "Full stitching", pieces: 10 }, after: { operation: "Hemming", pieces: 18 } });
  });

  it("refuses more than is waiting, fewer than came back, and a deleted issue", async () => {
    const { owner, issue } = await issued();

    const over = await edit(owner, issue, 22);

    expect(over.status).toBe(400);
    expect(JSON.stringify(over.body.error)).toMatch(/Only 11 pieces more/);

    await post(owner, `/api/v1/stitching/issues/${issue.id}/receipts`, {
      receiptDate: today,
      lines: [{ issueLineId: lineOf(issue, "S").id, good: 4, rework: 0, reject: 0 }],
    });

    const under = await edit(owner, issue, 3);

    expect(under.status).toBe(400);
    expect(JSON.stringify(under.body.error)).toMatch(/4 pieces have already come back/);
    // Down to exactly what came back is fine: the issue is then complete.
    expect((await edit(owner, issue, 4)).status).toBe(200);
    expect(await waiting()).toBe(17);

    const other = await issued2(owner, issue);

    expect((await owner.send("delete", `/api/v1/stitching/issues/${other.id}`, {})).status).toBe(200);
    expect((await edit(owner, other, 2)).status).toBe(409);
  });

  /** A second issue of the same lot: 5 S more. */
  async function issued2(owner: TestClient, first: Issue) {
    const lotId = (await rows("SELECT lot_id FROM stitching_issues WHERE id = $1", [first.id]))[0]!.lot_id as string;
    const solo = await karigar(owner, "Hari");

    return (
      await post(owner, "/api/v1/stitching/issues", {
        lotId,
        operation: "Full stitching",
        rate: 10,
        issueDate: today,
        teams: [{ karigarId: solo, lines: [{ sizeLabel: "S", quantity: 5 }] }],
      })
    ).issues[0] as Issue;
  }
});

describe("edit a stitching issue: rate, date and who does the work", () => {
  const daysAgo = (days: number) => {
    const date = new Date(`${today}T00:00:00Z`);

    date.setUTCDate(date.getUTCDate() - days);

    return date.toISOString().slice(0, 10);
  };
  const patch = (client: TestClient, issue: Issue, extra: object) =>
    client.send("patch", `/api/v1/stitching/issues/${issue.id}`, {
      operation: issue.operation,
      notes: issue.notes,
      lines: issue.lines.map((line) => ({ id: line.id, quantity: line.quantity })),
      ...extra,
    });
  const rateOf = async (client: TestClient, id: string) =>
    ((await getIssue(client, id)) as Issue & { rate: string | null }).rate;

  it("changes the rate from the same form: paid work is re-priced once, with a reason", async () => {
    const lot = await stitchedLot();
    const issue = await getIssue(lot.owner, lot.issueId);

    // The same rate sent back (the form always sends it) changes nothing and needs no reason.
    expect((await patch(lot.owner, issue, { rate: 10 })).status).toBe(200);
    expect(await rows("SELECT 1 FROM audit_events WHERE event_type = 'STITCHING_RATE_SET'")).toHaveLength(0);

    // 81 Good pieces were paid at Rs 10: a new rate moves real money, so it says why.
    const silent = await patch(lot.owner, issue, { rate: 12 });

    expect(silent.status).toBe(400);
    expect(silent.body.error.details).toHaveProperty("rateReason");

    const raised = await patch(lot.owner, issue, { rate: 12, rateReason: "Agreed a better rate", operation: "Hemming" });

    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect(raised.body.data.issue).toMatchObject({ rate: "12.00", operation: "Hemming" });
    // 81 × 12 = 972, split between the two: the first pay plus the difference posted for the new rate.
    expect(
      await rows(
        `SELECT k.name, sum(l.amount)::text AS amount FROM karigar_ledger l JOIN karigars k ON k.id = l.karigar_id
         GROUP BY k.name ORDER BY k.name`,
      ),
    ).toEqual([
      { name: "Ram", amount: "486.00" },
      { name: "Sita", amount: "486.00" },
    ]);
    expect((await rows("SELECT sum(amount)::text AS cost FROM lot_costs WHERE kind = 'STITCHING_LABOUR'"))[0]!.cost).toBe("972.00");
    expect(await rows("SELECT 1 FROM audit_events WHERE event_type = 'STITCHING_RATE_SET'")).toHaveLength(1);
  });

  it("changes the date and who does the work while nothing has come back", async () => {
    await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });

    const owner = await loggedInClient("owner@garment.test");
    const fabricId = (
      await post(owner, "/api/v1/fabrics/inwards", { fabricName: "Jersey", unit: "KG", inwardDate: daysAgo(5), quantity: 100, rate: 500 })
    ).inward.fabric.id as string;
    const lot = await cutLot(owner, fabricId, await karigar(owner, "Cutter", "CUTTING_MASTER"), "Polo", "LOT-1");
    const ram = await karigar(owner, "Ram");
    const sita = await karigar(owner, "Sita");
    const gita = await karigar(owner, "Gita");
    const teamId = (await post(owner, "/api/v1/teams", { name: "Team Ram", members: [{ karigarId: ram }, { karigarId: sita }] })).team
      .id as string;
    const issue = (
      await post(owner, "/api/v1/stitching/issues", {
        lotId: lot.lotId,
        operation: "Full stitching",
        rate: null,
        issueDate: today,
        teams: [{ teamId, lines: [{ sizeLabel: "S", quantity: 10 }] }],
      })
    ).issues[0] as Issue;

    // A rate typed for the first time needs no reason: nothing was paid yet.
    const solo = await patch(owner, issue, { rate: 8, assignee: { karigarId: gita } });

    expect(solo.status, JSON.stringify(solo.body)).toBe(200);
    expect(solo.body.data.issue).toMatchObject({
      rate: "8.00",
      ratePending: false,
      assigneeKind: "SOLO",
      karigarId: gita,
      team: { id: null, name: "Gita" },
    });
    expect((solo.body.data.issue.members as { name: string }[]).map((member) => member.name)).toEqual(["Gita"]);

    const group = await patch(owner, issue, { assignee: { karigarIds: [ram, gita] } });

    expect(group.body.data.issue).toMatchObject({ assigneeKind: "AD_HOC", karigarId: null, team: { id: null } });
    expect((group.body.data.issue.members as { name: string }[]).map((member) => member.name)).toEqual(["Gita", "Ram"]);

    const team = await patch(owner, issue, { assignee: { teamId } });

    expect(team.body.data.issue).toMatchObject({ assigneeKind: "TEAM", team: { id: teamId, name: "Team Ram" } });
    expect((await patch(owner, issue, { assignee: { karigarId: "00000000-0000-4000-8000-000000000000" } })).status).toBe(400);

    // The date: any day up to today, never after the first pieces came back.
    const moved = await patch(owner, issue, { issueDate: daysAgo(2) });

    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data.issue.date).toBe(daysAgo(2));

    await post(owner, `/api/v1/stitching/issues/${issue.id}/receipts`, {
      receiptDate: daysAgo(1),
      lines: [{ issueLineId: lineOf(issue, "S").id, good: 4, rework: 0, reject: 0 }],
    });

    const late = await patch(owner, issue, { issueDate: today });

    expect(late.status).toBe(400);
    expect(JSON.stringify(late.body.error)).toMatch(/came back on/);

    // With pieces back, the people are fixed: their pay is already posted.
    const swap = await patch(owner, issue, { assignee: { karigarId: ram } });

    expect(swap.status).toBe(409);
    expect(swap.body.error.message).toMatch(/already come back/);
    // The same people sent back is no change.
    expect((await patch(owner, issue, { assignee: { teamId } })).status).toBe(200);

    const audit = await rows("SELECT metadata FROM audit_events WHERE event_type = 'STITCHING_ISSUE_EDITED' ORDER BY created_at");

    expect(audit[0]!.metadata).toMatchObject({ before: { assignee: "Team Ram" }, after: { assignee: "Gita" } });
  });

  it("only people who manage rates and see prices change a rate", async () => {
    const lot = await stitchedLot();
    const issue = await getIssue(lot.owner, lot.issueId);

    // A supervisor given Edit & delete for stitching, but not rates.
    await createUser({ email: "super@garment.test", role: "STITCHING_SUPERVISOR", name: "Sam Super" });
    await sql(
      `INSERT INTO user_permission_overrides (user_id, permission, effect, reason)
       SELECT id, 'stitching.reverse', 'ALLOW', 'Fixes entries' FROM users WHERE email = 'super@garment.test'`,
    );

    const supervisor = await loggedInClient("super@garment.test");

    expect((await patch(supervisor, issue, { operation: "Hemming" })).status).toBe(200);
    expect((await patch(supervisor, issue, { rate: 15, rateReason: "No" })).status).toBe(403);
    expect(await rateOf(lot.owner, lot.issueId)).toBe("10.00");
  });

  it("lists search by a worker's name and totals what was issued and what came back", async () => {
    const lot = await stitchedLot();
    const list = async (query: string) =>
      (await lot.owner.get(`/api/v1/stitching/issues${query}`)).body.data as { issues: unknown[]; summary: object };

    expect((await list("?search=sita")).issues).toHaveLength(1);
    expect((await list("?search=nobody")).issues).toHaveLength(0);
    // 84 issued; 81 Good + 1 reject + 2 rework came back.
    expect((await list("")).summary).toMatchObject({ issued: 84, received: 84, wip: 0, open: 0 });
  });
});
