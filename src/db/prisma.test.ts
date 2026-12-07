import { describe, expect, it } from "vitest";

import { afterCommit, prisma, transaction } from "./prisma";

describe("afterCommit", () => {
  it("runs once the transaction has committed, never before, never after a rollback", async () => {
    const seen: string[] = [];
    let ranInside = false;

    await transaction(async (tx) => {
      afterCommit(() => seen.push("committed"));
      await tx.$queryRaw`SELECT 1`;
      ranInside = seen.length > 0;
    });

    expect(ranInside).toBe(false);
    expect(seen).toEqual(["committed"]);

    await expect(
      transaction(async (tx) => {
        afterCommit(() => seen.push("rolled back"));
        await tx.$queryRaw`SELECT 1`;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(seen).toEqual(["committed"]);
  });

  it("runs at once outside a transaction, and keeps concurrent transactions apart", async () => {
    const seen: string[] = [];

    afterCommit(() => seen.push("now"));
    expect(seen).toEqual(["now"]);

    await Promise.all([
      transaction(async () => {
        afterCommit(() => seen.push("a"));
        await prisma.$queryRaw`SELECT 1 FROM pg_sleep(0.05)`;
      }),
      transaction(async (tx) => {
        afterCommit(() => seen.push("b"));
        await tx.$queryRaw`SELECT 1`;
      }),
    ]);

    expect(seen.sort()).toEqual(["a", "b", "now"]);
  });
});
