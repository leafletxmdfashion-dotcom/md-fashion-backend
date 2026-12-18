import { beforeEach, describe, expect, it } from "vitest";

import { post, stitchedLot, today } from "../../test/fixtures";
import { resetDatabase, sql } from "../../test/helpers";

beforeEach(resetDatabase);

// Raw rows are untyped; each caller reads the columns it selected.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rows = async (query: string, params: unknown[] = []) => (await sql(query, params)).rows as Record<string, any>[];
const daysAgo = (days: number) => new Date(Date.parse(today) - days * 86_400_000).toISOString().slice(0, 10);

/** LOT-1 cut, issued and received in "Old season", which has ended. `next` starts "New season" today. */
async function endedSeason(next: boolean) {
  const lot = await stitchedLot();
  const { owner } = lot;
  const old = (await post(owner, "/api/v1/seasons", { name: "Old season", startDate: daysAgo(30) })).season as { id: string };

  expect((await owner.send("put", `/api/v1/seasons/${old.id}/rates`, { articleId: lot.articleId, rate: 2 })).status).toBe(200);

  const ended = await owner.send("post", `/api/v1/seasons/${old.id}/end`, { payAtCut: true });

  expect(ended.status, JSON.stringify(ended.body)).toBe(200);

  const fresh = next
    ? ((await post(owner, "/api/v1/seasons", { name: "New season", startDate: today })).season as { id: string })
    : null;

  return { ...lot, oldId: old.id, newId: fresh?.id ?? null };
}

const stitchingPay = async (seasonId: string) =>
  (
    await rows(
      "SELECT COALESCE(sum(amount), 0)::text AS amount FROM karigar_ledger WHERE season_id = $1 AND source_type LIKE 'STITCHING%'",
      [seasonId],
    )
  )[0]!.amount as string;

describe("correcting a record of an ended season", () => {
  it("posts the correction in the open season and leaves the ended season as it closed", async () => {
    const { owner, receiptId, issueId, oldId, newId } = await endedSeason(true);
    const impact = (await owner.get(`/api/v1/corrections/stitching-receipt/${receiptId}/impact`)).body.data;

    expect(impact.seasonCorrection).toEqual({ season: "Old season", openSeason: "New season", allowed: true });
    expect(impact.canUndoChain).toBe(false);
    expect(await stitchingPay(oldId)).toBe("810.00");

    // An ordinary delete is refused; so is a correction without its reason.
    const plain = await owner.send("delete", `/api/v1/stitching/receipts/${receiptId}`, {});

    expect(plain.status).toBe(409);
    expect(plain.body.error.message).toMatch(/ended season Old season\. Use Correct in current season/);

    const silent = await owner.send("delete", `/api/v1/stitching/receipts/${receiptId}`, { currentSeason: true });

    expect(silent.status).toBe(400);
    expect(silent.body.error.details.reason).toBeDefined();

    const done = await owner.send("delete", `/api/v1/stitching/receipts/${receiptId}`, {
      currentSeason: true,
      reason: "Counted twice",
    });

    expect(done.status, JSON.stringify(done.body)).toBe(200);

    // The ended season still shows the pay and the pieces it closed with.
    expect(await stitchingPay(oldId)).toBe("810.00");
    expect(await stitchingPay(newId!)).toBe("-810.00");
    expect(
      await rows("SELECT DISTINCT entry_date::text AS day FROM karigar_ledger WHERE type = 'EARNING_REVERSAL'"),
    ).toEqual([{ day: today }]);

    const receipt = (await rows("SELECT status, season_id FROM stitching_receipts WHERE id = $1", [receiptId]))[0]!;

    expect(receipt).toEqual({ status: "REVERSED", season_id: oldId });

    const received = (issue: { lines: { received: number }[] }) => issue.lines.reduce((sum, line) => sum + line.received, 0);
    const then = (await owner.get(`/api/v1/stitching/issues/${issueId}?seasonId=${oldId}`)).body.data.issue;
    const now = (await owner.get(`/api/v1/stitching/issues/${issueId}`)).body.data.issue;

    expect(received(then)).toBe(84);
    expect(received(now)).toBe(0);

    // One log line says what was corrected, from which season into which, and why.
    const [event] = await rows("SELECT metadata FROM audit_events WHERE event_type = 'SEASON_CORRECTION_POSTED'");

    expect(event!.metadata).toMatchObject({
      kind: "stitching-receipt",
      id: receiptId,
      reason: "Counted twice",
      fromSeason: "Old season",
      intoSeason: "New season",
      postedOn: today,
    });
  });

  it("needs an open season, and the area's own permission", async () => {
    const { owner, receiptId } = await endedSeason(false);
    const impact = (await owner.get(`/api/v1/corrections/stitching-receipt/${receiptId}/impact`)).body.data;

    expect(impact.seasonCorrection).toMatchObject({ season: "Old season", openSeason: null });

    const res = await owner.send("delete", `/api/v1/stitching/receipts/${receiptId}`, {
      currentSeason: true,
      reason: "Counted twice",
    });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/No season is open today\. Start a season first/);
    expect((await rows("SELECT status FROM stitching_receipts WHERE id = $1", [receiptId]))[0]!.status).toBe("POSTED");
  });

  it("corrects a closed cutting only after what was built on it", async () => {
    const { owner, receiptId, issueId, newId } = await endedSeason(true);
    const batchId = (await rows("SELECT id FROM cutting_batches"))[0]!.id as string;
    const fix = (url: string) => owner.send("delete", url, { currentSeason: true, reason: "Lot entered twice" });

    // The cutting still has its issue: named, not skipped.
    const early = await fix(`/api/v1/cutting-batches/${batchId}`);

    expect(early.status).toBe(409);
    expect(JSON.stringify(early.body.error)).toContain("stitching-issue");

    expect((await fix(`/api/v1/stitching/receipts/${receiptId}`)).status).toBe(200);
    expect((await fix(`/api/v1/stitching/issues/${issueId}`)).status).toBe(200);

    const done = await fix(`/api/v1/cutting-batches/${batchId}`);

    expect(done.status, JSON.stringify(done.body)).toBe(200);
    // Fabric came back today, in the open season; the old season's cutting movements are untouched.
    expect((await rows("SELECT balance::text AS balance FROM fabric_stock"))[0]!.balance).toBe("100.000");
    expect(
      await rows(
        "SELECT DISTINCT season_id FROM fabric_movements WHERE type = 'CUTTING_RETURN' AND reason LIKE '%Lot entered twice%'",
      ),
    ).toEqual([{ season_id: newId }]);
  });
});
