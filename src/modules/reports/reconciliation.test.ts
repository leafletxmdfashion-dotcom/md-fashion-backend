import { beforeEach, describe, expect, it } from "vitest";

import { karigar, packingTeam, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql } from "../../test/helpers";
import { reconcile } from "./reconciliation";

beforeEach(resetDatabase);

const failing = async () =>
  (await reconcile()).checks.filter((check) => !check.ok).map((check) => ({ key: check.key, details: check.details }));

/**
 * The whole loop in one go: fabric bought and cut (LOT-1 and LOT-2), stitched with rework and a
 * reject, rework fixed and failed, a rate changed after pay, wastage made into a new lot that is
 * stitched and packed, packing at a pending rate set later, a vendor import, a dispatch and its
 * reversal, one packing reversed.
 */
async function wholeLoop() {
  const lot = await stitchedLot();
  const { owner, fabricId, masterId, teamId, issueId } = lot;

  // LOT-2: cut only; its wastage joins the pool.
  const second = (await post(owner, "/api/v1/production-lots", {
    lotNumber: "LOT-2",
    article: { name: "Tee" },
    fabricId,
    productionDate: today,
    targetQuantity: null,
    cutting: {
      cuttingMasterId: masterId,
      cuttingDate: today,
      marker: { measuredPalaKg: "2.130", weightSource: "MEASURED", repetitionsPerLayer: 1 },
      sizes: [{ label: "M", piecesPerPala: 2 }],
      colours: [{ name: "Grey", rolls: [{ issuedKg: "20.3" }] }],
    },
  })) as { batch: { id: string } };

  await post(owner, `/api/v1/cutting-batches/${second.batch.id}/finalize`, {});

  // LOT-1's 2 rework pieces: one fixed, one failed; then its rate goes from 10 to 12.
  const rework = (await owner.get("/api/v1/stitching/rework")).body.data.items[0] as { id: string };

  await post(owner, `/api/v1/stitching/rework/${rework.id}/resolve`, {
    resolvedOn: today,
    recovered: 1,
    failed: 1,
    failedReason: "Hole or tear",
  });
  await post(owner, `/api/v1/stitching/issues/${issueId}/rate`, { rate: 12, reason: "Agreed later" }, 200);

  // Items made from wastage: a new lot, stitched and received.
  const entry = (
    await post(owner, "/api/v1/wastage/entries", {
      entryDate: today,
      operation: "Full stitching",
      rate: 8,
      teamId,
      lines: [
        { article: { name: "Baba set", code: null }, sizeLabel: "20", quantity: 10 },
        { article: { name: "Baba set", code: null }, sizeLabel: "22", quantity: 6 },
      ],
    })
  ).entries[0] as { lot: { id: string }; issue: { id: string } };
  const wastageIssue = (await owner.get(`/api/v1/stitching/issues/${entry.issue.id}`)).body.data.issue as {
    lines: { id: string; sizeLabel: string; quantity: number }[];
  };

  await post(owner, `/api/v1/stitching/issues/${entry.issue.id}/receipts`, {
    receiptDate: today,
    lines: wastageIssue.lines.map((line) => ({ issueLineId: line.id, good: line.quantity, rework: 0, reject: 0 })),
  });

  // Packing: LOT-1 at a pending rate, set later; one more LOT-1 entry reversed; the wastage lot at 1.
  const packer = await karigar(owner, "Puja", "PACKING_STAFF", 1);
  const team = await packingTeam(owner, "Pack A", [packer]);
  const pending = (
    await post(owner, "/api/v1/packing/entries", {
      lotId: lot.lotId,
      teamId: team,
      rate: null,
      packDate: today,
      lines: [
        { sizeLabel: "S", quantity: 20 },
        { sizeLabel: "M", quantity: 30 },
      ],
    })
  ).entry as { id: string };

  await post(owner, `/api/v1/packing/entries/${pending.id}/rate`, { rate: 1.5, reason: null }, 200);

  const undone = (
    await post(owner, "/api/v1/packing/entries", {
      lotId: lot.lotId,
      teamId: team,
      rate: 1,
      packDate: today,
      lines: [{ sizeLabel: "L", quantity: 21 }],
    })
  ).entry as { id: string };

  await post(owner, `/api/v1/packing/entries/${undone.id}/reverse`, { reason: "Wrong cartons" }, 200);
  await post(owner, "/api/v1/packing/entries", {
    lotId: entry.lot.id,
    teamId: team,
    rate: 1,
    packDate: today,
    lines: [
      { sizeLabel: "20", quantity: 10 },
      { sizeLabel: "22", quantity: 6 },
    ],
  });

  // A vendor bill, two dispatches, one of them reversed.
  await post(owner, "/api/v1/godown/imports", {
    importDate: today,
    vendor: "Sharma Hosiery",
    billNo: "B-1",
    notes: null,
    lines: [{ article: { id: lot.articleId }, sizeLabel: "M", quantity: 30, rate: 185.5 }],
  });

  const sent = (
    await post(owner, "/api/v1/godown/dispatches", {
      dispatchDate: today,
      party: "City Mart",
      challan: null,
      lines: [{ articleId: lot.articleId, sizeLabel: "M", quantity: 25 }],
    })
  ).dispatch as { id: string };

  await post(owner, "/api/v1/godown/dispatches", {
    dispatchDate: today,
    party: "Ram Stores",
    challan: null,
    lines: [{ articleId: lot.articleId, sizeLabel: "S", quantity: 5 }],
  });
  await post(owner, `/api/v1/godown/dispatches/${sent.id}/reverse`, { reason: "Returned" }, 200);

  // The season: a cutting rate per item, then ended, paying pieces not yet stitched at the cut count.
  const season = (await post(owner, "/api/v1/seasons", { name: "Garmi 2082", startDate: today })).season as {
    id: string;
  };
  const { rates } = (await owner.get(`/api/v1/seasons/${season.id}/rates`)).body.data as {
    rates: { articleId: string }[];
  };

  for (const [index, item] of rates.entries()) {
    const set = await owner.send("put", `/api/v1/seasons/${season.id}/rates`, {
      articleId: item.articleId,
      rate: 1.5 + index,
    });

    expect(set.status, JSON.stringify(set.body)).toBe(200);
  }

  await post(owner, `/api/v1/seasons/${season.id}/end`, { payAtCut: true }, 200);

  return lot;
}

