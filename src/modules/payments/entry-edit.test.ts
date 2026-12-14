import { beforeEach, describe, expect, it } from "vitest";

import { karigar, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

// Payments, advances and other manual entries are edited and deleted, not reversed. Both keep the
// ledger append-only: a delete posts an opposite entry on the same date; an edit does that and posts
// the corrected entry. Deleted pairs are hidden from the ledger unless asked for. Money is never
// fixed through "Fix own entries".

beforeEach(resetDatabase);

async function setup() {
  await createUser({ email: "owner@garment.test", role: "OWNER", name: "Olivia Owner" });
  const owner = await loggedInClient("owner@garment.test");
  const ram = await karigar(owner, "Ram");
  return { owner, ram };
}

async function pay(client: TestClient, karigarId: string, amount: number, extra: object = {}) {
  const data = await post(client, "/api/v1/payments/entries", {
    karigarId,
    type: "PAYMENT",
    amount,
    entryDate: today,
    method: "CASH",
    ...extra,
  });
  return data.entry as { id: string };
}

async function balance(client: TestClient, karigarId: string) {
  return (await client.get(`/api/v1/payments/people/${karigarId}`)).body.data.summary.balance as string;
}

const ledger = async (client: TestClient, karigarId: string, query = "") =>
  (await client.get(`/api/v1/payments/ledger?karigarId=${karigarId}${query}`)).body.data.entries as {
    id: string;
    amount: string;
    balance: string;
    reversed: boolean;
  }[];

describe("delete a manual entry", () => {
  it("posts an opposite entry on the same date and hides the pair", async () => {
    const { owner, ram } = await setup();
    await pay(owner, ram, 300);
    const wrong = await pay(owner, ram, 500);

    const res = await owner.send("delete", `/api/v1/payments/entries/${wrong.id}`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await balance(owner, ram)).toBe("-300.00");
    const shown = await ledger(owner, ram);
    expect(shown.map((row) => [row.amount, row.balance])).toEqual([["-300.00", "-300.00"]]);
    expect(await ledger(owner, ram, "&deleted=1")).toHaveLength(3);
    const { rows } = await sql("SELECT entry_date::text AS date FROM karigar_ledger WHERE type = 'ENTRY_REVERSAL'");
    expect(rows).toEqual([{ date: today }]);
    expect((await owner.send("delete", `/api/v1/payments/entries/${wrong.id}`, {})).status).toBe(409);
  });

  it("never lets Fix own entries reach money", async () => {
    const { owner, ram } = await setup();
    await createUser({ email: "mgr@garment.test", role: "MANAGER" });
    await sql(
      "INSERT INTO role_permissions (role_id, permission) SELECT id, 'payments.manage' FROM roles WHERE key = 'MANAGER' ON CONFLICT DO NOTHING",
    );
    const manager = await loggedInClient("mgr@garment.test");
    const entry = await pay(manager, ram, 100);
    await sql(
      "DELETE FROM role_permissions WHERE permission = 'payments.manage' AND role_id = (SELECT id FROM roles WHERE key = 'MANAGER')",
    );

    expect((await manager.send("delete", `/api/v1/payments/entries/${entry.id}`, {})).status).toBe(403);
    expect((await owner.send("delete", `/api/v1/payments/entries/${entry.id}`, {})).status).toBe(200);
  });

  it("is not offered for earnings, which their own documents correct", async () => {
    const { owner, ram } = await stitchedLot();
    const earning = (await ledger(owner, ram)).find((row) => row.amount !== "0.00")!;

    expect((await owner.send("delete", `/api/v1/payments/entries/${earning.id}`, {})).status).toBe(409);
  });
});

describe("edit a manual entry", () => {
  it("replaces it with the corrected entry and keeps one row in view", async () => {
    const { owner, ram } = await setup();
    const entry = await pay(owner, ram, 500);

    const res = await owner.send("patch", `/api/v1/payments/entries/${entry.id}`, {
      karigarId: ram,
      type: "ADVANCE",
      amount: 450,
      entryDate: today,
      method: "BANK",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.entry).toMatchObject({ type: "ADVANCE", amount: "-450.00", method: "BANK" });
    expect(await balance(owner, ram)).toBe("-450.00");
    expect((await ledger(owner, ram)).map((row) => row.amount)).toEqual(["-450.00"]);

    const history = (await owner.get(`/api/v1/history/ledgerEntry/${entry.id}`)).body.data.events;
    expect(history.map((event: { type: string }) => event.type)).toEqual([
      "LEDGER_ENTRY_EDITED",
      "LEDGER_ENTRY_POSTED",
    ]);
  });

  it("previews a delete with no blockers", async () => {
    const { owner, ram } = await setup();
    const entry = await pay(owner, ram, 500);

    const impact = (await owner.get(`/api/v1/corrections/ledgerEntry/${entry.id}/impact`)).body.data;

    expect(impact).toMatchObject({ deletable: true, blockers: [] });
    expect(impact.effects[0]).toContain("Ram");
  });
});
