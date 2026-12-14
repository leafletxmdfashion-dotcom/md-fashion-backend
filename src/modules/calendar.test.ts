import { beforeEach, describe, expect, it } from "vitest";

import { prisma } from "../db/prisma";
import { factoryToday } from "../lib/business-date";
import { addDays, formatDay, monthOf, toCalendarIso } from "../lib/calendar";
import { karigar, post } from "../test/fixtures";
import { auditTypes, createUser, loggedInClient, resetDatabase, sql, type TestClient } from "../test/helpers";

// Each user sees and enters dates in AD or BS; the API keeps speaking AD. These tests cover the
// preference itself, month totals in the user's calendar, BS exports, and season start dates.

beforeEach(resetDatabase);

const today = factoryToday();

async function owner(email = "owner@garment.test") {
  const id = await createUser({ email, role: "OWNER", name: "Olivia Owner" });

  return { id, client: await loggedInClient(email) };
}

const setCalendar = (client: TestClient, calendar: unknown) => client.send("patch", "/api/v1/auth/me", { calendar });

describe("calendar preference", () => {
  it("starts on AD and is changed by the user for themselves only", async () => {
    const { id, client } = await owner();
    await createUser({ email: "staff@garment.test", role: "STAFF" });
    const staff = await loggedInClient("staff@garment.test");

    expect((await client.get("/api/v1/auth/me")).body.data.user.calendar).toBe("AD");

    const res = await setCalendar(client, "BS");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.user.calendar).toBe("BS");
    // Read back through a fresh session lookup (the session cache is cleared on change).
    expect((await client.get("/api/v1/auth/me")).body.data.user.calendar).toBe("BS");
    expect((await staff.get("/api/v1/auth/me")).body.data.user.calendar).toBe("AD");
    expect(await auditTypes(id)).toContain("USER_UPDATED");

    // Any signed-in user may choose their own calendar.
    expect((await setCalendar(staff, "BS")).status).toBe(200);
    expect((await setCalendar(client, "AD")).body.data.user.calendar).toBe("AD");
  });

  it("refuses anything but AD or BS, an empty change and unknown fields", async () => {
    const { client } = await owner();

    for (const bad of ["bs", "NS", "", null, 1, ["BS"], { $ne: "AD" }]) {
      expect((await setCalendar(client, bad)).status, JSON.stringify(bad)).toBe(400);
    }

    expect((await client.send("patch", "/api/v1/auth/me", {})).status).toBe(400);
    expect((await client.send("patch", "/api/v1/auth/me", { calendar: "BS", role: "OWNER" })).status).toBe(400);
    expect((await client.send("patch", "/api/v1/auth/me", { calendar: "BS", id: "x" })).status).toBe(400);
    expect((await client.get("/api/v1/auth/me")).body.data.user.calendar).toBe("AD");
  });

  it("still renames without touching the calendar", async () => {
    const { client } = await owner();

    await setCalendar(client, "BS");
    const res = await client.send("patch", "/api/v1/auth/me", { name: "Olivia" });

    expect(res.body.data.user).toMatchObject({ name: "Olivia", calendar: "BS" });
  });

  it("needs a session", async () => {
    const { client } = await owner();

    await client.send("post", "/api/v1/auth/logout");

    expect((await setCalendar(client, "BS")).status).toBe(401);
  });
});

