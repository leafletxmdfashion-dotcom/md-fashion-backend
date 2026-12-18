import { beforeEach, describe, expect, it } from "vitest";

import { karigar, packingTeam, post, stitchedLot, today } from "../../test/fixtures";
import { resetDatabase, sql, type TestClient } from "../../test/helpers";
import type { Permission } from "../permissions/permission.types";
import type { AuthContext } from "../sessions/session.types";
import { receiptCorrection } from "../stitching/stitching.corrections";
import { correctionService } from "./corrections";
import { registerCorrection } from "./registry";

beforeEach(resetDatabase);

const meta = { ip: null, userAgent: null, requestId: null };

function as(permissions: Permission[], id: string): AuthContext {
  return { sessionId: null, user: { id, permissions: new Set(permissions) } } as unknown as AuthContext;
}

// Raw rows are untyped; each caller reads the columns it selected.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const one = async (query: string, params: unknown[] = []) => (await sql(query, params)).rows[0] as Record<string, any>;
const impactOf = async (client: TestClient, kind: string, id: string) =>
  (await client.get(`/api/v1/corrections/${kind}/${id}/impact`)).body.data as {
    deletable: boolean;
    blockers: { kind: string; id: string }[];
    chain: { kind: string; id: string }[];
    chainEffects: string[];
    chainToken: string;
    canUndoChain: boolean;
  };

/** LOT-1 cut, issued, received (81 Good), 10 S packed by Pack A and 5 of those dispatched. */
async function setup() {
  const lot = await stitchedLot();
  const puja = await karigar(lot.owner, "Puja", "PACKING_STAFF");
  const packTeam = await packingTeam(lot.owner, "Pack A", [puja]);
  const { entry } = await post(lot.owner, "/api/v1/packing/entries", {
    lotId: lot.lotId,
    teamId: packTeam,
    rate: 2,
    packDate: today,
    lines: [{ sizeLabel: "S", quantity: 10 }],
  });
  const { dispatch } = await post(lot.owner, "/api/v1/godown/dispatches", {
    dispatchDate: today,
    party: "Shop",
    challan: "CH-1",
    lines: [{ articleId: lot.articleId, sizeLabel: "S", quantity: 5 }],
  });
  const batchId = (await one("SELECT id FROM cutting_batches")).id as string;
  const ownerId = (await one("SELECT id FROM users WHERE email = 'owner@garment.test'")).id as string;

  return { ...lot, packTeam, puja, entryId: entry.id as string, dispatchId: dispatch.id as string, batchId, ownerId };
}

/** Everything that must come out the same whichever way a delete goes. */
async function state() {
  return one(`
    SELECT (SELECT count(*)::int FROM cutting_batches WHERE status = 'FINALIZED') AS cuttings,
           (SELECT count(*)::int FROM stitching_issues WHERE status = 'POSTED') AS issues,
           (SELECT count(*)::int FROM stitching_receipts WHERE status = 'POSTED') AS receipts,
           (SELECT count(*)::int FROM packing_entries WHERE status = 'POSTED') AS packings,
           (SELECT count(*)::int FROM dispatches WHERE status = 'POSTED') AS dispatches,
           (SELECT COALESCE(sum(balance), 0)::int FROM godown_stock) AS godown,
           (SELECT balance::text FROM fabric_stock) AS fabric,
           (SELECT COALESCE(sum(amount), 0)::text FROM karigar_ledger) AS pay,
           (SELECT COALESCE(sum(amount), 0)::text FROM lot_costs) AS costs,
           (SELECT count(*)::int FROM audit_events) AS audit`);
}

