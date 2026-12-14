import { beforeEach, describe, expect, it } from "vitest";

import type { Permission } from "../modules/permissions/permission.types";
import type { AuthContext } from "../modules/sessions/session.types";
import { createUser, loggedInClient, resetDatabase, sql } from "../test/helpers";
import { canCorrect } from "./can-correct";

function actor(id: string, permissions: Permission[]): AuthContext {
  return { user: { id, permissions: new Set(permissions) } } as unknown as AuthContext;
}

const mine = { createdById: "me" };
const theirs = { createdById: "someone-else" };

describe("canCorrect", () => {
  it("lets anyone with the area's Edit & delete permission correct any entry", () => {
    expect(canCorrect(actor("me", ["fabric.reverse"]), "fabric.reverse", theirs)).toBe(true);
  });

  it("lets the person who entered it fix it on any day with Fix own entries", () => {
    expect(canCorrect(actor("me", ["corrections.self"]), "fabric.reverse", mine)).toBe(true);
  });

  it("refuses the creator without Fix own entries, and others with it", () => {
    expect(canCorrect(actor("me", []), "fabric.reverse", mine)).toBe(false);
    expect(canCorrect(actor("me", ["corrections.self"]), "fabric.reverse", theirs)).toBe(false);
  });

  it("never lets Fix own entries reach payments or advances", () => {
    expect(canCorrect(actor("me", ["corrections.self"]), "payments.manage", mine, { money: true })).toBe(false);
    expect(canCorrect(actor("me", ["payments.manage"]), "payments.manage", mine, { money: true })).toBe(true);
  });
});

describe("correction permissions", () => {
  beforeEach(resetDatabase);

  it("grants Fix own entries to the roles that enter data and Undo everything to Admin", async () => {
    const { rows } = await sql(
      `SELECT r.key, array_agg(p.permission ORDER BY p.permission) AS permissions
       FROM role_permissions p JOIN roles r ON r.id = p.role_id
       WHERE p.permission IN ('corrections.self', 'corrections.cascade') GROUP BY r.key ORDER BY r.key`,
    );

    expect(Object.fromEntries(rows.map((row) => [row.key, row.permissions]))).toEqual({
      ADMIN: ["corrections.cascade", "corrections.self"],
      CUTTING_MASTER: ["corrections.self"],
      GODOWN_STAFF: ["corrections.self"],
      MANAGER: ["corrections.self"],
      PACKING_STAFF: ["corrections.self"],
      STITCHING_SUPERVISOR: ["corrections.self"],
      STORE_KEEPER: ["corrections.self"],
    });
  });

  it("shows both on the Roles screen under Corrections", async () => {
    await createUser({ email: "owner@garment.test", role: "OWNER" });
    const owner = await loggedInClient("owner@garment.test");
    const res = await owner.get("/api/v1/roles");
    const groups = res.body.data.catalog as { module: string; permissions: { key: string }[] }[];

    expect(groups.find((group) => group.module === "Corrections")?.permissions.map((p) => p.key)).toEqual([
      "corrections.self",
      "corrections.cascade",
    ]);
  });
});