describe("month totals follow the user's calendar", () => {
  // A day in this AD month but not this BS month, and one the other way round (both up to today).
  const ad = monthOf(today, "AD");
  const bs = monthOf(today, "BS");
  const onlyAd = [ad.from, addDays(bs.from, -1)].find((day) => day >= ad.from && day < bs.from && day <= today);
  const onlyBs = [bs.from].find((day) => day < ad.from);

  it("counts payments in this month by AD or BS months", async () => {
    const { client } = await owner();
    const ram = await karigar(client, "Ram");
    const pay = (entryDate: string, amount: number) =>
      post(client, "/api/v1/payments/entries", { karigarId: ram, type: "PAYMENT", amount, method: "CASH", entryDate });

    await pay(today, 100);

    if (onlyAd) await pay(onlyAd, 20);

    if (onlyBs) await pay(onlyBs, 3);

    const summary = async () =>
      (await client.get("/api/v1/payments/people")).body.data.summary as { paidThisMonth: string };

    expect((await summary()).paidThisMonth).toBe(onlyAd ? "120.00" : "100.00");

    await setCalendar(client, "BS");

    expect((await summary()).paidThisMonth).toBe(onlyBs ? "103.00" : "100.00");
  });

  it("groups the costing trend into the user's months", async () => {
    const { client } = await owner();
    const trend = async () =>
      (await client.get("/api/v1/costing/overview")).body.data as { calendar: string; trend: { month: string }[] };

    const adTrend = await trend();

    expect(adTrend.calendar).toBe("AD");
    expect(adTrend.trend).toHaveLength(12);
    expect(adTrend.trend.at(-1)!.month).toBe(ad.key);

    await setCalendar(client, "BS");

    const bsTrend = await trend();

    expect(bsTrend.calendar).toBe("BS");
    expect(bsTrend.trend.at(-1)!.month).toBe(bs.key);
    expect(new Set(bsTrend.trend.map((row: { month: string }) => row.month)).size).toBe(12);
  });

  it("falls back to AD months for dates the BS table does not cover, instead of failing", async () => {
    const { client } = await owner();

    await setCalendar(client, "BS");

    const payments = await client.get("/api/v1/payments/people?asOf=1900-01-15");

    expect(payments.status).toBe(200);

    const costing = await client.get("/api/v1/costing/overview?dateTo=1900-01-15");

    expect(costing.status).toBe(200);
    expect(costing.body.data.calendar).toBe("AD");
    expect(costing.body.data.trend.at(-1)!.month).toBe("1900-01");
  });
});

const BOM = String.fromCharCode(0xfeff);

describe("exports in BS", () => {
  it("writes BS dates for a BS user and says so in the header; AD users are unchanged", async () => {
    const { client } = await owner();
    const ram = await karigar(client, "Ram");

    await post(client, "/api/v1/payments/entries", {
      karigarId: ram,
      type: "PAYMENT",
      amount: 10,
      method: "CASH",
      entryDate: today,
    });

    const adCsv = await client.get("/api/v1/payments/ledger/export");

    expect(adCsv.status).toBe(200);
    expect(adCsv.text).toContain(`\n${today},`);
    expect(adCsv.text.split("\n")[0]!.replace(BOM, "")).toMatch(/^Date,/);
    expect(adCsv.headers["content-disposition"]).toContain(`-${today}.csv`);

    await setCalendar(client, "BS");

    const bsCsv = await client.get("/api/v1/payments/ledger/export");
    const bsToday = toCalendarIso(today, "BS");

    expect(bsCsv.text.split("\n")[0]!.replace(BOM, "")).toMatch(/^Date \(BS\),/);
    expect(bsCsv.text).toContain(`\n${bsToday},`);
    expect(bsCsv.text).not.toContain(`\n${today},`);
    expect(bsCsv.headers["content-disposition"]).toContain(`-${bsToday}.csv`);
  });
});

