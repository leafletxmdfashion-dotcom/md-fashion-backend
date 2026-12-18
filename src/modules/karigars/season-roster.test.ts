import { beforeEach, describe, expect, it } from "vitest";

import { karigar, packingTeam, post, stitchedLot, today } from "../../test/fixtures";
import { createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../../test/helpers";

beforeEach(resetDatabase);

const daysAgo = (days: number) => new Date(Date.parse(today) - days * 86_400_000).toISOString().slice(0, 10);

async function owner(): Promise<TestClient> {
  await createUser({ email: "owner@garment.test", role: "OWNER" });

  return loggedInClient("owner@garment.test");
}

async function season(client: TestClient, name: string, body: object = {}): Promise<string> {
  return (await post(client, "/api/v1/seasons", { name, startDate: today, ...body })).season.id as string;
}

interface Person {
  id: string;
  number: number;
  name: string;
  active: boolean;
  seasonStatus: string | null;
}

async function roster(client: TestClient, query: string): Promise<Person[]> {
  const res = await client.get(`/api/v1/karigars?${query}`);

  expect(res.status, JSON.stringify(res.body)).toBe(200);

  return res.body.data.karigars as Person[];
}

const names = (people: { name: string }[]) => people.map((person) => person.name).sort();

const setStatus = (client: TestClient, id: string, body: object) =>
  client.send("patch", `/api/v1/karigars/${id}/season-membership`, body);

async function options(client: TestClient, query = ""): Promise<{ id: string; name: string }[]> {
  return (await client.get(`/api/v1/karigars/options${query}`)).body.data.karigars as { id: string; name: string }[];
}

describe("season roster", () => {
  it("roster_archive_and_restore_is_season_scoped", async () => {
    const client = await owner();
    const first = await season(client, "Garmi", { startDate: daysAgo(10) });
    const ram = await karigar(client, "Ram");
    const sita = await karigar(client, "Sita");

    // A person added while a season is open joins that season.
    expect(names(await roster(client, `seasonId=${first}&roster=active`))).toEqual(["Ram", "Sita"]);

    const archived = await setStatus(client, ram, { seasonId: first, status: "ARCHIVED", reason: "Left for home" });

    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(names(await roster(client, `seasonId=${first}&roster=active`))).toEqual(["Sita"]);
    expect((await roster(client, `seasonId=${first}&roster=archived`)).map((p) => [p.name, p.seasonStatus])).toEqual([
      ["Ram", "ARCHIVED"],
    ]);
    expect(names(await options(client))).toEqual(["Sita"]);

    // Saying the same thing twice changes nothing and is not logged again.
    expect((await setStatus(client, ram, { seasonId: first, status: "ARCHIVED" })).status).toBe(200);
    expect(
      (await sql("SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'KARIGAR_SEASON_STATUS'")).rows[0].n,
    ).toBe(1);

    // The next season carries forward only the people picked for it.
    expect((await client.send("post", `/api/v1/seasons/${first}/end`, {})).status).toBe(200);

    const second = await season(client, "Jado", { rosterIds: [sita] });

    expect(names(await roster(client, `seasonId=${second}&roster=active`))).toEqual(["Sita"]);
    expect((await roster(client, `seasonId=${second}&roster=archived`)).map((p) => [p.name, p.seasonStatus])).toEqual([
      ["Ram", "NOT_ENROLLED"],
    ]);

    // Restoring brings back the same person: same id, same worker number.
    const before = (await client.get(`/api/v1/karigars/${ram}`)).body.data.karigar as Person;

    expect((await setStatus(client, ram, { seasonId: second, status: "ACTIVE" })).status).toBe(200);

    const [restored] = (await roster(client, `seasonId=${second}&roster=active`)).filter((p) => p.name === "Ram");

    expect(restored).toMatchObject({ id: ram, number: before.number, seasonStatus: "ACTIVE", active: true });
    expect(names(await options(client))).toEqual(["Ram", "Sita"]);
    // The ended season still shows what it was.
    expect(names(await roster(client, `seasonId=${first}&roster=archived`))).toEqual(["Ram"]);
  });

  it("closed_roster_edit_leaves_statements_intact", async () => {
    const lot = await stitchedLot();
    const client = lot.owner;
    const { rows: people } = await sql("SELECT id FROM karigars WHERE name = 'Ram'");
    const ram = people[0].id as string;
    const totals = () =>
      sql(
        "SELECT karigar_id, season_id, type, sum(amount)::text AS amount FROM karigar_ledger GROUP BY 1, 2, 3 ORDER BY 1, 2, 3",
      );
    const { rows: seasons } = await sql("SELECT id FROM seasons WHERE status = 'OPEN'");
    const first = (seasons[0]?.id as string | undefined) ?? (await season(client, "Garmi", { startDate: daysAgo(10) }));
    // A season ends only once its cutting rates are set.
    expect(
      (await client.send("put", `/api/v1/seasons/${first}/rates`, { articleId: lot.articleId, rate: 5 })).status,
    ).toBe(200);

    const ended = await client.send("post", `/api/v1/seasons/${first}/end`, {});

    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    await season(client, "Jado");

    const paid = await totals();

    // A closed season's roster is corrected with a reason.
    expect((await setStatus(client, ram, { seasonId: first, status: "ARCHIVED" })).status).toBe(400);
    expect(
      (await setStatus(client, ram, { seasonId: first, status: "ARCHIVED", reason: "Listed by mistake" })).status,
    ).toBe(200);

    expect((await totals()).rows).toEqual(paid.rows);
    // Today's eligibility follows the open season, not the corrected old one.
    expect((await client.get(`/api/v1/karigars/${ram}`)).body.data.karigar.active).toBe(true);
  });

  it("job_ineligible_direct_post_is_rejected", async () => {
    const lot = await stitchedLot();
    const client = lot.owner;
    const stitcher = await karigar(client, "Hari");
    const packer = await karigar(client, "Puja", "PACKING_STAFF");
    const packing = (packerId: string) =>
      client.send("post", "/api/v1/packing/entries", {
        lotId: lot.lotId,
        packerId,
        rate: 2,
        packDate: today,
        lines: [{ sizeLabel: "S", quantity: 1 }],
      });

    // A stitching karigar cannot be sent as the packer, whatever the picker showed.
    expect((await packing(stitcher)).status).toBe(400);
    expect((await packing(packer)).status).toBe(201);

    // Pickers are filtered the same way.
    expect(names(await options(client, "?purpose=PACKING"))).toEqual(["Puja"]);
    expect(names(await options(client, "?purpose=CUTTING"))).toEqual(["Cutter"]);
    expect(names(await options(client, "?purpose=STITCHING"))).not.toContain("Puja");

    // A packing person cannot join a Jogadi team's new work either.
    const mixed = await client.send("post", "/api/v1/teams", {
      name: "Mixed",
      members: [{ karigarId: packer }],
    });

    expect(mixed.status, JSON.stringify(mixed.body)).toBe(400);
  });

  it("duplicate_suggestion_preserves_identity_and_ledger", async () => {
    const client = await owner();
    const ram = await karigar(client, "Ram Bahadur", "KARIGAR", 0, { phone: "9800000001" });
    const candidates = async (query: string) =>
      (await client.get(`/api/v1/karigars/duplicate-candidates?${query}`)).body.data.candidates as {
        id: string;
        match: string;
      }[];

    expect(await candidates("name=%20ram%20%20BAHADUR")).toEqual([
      expect.objectContaining({ id: ram, match: "EXACT_NAME" }),
    ]);
    expect(await candidates("name=Gita&phone=980-0000001")).toEqual([
      expect.objectContaining({ id: ram, match: "EXACT_PHONE" }),
    ]);
    expect(await candidates("name=Ram%20Bahadhur")).toEqual([expect.objectContaining({ id: ram, match: "SIMILAR" })]);
    expect(await candidates("name=Zed")).toEqual([]);

    // An exact match is refused until the user says it is a different person.
    const body = { name: "ram bahadur", category: "KARIGAR", payMode: "PER_PIECE" };
    const refused = await client.send("post", "/api/v1/karigars", body);

    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("DUPLICATE_PERSON");

    const second = await post(client, "/api/v1/karigars", { ...body, confirmDistinct: true });

    expect(second.karigar.id).not.toBe(ram);
    // A shared phone is allowed after the same confirmation.
    await post(client, "/api/v1/karigars", { ...body, name: "Gita", phone: "9800000001", confirmDistinct: true });

    // Candidate search is for people managers only.
    await createUser({ email: "staff@garment.test", role: "STAFF" });

    const staff = await loggedInClient("staff@garment.test");

    expect((await staff.get("/api/v1/karigars/duplicate-candidates?name=Ram")).status).toBe(403);
  });

  it("archive_and_post_serialize", async () => {
    const lot = await stitchedLot();
    const client = lot.owner;
    const puja = await karigar(client, "Puja", "PACKING_STAFF");
    const seasonId = await season(client, "Garmi", { startDate: daysAgo(10) });

    const [archived, packed] = await Promise.all([
      setStatus(client, puja, { seasonId, status: "ARCHIVED" }),
      client.send("post", "/api/v1/packing/entries", {
        lotId: lot.lotId,
        packerId: puja,
        rate: 2,
        packDate: today,
        lines: [{ sizeLabel: "S", quantity: 1 }],
      }),
    ]);

    // Either order is fine; nothing half-done, and no new work after the archive landed.
    expect(archived.status).toBe(200);
    expect([201, 400]).toContain(packed.status);

    const again = await client.send("post", "/api/v1/packing/entries", {
      lotId: lot.lotId,
      packerId: puja,
      rate: 2,
      packDate: today,
      lines: [{ sizeLabel: "S", quantity: 1 }],
    });

    expect(again.status).toBe(400);
  });

  it("with no season, the roster follows the person's own active flag", async () => {
    const client = await owner();
    const ram = await karigar(client, "Ram");

    await karigar(client, "Sita");
    expect((await client.send("patch", `/api/v1/karigars/${ram}/status`, { active: false })).status).toBe(200);

    expect(names(await roster(client, "roster=active"))).toEqual(["Sita"]);
    expect(names(await roster(client, "roster=archived"))).toEqual(["Ram"]);

    // The first season is seeded from whoever is active then.
    const first = await season(client, "Garmi");

    expect(names(await roster(client, `seasonId=${first}&roster=active`))).toEqual(["Sita"]);
  });

  it("a packing team keeps working with its eligible members only", async () => {
    const lot = await stitchedLot();
    const client = lot.owner;
    const puja = await karigar(client, "Puja", "PACKING_STAFF");
    const raju = await karigar(client, "Raju", "PACKING_STAFF");
    const teamId = await packingTeam(client, "Pack A", [puja, raju]);
    const seasonId = await season(client, "Garmi", { startDate: daysAgo(10) });

    expect((await setStatus(client, raju, { seasonId, status: "ARCHIVED" })).status).toBe(200);

    const { entry } = await post(client, "/api/v1/packing/entries", {
      lotId: lot.lotId,
      teamId,
      rate: 2,
      packDate: today,
      lines: [{ sizeLabel: "S", quantity: 1 }],
    });

    expect(names(entry.members)).toEqual(["Puja"]);
  });
});
