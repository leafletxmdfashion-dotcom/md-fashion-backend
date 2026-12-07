import { beforeEach, describe, expect, it } from "vitest";

import { karigar, post, stitchedLot, today } from "../../test/fixtures";
import { resetDatabase, sql } from "../../test/helpers";

beforeEach(resetDatabase);

const daysAgo = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);

/**
 * A past season's screens read stock and balances as they stood at its end. Work is posted 10 days
 * ago (the season's last day, say) and more today; "as of" 10 days ago must show only the first.
 */
describe("figures as of a past day", () => {
  it("fabric stock: balance and average rate from the ledger up to that day", async () => {
    const { owner, fabricId } = await stitchedLot();
    // stitchedLot bought 100 kg today; move that purchase back 10 days, then buy 50 kg more today.
    await sql("ALTER TABLE fabric_movements DISABLE TRIGGER USER");
    await sql("UPDATE fabric_movements SET movement_date = $1", [daysAgo(10)]);
    await sql("ALTER TABLE fabric_movements ENABLE TRIGGER USER");
    await post(owner, "/api/v1/fabrics/inwards", {
      fabricName: "Jersey",
      unit: "KG",
      inwardDate: today,
      quantity: 50,
      rate: 800,
    });

    const now = (await owner.get("/api/v1/fabrics")).body.data;
    const then = (await owner.get(`/api/v1/fabrics?asOf=${daysAgo(10)}`)).body.data;
    const before = (await owner.get(`/api/v1/fabrics?asOf=${daysAgo(11)}`)).body.data;
    const jersey = (data: { fabrics: { id: string; balance: number; avgRate: number }[] }) =>
      data.fabrics.find((fabric) => fabric.id === fabricId)!;

    expect(jersey(now).balance - jersey(then).balance).toBeCloseTo(50, 3);
    expect(jersey(then).avgRate).toBe(500);
    expect(jersey(now).avgRate).toBeCloseTo((100 * 500 + 50 * 800) / 150, 2);
    // Before it was ever bought, the fabric did not exist yet.
    expect(before.fabrics).toEqual([]);
    expect(before.summary).toMatchObject({ fabrics: 0, stockValue: 0 });
  });

  it("payment balances and the period summary up to that day", async () => {
    const { owner, ram } = await stitchedLot();

    await post(owner, "/api/v1/payments/entries", {
      karigarId: ram,
      type: "PAYMENT",
      amount: 100,
      entryDate: today,
      method: "CASH",
    });
    // Ram's earning (Rs 405) moved back 10 days; the payment stays today.
    await sql("ALTER TABLE karigar_ledger DISABLE TRIGGER USER");
    await sql("UPDATE karigar_ledger SET entry_date = $1 WHERE type = 'EARNING'", [daysAgo(10)]);
    await sql("ALTER TABLE karigar_ledger ENABLE TRIGGER USER");

    const ramRow = (data: { people: { id: string; balance: string | null }[] }) =>
      data.people.find((person) => person.id === ram)!;
    const now = (await owner.get("/api/v1/payments/people")).body.data;
    const then = (await owner.get(`/api/v1/payments/people?asOf=${daysAgo(10)}&from=${daysAgo(30)}`)).body.data;

    expect(Number(ramRow(now).balance)).toBeCloseTo(Number(ramRow(then).balance) - 100, 2);
    expect(then.summary.paidThisMonth).toBe("0.00");
    expect(Number(then.summary.earnedThisMonth)).toBeGreaterThan(0);
  });

  it("godown stock, sizes and value up to that day", async () => {
    const { owner, lotId } = await stitchedLot();
    const packer = await karigar(owner, "Puja", "PACKING_STAFF");
    const pack = (packDate: string, quantity: number) =>
      post(owner, "/api/v1/packing/entries", {
        lotId,
        packerId: packer,
        rate: 1,
        packDate,
        lines: [{ sizeLabel: "M", quantity }],
      });

    await pack(daysAgo(10), 30);
    await pack(today, 10);

    const polo = (query: string) =>
      owner.get(`/api/v1/godown/stock?${query}`).then((res) => {
        expect(res.status, JSON.stringify(res.body)).toBe(200);

        return res.body.data as {
          items: { balance: number; sizes: { size: string; balance: number; value: string | null }[] }[];
          summary: { pieces: number; inThisMonth: number };
        };
      });
    const now = await polo("");
    const then = await polo(`asOf=${daysAgo(10)}&from=${daysAgo(30)}`);

    expect(now.items[0]!.balance).toBe(40);
    expect(then.items[0]!.balance).toBe(30);
    expect(then.items[0]!.sizes.find((size) => size.size === "M")!.balance).toBe(30);
    expect(then.summary).toMatchObject({ pieces: 30, inThisMonth: 30 });
    expect(Number(then.items[0]!.sizes[0]!.value)).toBeGreaterThan(0);
    // Nothing had reached the godown before.
    expect((await polo(`asOf=${daysAgo(11)}`)).items).toEqual([]);
  });
});

describe("work carried into a season", () => {
  it("shows each lot's unfinished work at the season's start, matching the lot report, and what is left now", async () => {
    const { owner } = await stitchedLot();

    // Everything stitchedLot posted moves back 10 days; the season then starts 5 days ago.
    for (const [table, column] of [
      ["fabric_inwards", "inward_date"],
      ["fabric_movements", "movement_date"],
      ["production_lots", "production_date"],
      ["cutting_batches", "cutting_date"],
      ["cutting_movements", "movement_date"],
      ["lot_costs", "entry_date"],
      ["stitching_issues", "issue_date"],
      ["stitching_receipts", "receipt_date"],
      ["karigar_ledger", "entry_date"],
    ]) {
      await sql(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      await sql(`UPDATE ${table} SET ${column} = $1`, [daysAgo(10)]);
      await sql(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
    }

    const { id } = (await post(owner, "/api/v1/seasons", { name: "Garmi 2083", startDate: daysAgo(5) })).season as {
      id: string;
    };
    const summary = (await owner.get(`/api/v1/seasons/${id}/summary`)).body.data;
    const report = (await owner.get("/api/v1/reports/lot-production")).body.data.rows as Record<string, number>[];
    const lot = report.find((row) => (row.lot as unknown) === "LOT-1")!;
    const carried = (
      summary.sections.carried as {
        lot: string;
        notIssued: number;
        withJogadi: number;
        inRework: number;
        toPack: number;
        leftNow: number;
      }[]
    ).find((row) => row.lot === "LOT-1")!;

    expect(carried).toMatchObject({
      notIssued: lot.unissued,
      withJogadi: lot.withJogadi,
      inRework: lot.inRework,
      toPack: lot.toPack,
    });
    expect(carried.notIssued + carried.withJogadi + carried.inRework + carried.toPack).toBeGreaterThan(0);
    // Nothing was done since, so all of it is still left.
    expect(carried.leftNow).toBe(carried.notIssued + carried.withJogadi + carried.inRework + carried.toPack);
    expect(summary.previous).toBeNull();
    // The fabric bought before the season is its opening stock.
    expect(summary.sections.fabric[0].opening).toBeGreaterThan(0);

    // The season's lot list carries in the lot still open from before it, only when asked.
    const lots = async (extra: string) =>
      (await owner.get(`/api/v1/costing/lots?dateFrom=${daysAgo(5)}&dateTo=${today}${extra}`)).body.data.lots as {
        lotNumber: string;
      }[];

    expect(await lots("")).toEqual([]);
    expect((await lots("&carried=1")).map((row) => row.lotNumber)).toEqual(["LOT-1"]);
  });
});
