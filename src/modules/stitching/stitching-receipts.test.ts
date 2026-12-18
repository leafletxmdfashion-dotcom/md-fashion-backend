import { beforeEach, describe, expect, it } from "vitest";

import { karigar, post, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

interface Participant {
  karigarId: string;
  name: string;
  source: "ISSUE" | "ADDED";
  included: boolean;
}

interface Issue {
  id: string;
  assigneeKind: string;
  team: { id: string | null; name: string };
  members: { karigarId: string; name: string }[];
  lines: { id: string; quantity: number; received: number; outstanding: number }[];
  receipts: { id: string; good: number; status: string; splitMethod: string; participants: Participant[] }[];
}

/** LOT-1: 1,000 pieces of one size cut and waiting, and Team A (Anil, Bina, Chandra, Dawa); Esha is not in it. */
async function setup() {
  await createUser({ email: "owner@garment.test", role: "OWNER" });

  const owner = await loggedInClient("owner@garment.test");
  const fabricId = (
    await post(owner, "/api/v1/fabrics/inwards", {
      fabricName: "Jersey",
      unit: "KG",
      inwardDate: today,
      quantity: 3000,
      rate: 500,
    })
  ).inward.fabric.id as string;
  const masterId = await karigar(owner, "Cutter", "CUTTING_MASTER");
  const [a, b, c, d, e] = await Promise.all(
    ["Anil", "Bina", "Chandra", "Dawa", "Esha"].map((name) => karigar(owner, name)),
  );
  const created = await post(owner, "/api/v1/production-lots", {
    lotNumber: "LOT-1",
    article: { name: "Tie" },
    fabricId,
    productionDate: today,
    targetQuantity: null,
    cutting: {
      cuttingMasterId: masterId,
      cuttingDate: today,
      marker: { measuredPalaKg: "2.000", weightSource: "MEASURED", repetitionsPerLayer: 1 },
      sizes: [{ label: "M", piecesPerPala: 1 }],
      colours: [{ name: "Black", rolls: [{ issuedKg: "2000" }] }],
    },
  });

  await post(owner, `/api/v1/cutting-batches/${created.batch.id}/finalize`, {});

  const teamId = (
    await post(owner, "/api/v1/teams", { name: "Team A", members: [a, b, c, d].map((karigarId) => ({ karigarId })) })
  ).team.id as string;

  return { owner, lotId: created.lot.id as string, teamId, a: a!, b: b!, c: c!, d: d!, e: e! };
}

async function issueTo(owner: TestClient, lotId: string, assignee: object, quantity: number, rate: number | null = 10) {
  return (
    await post(owner, "/api/v1/stitching/issues", {
      lotId,
      operation: "Full stitching",
      rate,
      issueDate: today,
      teams: [{ ...assignee, lines: [{ sizeLabel: "M", quantity }] }],
    })
  ).issues[0] as Issue;
}

const receive = (owner: TestClient, issue: Issue, body: object, headers?: Record<string, string>) =>
  owner.send(
    "post",
    `/api/v1/stitching/issues/${issue.id}/receipts`,
    { receiptDate: today, ...body },
    headers,
  );

const good = (issue: Issue, pieces: number, rework = 0, reject = 0) => ({
  lines: [
    { issueLineId: issue.lines[0]!.id, good: pieces, rework, reject, ...(reject ? { rejectReason: "Hole or tear" } : {}) },
  ],
});

const on = (karigarId: string, extra: object = {}) => ({ karigarId, included: true, ...extra });
const off = (karigarId: string, extra: object = {}) => ({ karigarId, included: false, ...extra });

/** What each person holds for one receipt: its own pay plus every later rate change traced to it. */
async function credited(receiptId: string) {
  const { rows } = await sql(
    `SELECT k.name, sum(x.amount)::text AS amount FROM (
       SELECT karigar_id, amount FROM karigar_ledger WHERE source_type = 'STITCHING' AND source_id = $1::uuid
       UNION ALL SELECT karigar_id, amount FROM rate_change_allocations WHERE origin_id = $1::uuid) x
     JOIN karigars k ON k.id = x.karigar_id GROUP BY k.name ORDER BY k.name`,
    [receiptId],
  );

  return Object.fromEntries(rows.map((row) => [row.name, row.amount])) as Record<string, string>;
}

/** Everything each person has earned, all sources together. */
async function earned() {
  const { rows } = await sql(
    `SELECT k.name, sum(l.amount)::text AS amount FROM karigar_ledger l JOIN karigars k ON k.id = l.karigar_id
     WHERE l.type IN ('EARNING', 'EARNING_REVERSAL') AND k.category = 'KARIGAR' GROUP BY k.name ORDER BY k.name`,
  );

  return Object.fromEntries(rows.map((row) => [row.name, row.amount])) as Record<string, string>;
}

const lastReceipt = (res: { body: { data: { issue: Issue } } }) => res.body.data.issue.receipts.at(-1)!;

describe("receipt-level pay", () => {
  it("pays each receipt to the people on it, follows a later rate change per receipt, and undoes exactly that", async () => {
    const { owner, lotId, teamId, a, b, c, d, e } = await setup();
    const issue = await issueTo(owner, lotId, { teamId }, 1000);

    // 200 back, Bina was away: Rs 2,000 between the other three.
    const first = await receive(owner, issue, {
      ...good(issue, 200),
      splitMethod: "EQUAL",
      participants: [on(a), off(b), on(c), on(d)],
    });

    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(await credited(lastReceipt(first).id)).toEqual({ Anil: "666.67", Chandra: "666.67", Dawa: "666.66" });

    // 50 back, by percentage, Dawa off (his stale share is ignored).
    const second = await receive(owner, issue, {
      ...good(issue, 50),
      splitMethod: "PERCENT",
      participants: [on(a, { percent: 50 }), on(b, { percent: 25 }), on(c, { percent: 25 }), off(d, { percent: 40 })],
    });

    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(await credited(lastReceipt(second).id)).toEqual({ Anil: "250.00", Bina: "125.00", Chandra: "125.00" });

    // 100 back, Esha helped this once: agreed amounts.
    const third = await receive(owner, issue, {
      ...good(issue, 100),
      splitMethod: "AMOUNT",
      participants: [on(a, { amount: 500 }), off(b), on(c, { amount: 200 }), off(d), on(e, { amount: 300 })],
    });

    expect(third.status, JSON.stringify(third.body)).toBe(201);

    const thirdId = lastReceipt(third).id;

    expect(await credited(thirdId)).toEqual({ Anil: "500.00", Chandra: "200.00", Esha: "300.00" });
    expect(lastReceipt(third).participants.map((p) => [p.name, p.source, p.included])).toEqual([
      ["Anil", "ISSUE", true],
      ["Bina", "ISSUE", false],
      ["Chandra", "ISSUE", true],
      ["Dawa", "ISSUE", false],
      ["Esha", "ADDED", true],
    ]);
    expect(third.body.data.issue.lines[0].outstanding).toBe(650);

    // Rs 10 → Rs 12: every receipt is topped up over its own people, in its own proportions.
    const rated = await owner.send("post", `/api/v1/stitching/issues/${issue.id}/rate`, { rate: 12, reason: "Agreed more" });

    expect(rated.status, JSON.stringify(rated.body)).toBe(200);
    expect(await credited(thirdId)).toEqual({ Anil: "600.00", Chandra: "240.00", Esha: "360.00" });
    expect(await credited(lastReceipt(first).id)).toEqual({ Anil: "800.00", Chandra: "800.00", Dawa: "800.00" });
    expect(await earned()).toEqual({ Anil: "1700.00", Bina: "150.00", Chandra: "1190.00", Dawa: "800.00", Esha: "360.00" });

    // Taking the third receipt back removes exactly what it paid, rate change included.
    const undone = await owner.send("post", `/api/v1/stitching/receipts/${thirdId}/reverse`, { reason: "Counted wrong" });

    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(await earned()).toEqual({ Anil: "1100.00", Bina: "150.00", Chandra: "950.00", Dawa: "800.00", Esha: "0.00" });
    expect(undone.body.data.issue.lines[0].outstanding).toBe(750);

    // The next receipt starts from the issue's roster again: Esha is not on it.
    const fourth = await receive(owner, issue, good(issue, 10));

    expect(fourth.status).toBe(201);
    expect(lastReceipt(fourth).participants.map((p) => p.name)).toEqual(["Anil", "Bina", "Chandra", "Dawa"]);
  });

  it("refuses a pay list that is incomplete, does not add up, or names someone who cannot be added", async () => {
    const { owner, lotId, teamId, a, b, c, d } = await setup();
    const issue = await issueTo(owner, lotId, { teamId }, 100);
    const packer = await karigar(owner, "Puja", "PACKING_STAFF");
    const refused = async (body: object) => {
      const res = await receive(owner, issue, { ...good(issue, 10), ...body });

      expect(res.status, JSON.stringify(res.body)).toBe(400);

      return JSON.stringify(res.body.error);
    };
    const all = [on(a), on(b), on(c), on(d)];

    expect(await refused({ splitMethod: "EQUAL", participants: [on(a), on(b), on(c)] })).toMatch(/Dawa/);
    expect(await refused({ splitMethod: "EQUAL", participants: [...all, on(a)] })).toMatch(/Listed twice/);
    expect(await refused({ splitMethod: "EQUAL", participants: [off(a), off(b), off(c), off(d)] })).toMatch(/at least one/);
    expect(await refused({ splitMethod: "EQUAL", participants: [...all, on(packer)] })).toMatch(/active karigar/);
    expect(await refused({ splitMethod: "EQUAL", participants: all, split: { method: "EQUAL" } })).toMatch(/one way/);
    expect(await refused({ participants: all })).toMatch(/together/);
    expect(
      await refused({
        splitMethod: "PERCENT",
        participants: [on(a, { percent: 50 }), on(b, { percent: 25 }), on(c, { percent: 24.99 }), off(d)],
      }),
    ).toMatch(/exactly 100%/);
    expect(
      await refused({
        splitMethod: "AMOUNT",
        participants: [on(a, { amount: 60 }), on(b, { amount: 30 }), off(c), off(d)],
      }),
    ).toMatch(/Rs 90\.00; the team earned Rs 100\.00/);

    // Nothing was posted by any of those.
    expect((await sql("SELECT count(*)::int AS n FROM stitching_receipts")).rows[0].n).toBe(0);

    // A receipt of rejects only pays no one, so it may list no one as paid.
    const rejects = await receive(owner, issue, {
      ...good(issue, 0, 0, 3),
      splitMethod: "EQUAL",
      participants: [off(a), off(b), off(c), off(d)],
    });

    expect(rejects.status, JSON.stringify(rejects.body)).toBe(201);
    expect(await earned()).toEqual({});
  });

  it("with the rate still pending, saves who is paid and pays them when the rate is set, rework included", async () => {
    const { owner, lotId, teamId, a, b, c, d } = await setup();
    const issue = await issueTo(owner, lotId, { teamId }, 100, null);
    const people = [on(a), off(b), on(c), on(d)];

    const byAmount = await receive(owner, issue, {
      ...good(issue, 30),
      splitMethod: "AMOUNT",
      participants: [on(a, { amount: 300 }), off(b), off(c), off(d)],
    });

    expect(byAmount.status).toBe(400);

    const received = await receive(owner, issue, { ...good(issue, 30, 2), splitMethod: "EQUAL", participants: people });

    expect(received.status, JSON.stringify(received.body)).toBe(201);
    expect(await earned()).toEqual({});

    expect((await owner.send("post", `/api/v1/stitching/issues/${issue.id}/rate`, { rate: 10 })).status).toBe(200);
    expect(await earned()).toEqual({ Anil: "100.00", Chandra: "100.00", Dawa: "100.00" });

    // The two pieces come back from rework: paid like their receipt, so Bina still gets nothing.
    const { rows } = await sql("SELECT id FROM rework_items");
    const resolved = await owner.send("post", `/api/v1/stitching/rework/${rows[0].id}/resolve`, {
      resolvedOn: today,
      recovered: 2,
      failed: 0,
    });

    expect(resolved.status, JSON.stringify(resolved.body)).toBe(201);
    expect(await earned()).toEqual({ Anil: "106.67", Chandra: "106.67", Dawa: "106.66" });
  });

  it("posts a receipt once per key, and lets only one of two receipts take the last pieces", async () => {
    const { owner, lotId, teamId } = await setup();
    const issue = await issueTo(owner, lotId, { teamId }, 100);
    const count = async () => (await sql("SELECT count(*)::int AS n FROM stitching_receipts")).rows[0].n as number;
    const key = { "Idempotency-Key": "receipt-0001-abcdef" };

    // The reply was lost and the same submission is sent again.
    const sent = await receive(owner, issue, good(issue, 20), key);
    const again = await receive(owner, issue, good(issue, 20), key);

    expect([sent.status, again.status]).toEqual([201, 201]);
    expect(await count()).toBe(1);
    expect(again.body.data.issue.lines[0].received).toBe(20);

    // The same key for something else is a mistake, not a retry.
    expect((await receive(owner, issue, good(issue, 5), key)).status).toBe(409);

    // Two real deliveries of the same size are two receipts.
    expect((await receive(owner, issue, good(issue, 20))).status).toBe(201);
    expect((await receive(owner, issue, good(issue, 20))).status).toBe(201);
    expect(await count()).toBe(3);

    // 40 left; two people each post all 40 at the same moment.
    const racing = await Promise.all([receive(owner, issue, good(issue, 40)), receive(owner, issue, good(issue, 40))]);

    expect(racing.map((res) => res.status).sort()).toEqual([201, 400]);
    expect((await sql("SELECT received FROM stitching_issue_lines")).rows[0].received).toBe(100);
  });
});

describe("issue assignments", () => {
  it("issues to a saved team, a one-off group and one karigar together, or to none of them", async () => {
    const { owner, lotId, teamId, a, b, e } = await setup();
    const lines = (quantity: number) => [{ sizeLabel: "M", quantity }];
    const submit = (teams: object[]) =>
      owner.send("post", "/api/v1/stitching/issues", {
        lotId,
        operation: "Full stitching",
        rate: 10,
        issueDate: today,
        teams,
      });

    // Anil is in the team and in the group: each assignment is its own work.
    const res = await submit([
      { teamId, lines: lines(400) },
      { karigarIds: [e, a], lines: lines(300) },
      { karigarId: b, lines: lines(100) },
    ]);

    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const issues = res.body.data.issues as Issue[];

    expect(issues.map((issue) => [issue.assigneeKind, issue.team.name, issue.lines[0]!.quantity])).toEqual([
      ["TEAM", "Team A", 400],
      ["AD_HOC", "Anil, Esha", 300],
      ["SOLO", "Bina", 100],
    ]);
    expect(issues[1]!.members.map((member) => member.name)).toEqual(["Anil", "Esha"]);
    // No team record was made for the group.
    expect((await sql("SELECT count(*)::int AS n FROM jogadi_teams")).rows[0].n).toBe(1);

    // A group's pay is split over its own people.
    const paid = await receive(owner, issues[1]!, good(issues[1]!, 10));

    expect(paid.status).toBe(201);
    expect(await credited(lastReceipt(paid).id)).toEqual({ Anil: "50.00", Esha: "50.00" });

    // 200 left. One row asking for more sinks the whole submission.
    const tooMany = await submit([
      { teamId, lines: lines(150) },
      { karigarIds: [a, b], lines: lines(51) },
    ]);

    expect(tooMany.status).toBe(400);
    expect((await sql("SELECT count(*)::int AS n FROM stitching_issues")).rows[0].n).toBe(3);

    const packer = await karigar(owner, "Puja", "PACKING_STAFF");

    expect((await submit([{ karigarIds: [a, a], lines: lines(1) }])).status).toBe(400);
    expect((await submit([{ karigarIds: [a, packer], lines: lines(1) }])).status).toBe(400);
    expect(
      (
        await submit([
          { karigarIds: [a, b], lines: lines(1) },
          { karigarIds: [b, a], lines: lines(1) },
        ])
      ).status,
    ).toBe(400);

    // One person picked as a "group" is that person on their own.
    const single = await submit([{ karigarIds: [e], lines: lines(1) }]);

    expect(single.body.data.issues[0].assigneeKind).toBe("SOLO");
  });
});