describe("closed-loop checks", () => {
  it("balance across the whole loop: fabric, wastage, pieces, godown and money", async () => {
    const { owner, fabricId } = await wholeLoop();

    expect(await failing()).toEqual([]);

    // Every check found something to check in this loop.
    const { checks } = await reconcile();

    expect(checks.filter((check) => check.checked === 0).map((check) => check.key)).toEqual([]);

    // Fabric closes: 100 kg bought = in the store + used + wasted (wastage made into items is part of wasted).
    const [fabric] = (
      await sql(
        `SELECT s.balance::float8 AS store,
                (SELECT sum(total_consumed_kg + total_wastage_kg)::float8 FROM cutting_batches WHERE status = 'FINALIZED') AS cut
         FROM fabric_stock s WHERE s.fabric_id = $1`,
        [fabricId],
      )
    ).rows as { store: number; cut: number }[];

    expect(fabric!.store + fabric!.cut).toBeCloseTo(100, 3);

    // Pieces close for LOT-1: 84 cut = 82 Good (81 stitched + 1 fixed) + 2 rejected (1 at receipt, 1 failed rework).
    const flow = (await owner.get("/api/v1/godown/finished-goods?search=LOT-1")).body.data.lots[0] as Record<
      "cut" | "good" | "reject" | "rework" | "unissued" | "wip" | "packed" | "toPack",
      number
    >;

    expect(flow).toMatchObject({ cut: 84, good: 82, reject: 2, rework: 0, packed: 50, toPack: 32 });
    expect(flow.good + flow.reject + flow.rework + flow.unissued + flow.wip).toBe(flow.cut);

    // Godown closes: in = packed (50 + 16) + imported (30); out = dispatched (5); in stock 91.
    const stock = (await owner.get("/api/v1/godown/stock")).body.data;

    expect(stock.totals).toMatchObject({ packed: 66, imported: 30, dispatched: 5, balance: 91 });

    // Money closes: every rupee of labour cost is a rupee someone earned.
    const [labour] = (
      await sql(
        `SELECT (SELECT sum(amount) FROM lot_costs
                 WHERE kind IN ('CUTTING_LABOUR', 'STITCHING_LABOUR', 'PACKING_LABOUR'))::text AS cost,
                (SELECT sum(amount) FROM karigar_ledger WHERE type IN ('EARNING', 'EARNING_REVERSAL'))::text AS earned`,
      )
    ).rows as { cost: string; earned: string }[];

    expect(labour!.cost).toBe(labour!.earned);
  });

  it("name what is out of step when a stored total no longer matches its ledger", async () => {
    const { articleId, fabricId } = await wholeLoop();

    await sql("UPDATE godown_stock SET balance = balance + 3 WHERE article_id = $1 AND size_label = 'M'", [articleId]);
    await sql("UPDATE fabric_stock SET balance = balance - 1.5 WHERE fabric_id = $1", [fabricId]);
    await sql("UPDATE vendor_imports SET amount = amount + 1");

    const out = await failing();

    expect(out.map((check) => check.key).sort()).toEqual(["fabric-store", "godown-stock", "money-imports"]);
    expect(out.find((check) => check.key === "godown-stock")!.details).toMatch(/^Polo M: should be \d+, is \d+$/);
    expect(out.find((check) => check.key === "fabric-store")!.details).toMatch(/^Jersey: should be/);
    expect(out.find((check) => check.key === "money-imports")!.details).toMatch(/^IM-0001: should be 5565/);

    // Put the books back so the suite's own after-test check passes.
    await sql("UPDATE godown_stock SET balance = balance - 3 WHERE article_id = $1 AND size_label = 'M'", [articleId]);
    await sql("UPDATE fabric_stock SET balance = balance + 1.5 WHERE fabric_id = $1", [fabricId]);
    await sql("UPDATE vendor_imports SET amount = amount - 1");
  });

  it("are a report for people who see costs", async () => {
    const { owner } = await wholeLoop();
    const report = (await owner.get("/api/v1/reports/closed-loop-checks")).body.data;

    expect(report.rows.length).toBeGreaterThanOrEqual(20);
    expect(report.rows.every((row: { status: string }) => row.status === "Balanced")).toBe(true);

    await createUser({ email: "godown@garment.test", role: "GODOWN_STAFF" });

    const godown = await loggedInClient("godown@garment.test");

    expect((await godown.get("/api/v1/reports/closed-loop-checks")).status).toBeGreaterThanOrEqual(403);
  });
});
