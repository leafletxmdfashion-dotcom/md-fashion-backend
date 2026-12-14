import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createUser, resetDatabase, sql } from "../../test/helpers";
import type { Permission } from "../permissions/permission.types";
import type { AuthContext } from "../sessions/session.types";
import { correctionService } from "./corrections";
import { registerCorrection, unregisterCorrection, type CorrectionHandler, type RecordRef } from "./registry";

// A fake area: records with dependents, so the engine is tested apart from any real module.
interface Fake {
  id: string;
  postedAt: number;
  deps: string[];
  hard?: string;
}

let records: Map<string, Fake>;
let removed: { id: string; chainId: string | null }[];

const ref = (doc: Fake): RecordRef => ({
  kind: "fake",
  id: doc.id,
  number: doc.id.toUpperCase(),
  label: `Fake ${doc.id}`,
  href: `/fake/${doc.id}`,
  postedAt: new Date(doc.postedAt),
});

const fake: CorrectionHandler<Fake> = {
  kind: "fake",
  permission: "fabric.reverse",
  load: (_tx, id) => Promise.resolve(records.get(id) ?? null),
  ref,
  createdById: () => "nobody",
  dependents: (_tx, doc) => Promise.resolve(doc.deps.map((id) => ref(records.get(id)!))),
  hardBlock: (_tx, doc) => Promise.resolve(doc.hard ?? null),
  effects: (_tx, doc) => Promise.resolve([`Fake ${doc.id} goes away`]),
  remove: (_tx, _actor, doc, _reason, ctx) => {
    removed.push({ id: doc.id, chainId: ctx.chainId });
    records.delete(doc.id);
    return Promise.resolve();
  },
};

function graph(list: Fake[]) {
  records = new Map(list.map((doc) => [doc.id, doc]));
}

let actor: AuthContext;
const meta = { ip: null, userAgent: null, requestId: null };

function as(permissions: Permission[], id: string): AuthContext {
  return { sessionId: null, user: { id, permissions: new Set(permissions) } } as unknown as AuthContext;
}

beforeEach(async () => {
  await resetDatabase();
  const ownerId = await createUser({ email: "owner@garment.test", role: "OWNER" });
  actor = as(["fabric.reverse", "corrections.cascade"], ownerId);
  removed = [];
  registerCorrection(fake);
  // a ← b ← d, a ← c: c is the newest, so it goes first.
  graph([
    { id: "a", postedAt: 1, deps: ["b", "c"] },
    { id: "b", postedAt: 2, deps: ["d"] },
    { id: "c", postedAt: 4, deps: [] },
    { id: "d", postedAt: 3, deps: [] },
  ]);
});

afterEach(() => unregisterCorrection("fake"));

describe("impact", () => {
  it("is deletable when nothing depends on it", async () => {
    const impact = await correctionService.impact(actor, "fake", "c");

    expect(impact).toMatchObject({ deletable: true, blockers: [], hardBlockers: [], chain: [] });
    expect(impact.effects).toEqual(["Fake c goes away"]);
  });

  it("lists direct blockers and the whole chain, dependents before what they depend on", async () => {
    const impact = await correctionService.impact(actor, "fake", "a");

    expect(impact.deletable).toBe(false);
    expect(impact.blockers.map((item) => item.id)).toEqual(["c", "b"]);
    expect(impact.chain.map((item) => item.id)).toEqual(["c", "d", "b"]);
    expect(impact.chainEffects).toEqual([
      "Fake c goes away",
      "Fake d goes away",
      "Fake b goes away",
      "Fake a goes away",
    ]);
    expect(impact.chainToken).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reports entries that cannot be undone at all", async () => {
    records.get("d")!.hard = "D is in an ended season.";

    const impact = await correctionService.impact(actor, "fake", "a");

    expect(impact.hardBlockers).toEqual([{ ...ref(records.get("d")!), reason: "D is in an ended season." }]);
  });

  it("refuses someone who may not correct the record", async () => {
    await expect(correctionService.impact(as([], actor.user.id), "fake", "a")).rejects.toMatchObject({ status: 403 });
  });
});

describe("undo everything", () => {
  it("removes the chain dependents-first, then the record, and logs it once with every item", async () => {
    const { chainToken } = await correctionService.impact(actor, "fake", "a");

    const result = await correctionService.undoChain(actor, "fake", "a", chainToken, "Wrong fabric", meta);

    expect(removed.map((item) => item.id)).toEqual(["c", "d", "b", "a"]);
    expect(new Set(removed.map((item) => item.chainId)).size).toBe(1);
    expect(result).toEqual({ count: 4 });

    const { rows } = await sql(`SELECT metadata FROM audit_events WHERE event_type = 'CHAIN_UNDONE'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({
      chainId: removed[0]!.chainId,
      rootKind: "fake",
      rootId: "a",
      count: 4,
      reason: "Wrong fabric",
      items: [
        { kind: "fake", id: "c", number: "C" },
        { kind: "fake", id: "d", number: "D" },
        { kind: "fake", id: "b", number: "B" },
        { kind: "fake", id: "a", number: "A" },
      ],
    });
  });

  it("refuses when the chain changed since the preview", async () => {
    const { chainToken } = await correctionService.impact(actor, "fake", "a");
    records.get("c")!.deps.push("e");
    records.set("e", { id: "e", postedAt: 5, deps: [] });

    await expect(correctionService.undoChain(actor, "fake", "a", chainToken, null, meta)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/changed since/),
    });
    expect(removed).toEqual([]);
  });

  it("refuses a chain holding an entry that cannot be undone", async () => {
    records.get("d")!.hard = "D is in an ended season.";
    const { chainToken } = await correctionService.impact(actor, "fake", "a");

    await expect(correctionService.undoChain(actor, "fake", "a", chainToken, null, meta)).rejects.toMatchObject({
      code: "BLOCKED",
    });
    expect(removed).toEqual([]);
  });

  it("refuses more than 200 linked entries", async () => {
    const many = Array.from({ length: 201 }, (_, index) => ({ id: `n${index}`, postedAt: 10 + index, deps: [] }));
    graph([{ id: "a", postedAt: 1, deps: many.map((doc) => doc.id) }, ...many]);

    await expect(correctionService.impact(actor, "fake", "a")).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/Too many/),
    });
  });

  it("needs the Undo everything permission", async () => {
    const { chainToken } = await correctionService.impact(actor, "fake", "a");

    await expect(
      correctionService.undoChain(as(["fabric.reverse"], actor.user.id), "fake", "a", chainToken, null, meta),
    ).rejects.toMatchObject({ status: 403 });
  });
});