describe("season start dates", () => {
  const start = (client: TestClient, startDate: string, name = "Summer 2083") =>
    client.send("post", "/api/v1/seasons", { name, startDate, notes: null });
  const edit = (client: TestClient, id: string, body: object) => client.send("patch", `/api/v1/seasons/${id}`, body);
  const pay = (client: TestClient, karigarId: string, entryDate: string) =>
    client.send("post", "/api/v1/payments/entries", {
      karigarId,
      type: "PAYMENT",
      amount: 5,
      method: "CASH",
      entryDate,
    });

  it("may start in the future; work waits for that day; the start can be brought back", async () => {
    const { client } = await owner();
    const ram = await karigar(client, "Ram");
    const future = addDays(today, 30);
    const res = await start(client, future);

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.season).toMatchObject({ startDate: future, status: "OPEN", days: 0 });

    // Nothing can be dated before the season starts; the reason names the dates in the user's calendar.
    const early = await pay(client, ram, today);

    expect(early.status).toBe(409);
    expect(early.body.error.message).toContain(formatDay(future, "AD"));

    await setCalendar(client, "BS");

    const earlyBs = (await pay(client, ram, today)).body.error.message as string;

    expect(earlyBs).toContain(formatDay(today, "BS"));
    expect(earlyBs).toContain(formatDay(future, "BS"));
    expect(earlyBs).not.toContain(formatDay(future, "AD"));

    // A mistyped future start is corrected, and work can be posted again.
    const id = res.body.data.season.id as string;
    const fixed = await edit(client, id, { startDate: today });

    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    expect(fixed.body.data.season.startDate).toBe(today);
    expect((await pay(client, ram, today)).status).toBe(201);
  });

  it("may start on any day, even inside the last season; each season keeps only its own work", async () => {
    const { client } = await owner();
    const ram = await karigar(client, "Ram");
    const winter = (await start(client, addDays(today, -100), "Winter 2082")).body.data.season;

    expect((await pay(client, ram, addDays(today, -50))).status).toBe(201);

    const ended = await client.send("post", `/api/v1/seasons/${winter.id}/end`, { endDate: addDays(today, -40) });

    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect((await client.get("/api/v1/seasons")).body.data.next.lastEnd).toBe(addDays(today, -40));

    const closedWith = ended.body.data.season.figures;

    // Starts before the last season even began: it overlaps all of it.
    const summer = await start(client, addDays(today, -120));

    expect(summer.status, JSON.stringify(summer.body)).toBe(201);

    // Work dated inside the overlap belongs to the season that accepted it.
    expect((await pay(client, ram, addDays(today, -60))).status).toBe(201);

    const owners = await sql(
      "SELECT s.name FROM karigar_ledger e JOIN seasons s ON s.id = e.season_id ORDER BY e.entry_date",
    );

    expect(owners.rows.map((row: { name: string }) => row.name)).toEqual(["Summer 2083", "Winter 2082"]);

    // The ended season's figures stay as they closed.
    expect((await client.get(`/api/v1/seasons/${winter.id}`)).body.data.season.figures).toEqual(closedWith);

    // Ending the new season looks only at its own work, not the old season's later dates.
    const id = summer.body.data.season.id as string;
    const check = (await client.get(`/api/v1/seasons/${id}/close-check`)).body.data;

    expect(check.end.lastPosting).toBe(addDays(today, -60));
    expect((await edit(client, id, { startDate: addDays(today, -130) })).status).toBe(200);
    expect((await client.send("post", `/api/v1/seasons/${id}/end`, { endDate: addDays(today, -60) })).status).toBe(200);
  });

  it("will not move the start past work already posted in the season", async () => {
    const { client } = await owner();
    const ram = await karigar(client, "Ram");
    const season = (await start(client, addDays(today, -10))).body.data.season;

    expect((await pay(client, ram, addDays(today, -5))).status).toBe(201);

    const late = await edit(client, season.id, { startDate: addDays(today, -4) });

    expect(late.status).toBe(400);
    expect(late.body.error.details.startDate[0]).toContain(formatDay(addDays(today, -5), "AD"));
    expect((await edit(client, season.id, { startDate: addDays(today, -5) })).status).toBe(200);
  });

  it("claims earlier records when the first season is moved back to cover them", async () => {
    const { client } = await owner();
    const ram = await karigar(client, "Ram");

    expect((await pay(client, ram, addDays(today, -20))).status).toBe(201);

    const season = (await start(client, addDays(today, -10))).body.data.season;
    const ledgerSeason = async () =>
      (await sql(`SELECT season_id FROM karigar_ledger WHERE type = 'PAYMENT'`)).rows[0]!.season_id as string | null;

    expect(await ledgerSeason()).toBeNull();
    expect((await edit(client, season.id, { startDate: addDays(today, -30) })).status).toBe(200);
    expect(await ledgerSeason()).toBe(season.id);
  });

  it("refuses dates that do not exist and leaves ended seasons alone", async () => {
    const { client } = await owner();

    for (const bad of ["2026-02-30", "2026-13-01", "21 Mangsir 2083", "", "2083-08-21T00:00:00Z"]) {
      expect((await start(client, bad)).status, bad).toBe(400);
    }

    const season = (await start(client, addDays(today, -10))).body.data.season;

    expect((await client.send("post", `/api/v1/seasons/${season.id}/end`, {})).status).toBe(200);
    expect((await edit(client, season.id, { startDate: addDays(today, -11) })).status).toBe(409);
  });

  it("only season managers can move a start", async () => {
    const { client } = await owner();
    const season = (await start(client, today)).body.data.season;

    await createUser({ email: "staff@garment.test", role: "STAFF" });
    const staff = await loggedInClient("staff@garment.test");

    expect((await edit(staff, season.id, { startDate: addDays(today, -1) })).status).toBe(403);
    expect((await prisma.season.findUnique({ where: { id: season.id } }))!.startDate.toISOString().slice(0, 10)).toBe(
      today,
    );
  });
});

