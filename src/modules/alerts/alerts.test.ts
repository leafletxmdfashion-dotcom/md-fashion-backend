import { beforeEach, describe, expect, it } from "vitest";

import { cutLot, karigar, post, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql } from "../../test/helpers";

beforeEach(resetDatabase);

describe("alerts", () => {
  it("lists work waiting on someone, with a link to it", async () => {
    await createUser({ email: "owner@garment.test", role: "OWNER" });

    const owner = await loggedInClient("owner@garment.test");

    expect((await owner.get("/api/v1/alerts")).body.data.items).toEqual([]);

    const fabricId = (
      await post(owner, "/api/v1/fabrics/inwards", {
        fabricName: "Jersey",
        unit: "KG",
        inwardDate: today,
        quantity: 100,
        rate: 500,
      })
    ).inward.fabric.id as string;
    const lot = await cutLot(owner, fabricId, await karigar(owner, "Cutter", "CUTTING_MASTER"), "Polo", "LOT-1");

    await post(owner, "/api/v1/stitching/issues", {
      lotId: lot.lotId,
      operation: "Full stitching",
      rate: null,
      issueDate: today,
      teams: [{ karigarId: await karigar(owner, "Ram"), lines: [{ sizeLabel: "M", quantity: 10 }] }],
    });

    const res = await owner.get("/api/v1/alerts");

    expect(res.status).toBe(200);
    expect(res.body.data.items).toEqual([
      { key: "stitching-rates", label: "Stitching issues need a rate", count: 1, href: "/stitching?ratePending=1" },
    ]);
    // A stored total out of step with its ledger raises the alarm, for people who see costs.
    await sql("UPDATE godown_stock SET balance = balance + 1 WHERE size_label = 'M'");
    await sql("INSERT INTO godown_stock (article_id, size_label, balance) SELECT id, 'ZZ', 1 FROM articles LIMIT 1");
    expect((await owner.get("/api/v1/alerts")).body.data.items[0]).toEqual({
      key: "closed-loop",
      label: "Closed-loop checks out of step",
      count: 1,
      href: "/reports?report=closed-loop-checks",
    });
    await sql("DELETE FROM godown_stock WHERE size_label = 'ZZ'");
    await sql("UPDATE godown_stock SET balance = balance - 1 WHERE size_label = 'M'");

    // The approvals feature is gone.
    expect((await owner.get("/api/v1/approvals/alerts")).status).toBe(404);
  });
});
