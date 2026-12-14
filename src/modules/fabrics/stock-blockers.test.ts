import { describe, expect, it } from "vitest";

import { batchesToUndo } from "./stock-blockers";

const purchase = (date: string, qty: number) => ({ date, qty, batchId: null });
const cut = (date: string, qty: number, batchId: string) => ({ date, qty: -qty, batchId });

describe("batchesToUndo", () => {
  it("needs nothing when stock stays at or above zero", () => {
    const points = [purchase("2026-12-01", 100), cut("2026-12-02", 40, "a")];

    expect(batchesToUndo(0, points, [{ date: "2026-12-01", qty: -60 }])).toEqual({ batches: [], covered: true });
  });

  it("names only the newest cuttings needed to cover the shortfall", () => {
    const points = [
      purchase("2026-12-01", 100),
      cut("2026-12-02", 30, "a"),
      cut("2026-12-03", 30, "b"),
      cut("2026-12-04", 30, "c"),
    ];

    // Deleting 100: stock would end at -90 at the 4th; the dip starts on the 2nd (-30).
    expect(batchesToUndo(0, points, [{ date: "2026-12-01", qty: -100 }])).toEqual({
      batches: ["a", "b", "c"],
      covered: true,
    });
    // Deleting 20 of the 100 (edit to 80): only the newest cutting goes.
    expect(batchesToUndo(0, points, [{ date: "2026-12-01", qty: -20 }])).toEqual({ batches: ["c"], covered: true });
  });

  it("checks every day after the change, not just today's stock", () => {
    // A later purchase refills stock, but the cutting on the 2nd used fabric that is no longer there then.
    const points = [purchase("2026-12-01", 50), cut("2026-12-02", 50, "a"), purchase("2026-12-10", 100)];

    expect(batchesToUndo(0, points, [{ date: "2026-12-01", qty: -50 }])).toEqual({ batches: ["a"], covered: true });
  });

  it("ignores cuttings before the changed date", () => {
    const points = [purchase("2026-11-01", 40), cut("2026-11-02", 40, "old"), purchase("2026-12-01", 10)];

    expect(batchesToUndo(0, points, [{ date: "2026-12-01", qty: -10 }])).toEqual({ batches: [], covered: true });
  });

  it("a moved date counts from the earlier of the two days", () => {
    // Purchase moved from the 1st to the 5th: the cutting on the 3rd had no fabric yet.
    const points = [purchase("2026-12-01", 50), cut("2026-12-03", 50, "a")];
    const changes = [
      { date: "2026-12-01", qty: -50 },
      { date: "2026-12-05", qty: 50 },
    ];

    expect(batchesToUndo(0, points, changes)).toEqual({ batches: ["a"], covered: true });
  });

  it("reports a shortfall no cutting can cover", () => {
    const points = [purchase("2026-12-01", 50), { date: "2026-12-02", qty: -50, batchId: null }];

    expect(batchesToUndo(0, points, [{ date: "2026-12-01", qty: -50 }])).toEqual({ batches: [], covered: false });
  });

  it("removing a cutting also removes the fabric it returned", () => {
    const points = [
      purchase("2026-12-01", 100),
      cut("2026-12-02", 80, "a"),
      { date: "2026-12-03", qty: 30, batchId: "a" },
      cut("2026-12-04", 50, "b"),
    ];

    // Delete 100: b alone leaves -50 on the 2nd; a's net 50 out then frees enough.
    expect(batchesToUndo(0, points, [{ date: "2026-12-01", qty: -100 }])).toEqual({ batches: ["a", "b"], covered: true });
  });
});

describe("batchesToUndo, same-day edit", () => {
  it("counts the corrected quantity before the cancelled one", () => {
    const points = [purchase("2026-12-01", 50), cut("2026-12-01", 45, "a")];
    const changes = [
      { date: "2026-12-01", qty: -50 },
      { date: "2026-12-01", qty: 60 },
    ];

    expect(batchesToUndo(0, points, changes)).toEqual({ batches: [], covered: true });
  });
});