describe("season end dates", () => {
  const start = (client: TestClient, startDate: string, name = "Summer 2088") =>
    client.send("post", "/api/v1/seasons", { name, startDate, notes: null });
  const end = (client: TestClient, id: string, body: object = {}) =>
    client.send("post", `/api/v1/seasons/${id}/end`, body);
  const pay = (client: TestClient, karigarId: string, entryDate: string) =>
    client.send("post", "/api/v1/payments/entries", {
      karigarId,
      type: "PAYMENT",
      amount: 5,
      method: "CASH",
      entryDate,
    });

  it("ends a season that starts in the future on its start day by default, and reopens it", async () => {
    const { client } = await owner();
    const future = addDays(today, 31);
    const season = (await start(client, future)).body.data.season;

    // Its summary and end check work before it starts, over its first day only.
    const check = await client.get(`/api/v1/seasons/${season.id}/close-check`);

    expect(check.status).toBe(200);
    expect(check.body.data.end).toEqual({ suggested: future, lastPosting: null });
    expect((await client.get(`/api/v1/seasons/${season.id}/summary`)).status).toBe(200);

    const ended = await end(client, season.id);

    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.data.season).toMatchObject({ status: "CLOSED", startDate: future, endDate: future, days: 1 });

    const reopened = await client.send("post", `/api/v1/seasons/${season.id}/reopen`, { reason: "Ended by mistake" });

    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
    expect(reopened.body.data.season).toMatchObject({ status: "OPEN", endDate: null });
  });

  it("ends on any day from its start, past or future, but not before it starts", async () => {
    const { client } = await owner();
    const future = addDays(today, 31);
    const season = (await start(client, future)).body.data.season;

    const early = await end(client, season.id, { endDate: addDays(today, 10) });

    expect(early.status).toBe(400);
    expect(early.body.error.details.endDate[0]).toBe(
      `Summer 2088 starts on ${formatDay(future, "AD")}. Choose that day or a later one to end it on, or change its start first.`,
    );

    const later = await end(client, season.id, { endDate: addDays(today, 90) });

    expect(later.status, JSON.stringify(later.body)).toBe(200);
    expect(later.body.data.season).toMatchObject({ endDate: addDays(today, 90), days: 60 });

    // The next season may start on any day, even inside that one.
    expect((await start(client, addDays(today, 89), "Winter 2088")).status).toBe(201);
  });

  it("ends a running season ahead of time: its later days are locked and its figures are kept", async () => {
    const { client } = await owner();
    const ram = await karigar(client, "Ram");
    const season = (await start(client, addDays(today, -10))).body.data.season;

    expect((await pay(client, ram, addDays(today, -5))).status).toBe(201);

    const check = (await client.get(`/api/v1/seasons/${season.id}/close-check`)).body.data;

    expect(check.end).toEqual({ suggested: today, lastPosting: addDays(today, -5) });

    // Not before work already posted in it.
    const tooEarly = await end(client, season.id, { endDate: addDays(today, -6) });

    expect(tooEarly.status).toBe(400);
    expect(tooEarly.body.error.details.endDate[0]).toContain(formatDay(addDays(today, -5), "AD"));

    const ended = await end(client, season.id, { endDate: addDays(today, 20) });

    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.data.season).toMatchObject({ endDate: addDays(today, 20), days: 31 });

    // Today belongs to the ended season now and no season is open: nothing can be posted, and the
    // reason says what to do next.
    const locked = await pay(client, ram, today);

    expect(locked.status).toBe(409);
    expect(locked.body.error).toEqual({
      code: "SEASON_NOT_OPEN",
      message: "No season is open. Start the next season on the Seasons page first.",
    });

    const summary = (await client.get(`/api/v1/seasons/${season.id}/summary`)).body.data;

    expect(summary.season).toMatchObject({ status: "CLOSED", endDate: addDays(today, 20) });
    expect(summary.figures).not.toBeNull();
  });

  it("refuses end dates that do not exist", async () => {
    const { client } = await owner();
    const season = (await start(client, addDays(today, -3))).body.data.season;

    for (const bad of ["2026-02-30", "tomorrow", "", 20261207]) {
      expect((await end(client, season.id, { endDate: bad })).status, String(bad)).toBe(400);
    }
  });
});