describe("deleting production records", () => {
  it("names what is built on a record and refuses to delete it alone", async () => {
    const { owner, batchId, issueId, receiptId, entryId, dispatchId } = await setup();
    const before = await state();
    const impact = await impactOf(owner, "cutting-batch", batchId);

    // Dependents before what they depend on: dispatch, packing, receipt, issue; then the cutting itself.
    expect(impact.deletable).toBe(false);
    expect(impact.blockers).toMatchObject([{ kind: "stitching-issue", id: issueId }]);
    expect(impact.chain.map((item) => [item.kind, item.id])).toEqual([
      ["dispatch", dispatchId],
      ["packing-entry", entryId],
      ["stitching-receipt", receiptId],
      ["stitching-issue", issueId],
    ]);
    expect(impact.chainEffects.join("\n")).toMatch(/Stitching pay falls by Rs 810\.00/);
    expect(impact.canUndoChain).toBe(true);

    for (const [url, kind] of [
      [`/api/v1/cutting-batches/${batchId}`, "stitching-issue"],
      [`/api/v1/stitching/issues/${issueId}`, "stitching-receipt"],
      [`/api/v1/stitching/receipts/${receiptId}`, "packing-entry"],
      [`/api/v1/packing/entries/${entryId}`, "dispatch"],
    ] as const) {
      const res = await owner.send("delete", url, {});

      expect(res.status, url).toBe(409);
      expect(res.body.error.code).toBe("BLOCKED");
      expect(JSON.stringify(res.body.error)).toContain(kind);
    }

    expect(await state()).toEqual(before);
  });

  it("hides money from someone without See prices & costs", async () => {
    const { receiptId, ownerId } = await setup();
    const impact = await correctionService.impact(as(["stitching.reverse"], ownerId), "stitching-receipt", receiptId);

    expect(impact.chainEffects.join("\n")).not.toMatch(/Rs /);
  });

  it("undoes the whole chain once, with one action id, and leaves nothing behind", async () => {
    const { owner, batchId } = await setup();
    const stale = (await impactOf(owner, "cutting-batch", batchId)).chainToken;

    // Something changes between the preview and the confirmation: the stale list is refused.
    await post(owner, "/api/v1/godown/dispatches", {
      dispatchDate: today,
      party: "Shop",
      challan: "CH-2",
      lines: [{ articleId: (await one("SELECT article_id FROM production_lots")).article_id, sizeLabel: "S", quantity: 5 }],
    });

    const before = await state();
    const refused = await owner.send("post", `/api/v1/corrections/cutting-batch/${batchId}/undo-chain`, { token: stale });

    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/changed since/);
    expect(await state()).toEqual(before);

    const fresh = (await impactOf(owner, "cutting-batch", batchId)).chainToken;
    const done = await owner.send("post", `/api/v1/corrections/cutting-batch/${batchId}/undo-chain`, {
      token: fresh,
      reason: "Wrong lot",
    });

    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data).toEqual({ count: 6 });
    expect(await state()).toMatchObject({
      cuttings: 0,
      issues: 0,
      receipts: 0,
      packings: 0,
      dispatches: 0,
      godown: 0,
      fabric: "100.000",
      pay: "0.00",
      costs: "0.00",
    });

    // Every delete of the undo carries the same action id as the one summary event.
    const chain = (await one("SELECT metadata FROM audit_events WHERE event_type = 'CHAIN_UNDONE'")).metadata;
    const parts = await sql("SELECT event_type FROM audit_events WHERE metadata ->> 'chainId' = $1", [chain.chainId]);

    expect(parts.rows.map((row) => row.event_type as string).sort()).toEqual([
      "CHAIN_UNDONE",
      "CUTTING_REVERSED",
      "DISPATCH_DELETED",
      "DISPATCH_DELETED",
      "PACKING_REVERSED",
      "STITCHING_ISSUE_REVERSED",
      "STITCHING_RECEIPT_REVERSED",
    ]);

    // The reply was lost and the same confirmation is sent again: nothing more happens.
    const settled = await state();
    const again = await owner.send("post", `/api/v1/corrections/cutting-batch/${batchId}/undo-chain`, { token: fresh });

    expect(again.status).toBe(404);
    expect(await state()).toEqual(settled);
  });

  it("needs the right to delete every entry in the chain", async () => {
    const { receiptId, ownerId } = await setup();
    // May delete stitching and use Undo everything, but not touch packing or the godown.
    const partial = as(["stitching.reverse", "corrections.cascade"], ownerId);
    const impact = await correctionService.impact(partial, "stitching-receipt", receiptId);
    const before = await state();

    expect(impact.chain.map((item) => item.kind)).toEqual(["dispatch", "packing-entry"]);
    expect(impact.canUndoChain).toBe(false);
    await expect(
      correctionService.undoChain(partial, "stitching-receipt", receiptId, impact.chainToken, null, meta),
    ).rejects.toMatchObject({ status: 403 });
    expect(await state()).toEqual(before);
  });

  it("rolls everything back, the log included, when a later step fails", async () => {
    const { owner, receiptId } = await setup();
    const before = await state();
    const { chainToken } = await impactOf(owner, "stitching-receipt", receiptId);

    // The dispatch and the packing are undone first; then the receipt's own delete fails.
    registerCorrection({ ...receiptCorrection, remove: () => Promise.reject(new Error("disk full")) });

    try {
      const res = await owner.send("post", `/api/v1/corrections/stitching-receipt/${receiptId}/undo-chain`, {
        token: chainToken,
      });

      expect(res.status).toBe(500);
    } finally {
      registerCorrection(receiptCorrection);
    }

    expect(await state()).toEqual(before);
  });

  it("keeps stock and pay right whichever of a delete and a packing gets there first", async () => {
    const lot = await stitchedLot();
    const puja = await karigar(lot.owner, "Puja", "PACKING_STAFF");
    const packTeam = await packingTeam(lot.owner, "Pack A", [puja]);

    const [deleted, packed] = await Promise.all([
      lot.owner.send("delete", `/api/v1/stitching/receipts/${lot.receiptId}`, { reason: "Counted wrong" }),
      lot.owner.send("post", "/api/v1/packing/entries", {
        lotId: lot.lotId,
        teamId: packTeam,
        rate: 2,
        packDate: today,
        lines: [{ sizeLabel: "L", quantity: 21 }],
      }),
    ]);

    // Either the receipt went first (nothing left to pack) or the packing did (the receipt is held).
    expect([
      [200, 400],
      [409, 201],
    ]).toContainEqual([deleted.status, packed.status]);

    const after = await state();

    // Receipt first: nothing received, nothing packed. Packing first: both stand.
    expect(after.receipts).toBe(after.packings);
    expect(after.godown).toBe(after.packings * 21);
  });

  it("returns a deleted issue's pieces to exactly the cut outputs they came from", async () => {
    const lot = await stitchedLot();
    const held = async () =>
      (
        await sql(`SELECT o.colour_name || ' ' || o.size_label AS output, o.accepted_quantity - o.available_for_stitching AS out,
                          COALESCE((SELECT sum(quantity) FROM stitching_issue_allocations WHERE cutting_output_id = o.id), 0)::int AS held
                   FROM cutting_outputs o ORDER BY 1`)
      ).rows as { output: string; out: number; held: number }[];

    // Bulk lines drew from the Black and the Blue outputs: each remembers its share.
    for (const row of await held()) expect(row.held, row.output).toBe(row.out);
    expect((await held()).filter((row) => row.held > 0).length).toBeGreaterThan(3);

    await post(lot.owner, `/api/v1/stitching/receipts/${lot.receiptId}/reverse`, { reason: "Test" }, 200);

    const gone = await lot.owner.send("delete", `/api/v1/stitching/issues/${lot.issueId}`, {});

    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect(gone.body.data.deleted).toMatchObject({ kind: "stitching-issue", id: lot.issueId });
    for (const row of await held()) expect([row.output, row.out, row.held]).toEqual([row.output, 0, 0]);
  });
});
