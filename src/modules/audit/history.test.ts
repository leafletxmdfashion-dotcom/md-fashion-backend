import { beforeEach, describe, expect, it } from "vitest";

import { prisma } from "../../db/prisma";
import { today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql } from "../../test/helpers";
import { recordAudit } from "./audit.service";

beforeEach(resetDatabase);

describe("record history", () => {
  it("stores nested before/after metadata", async () => {
    await recordAudit(prisma, {
      type: "CHAIN_UNDONE",
      metadata: { before: { quantity: 100, fabric: { name: "Patta" } }, items: [{ kind: "inward", id: "x" }] },
    });

    const {
      rows: [row],
    } = await sql(`SELECT metadata FROM audit_events WHERE event_type = 'CHAIN_UNDONE'`);

    expect(row!.metadata).toEqual({
      before: { quantity: 100, fabric: { name: "Patta" } },
      items: [{ kind: "inward", id: "x" }],
    });
  });

  it("shows a record's events to anyone who can view its area, without device details or prices", async () => {
    await createUser({ email: "owner@garment.test", role: "OWNER" });
    await createUser({ email: "store@garment.test", role: "STORE_KEEPER" });
    await createUser({ email: "staff@garment.test", role: "PACKING_STAFF" });
    const owner = await loggedInClient("owner@garment.test");
    const store = await loggedInClient("store@garment.test");
    const staff = await loggedInClient("staff@garment.test");

    const posted = await owner.send("post", "/api/v1/fabrics/inwards", {
      fabricName: "Patta cloth",
      unit: "KG",
      inwardDate: today,
      quantity: 100,
      rate: 200,
    });
    const id = posted.body.data.inward.id as string;

    const ownerView = await owner.get(`/api/v1/history/inward/${id}`);
    expect(ownerView.status).toBe(200);
    expect(ownerView.body.data.events).toHaveLength(1);
    expect(ownerView.body.data.events[0]).toMatchObject({
      type: "FABRIC_INWARD_POSTED",
      label: expect.any(String),
      actor: { name: expect.any(String) },
      metadata: { inwardId: id, quantity: 100, rate: 200 },
    });
    expect(ownerView.body.data.events[0]).not.toHaveProperty("ip");
    expect(ownerView.body.data.events[0]).not.toHaveProperty("sessionId");

    // Store keeper sees fabric but not prices: the rate is left out.
    const storeView = await store.get(`/api/v1/history/inward/${id}`);
    expect(storeView.status).toBe(200);
    expect(storeView.body.data.events[0].metadata).toEqual({
      inwardId: id,
      fabricId: expect.any(String),
      quantity: 100,
    });

    // Packing staff cannot view fabric at all.
    expect((await staff.get(`/api/v1/history/inward/${id}`)).status).toBe(403);
    expect((await owner.get(`/api/v1/history/nonsense/${id}`)).status).toBe(400);
  });

  it("includes the undo-everything event that deleted the record", async () => {
    await createUser({ email: "owner@garment.test", role: "OWNER" });
    const owner = await loggedInClient("owner@garment.test");
    const id = "6f1c1a52-6a8f-4f53-9a43-6f4d6b0b2c11";

    await recordAudit(prisma, {
      type: "CHAIN_UNDONE",
      metadata: { rootKind: "inward", rootId: id, count: 1, items: [{ kind: "inward", id, number: "P-1" }] },
    });

    const res = await owner.get(`/api/v1/history/inward/${id}`);

    expect(res.body.data.events.map((event: { type: string }) => event.type)).toEqual(["CHAIN_UNDONE"]);
  });
});
