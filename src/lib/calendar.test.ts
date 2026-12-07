import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import NepaliDate from "nepali-date-converter";
import { describe, expect, it } from "vitest";

import {
  BS_CONFIRMED_THROUGH,
  BS_LAST_YEAR,
  BS_MAX_AD,
  BS_MIN_AD,
  addDays,
  adToBs,
  bsMonthDays,
  bsToAd,
  fiscalYearOf,
  formatDay,
  fromCalendarText,
  inBsRange,
  isProvisional,
  isoOf,
  lastMonths,
  monthByKey,
  monthLabel,
  monthOf,
  parseIso,
  shiftMonth,
  toCalendarIso,
  yearOf,
} from "./calendar";

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

describe("BS conversion", () => {
  it.each([
    // Published calendar days (Nepal Panchanga Nirnayak Samiti), incl. New Year and fiscal year.
    ["2026-12-07", { year: 2083, month: 8, day: 21 }],
    ["2026-11-17", { year: 2083, month: 8, day: 1 }],
    ["2026-11-16", { year: 2083, month: 7, day: 30 }],
    ["2026-04-14", { year: 2083, month: 1, day: 1 }],
    ["2026-04-13", { year: 2082, month: 12, day: 30 }],
    ["2026-07-17", { year: 2083, month: 4, day: 1 }],
    ["2025-04-14", { year: 2082, month: 1, day: 1 }],
    ["2024-02-29", { year: 2080, month: 11, day: 17 }],
    ["2000-01-01", { year: 2056, month: 9, day: 17 }],
    ["1943-04-14", { year: 2000, month: 1, day: 1 }],
  ])("%s is %o", (ad, bs) => {
    expect(adToBs(ad)).toEqual(bs);
    expect(bsToAd(bs)).toBe(ad);
  });

  it("agrees with nepali-date-converter's own converter on every day of the table", () => {
    let checked = 0;

    for (let ms = Date.parse(`${BS_MIN_AD}T00:00:00Z`); ms <= Date.parse(`${BS_MAX_AD}T00:00:00Z`); ms += DAY) {
      const ad = iso(ms);
      const [y, m, d] = ad.split("-").map(Number) as [number, number, number];
      // The library reads local fields of the Date it is given.
      const reference = new NepaliDate(new Date(y, m - 1, d)).getBS();
      const bs = adToBs(ad);

      if (bs.year !== reference.year || bs.month !== reference.month + 1 || bs.day !== reference.date) {
        throw new Error(`${ad}: ${isoOf(bs)} ≠ library ${reference.year}-${reference.month + 1}-${reference.date}`);
      }

      if (bsToAd(bs) !== ad) throw new Error(`round trip ${ad} → ${isoOf(bs)} → ${bsToAd(bs)}`);

      checked++;
    }

    expect(checked).toBeGreaterThan(33_000);
  });

  it("walks the calendar one day at a time with no gaps or repeats", () => {
    let previous = adToBs(BS_MIN_AD);

    for (let ad = addDays(BS_MIN_AD, 1); ad <= BS_MAX_AD; ad = addDays(ad, 1)) {
      const bs = adToBs(ad);
      const next =
        previous.day < bsMonthDays(previous.year, previous.month)
          ? { ...previous, day: previous.day + 1 }
          : previous.month < 12
            ? { year: previous.year, month: previous.month + 1, day: 1 }
            : { year: previous.year + 1, month: 1, day: 1 };

      if (isoOf(bs) !== isoOf(next)) throw new Error(`${ad}: expected ${isoOf(next)}, got ${isoOf(bs)}`);

      previous = bs;
    }

    expect(previous).toEqual({ year: BS_LAST_YEAR, month: 12, day: bsMonthDays(BS_LAST_YEAR, 12) });
  });

  it("refuses days a month does not have instead of rolling over", () => {
    // Mangsir 2083 has 29 days.
    expect(bsMonthDays(2083, 8)).toBe(29);
    expect(() => bsToAd({ year: 2083, month: 8, day: 30 })).toThrow(RangeError);
    expect(() => bsToAd({ year: 2083, month: 8, day: 0 })).toThrow(RangeError);
    expect(() => bsToAd({ year: 2083, month: 13, day: 1 })).toThrow(RangeError);
    expect(() => bsToAd({ year: 2083, month: 0, day: 1 })).toThrow(RangeError);
    expect(() => bsToAd({ year: 2083, month: 1.5, day: 1 })).toThrow(RangeError);
    expect(() => bsToAd({ year: 2083, month: 1, day: 1.5 })).toThrow(RangeError);
    expect(() => bsToAd({ year: 1999, month: 12, day: 30 })).toThrow(RangeError);
    expect(() => bsToAd({ year: BS_LAST_YEAR + 1, month: 1, day: 1 })).toThrow(RangeError);
  });

  it("refuses AD dates outside the table or that do not exist", () => {
    expect(() => adToBs(addDays(BS_MIN_AD, -1))).toThrow(RangeError);
    expect(() => adToBs(addDays(BS_MAX_AD, 1))).toThrow(RangeError);
    expect(() => adToBs("2026-02-29")).toThrow(RangeError);
    expect(() => adToBs("2026-13-01")).toThrow(RangeError);
    expect(() => adToBs("7 Dec 2026")).toThrow(RangeError);
    expect(inBsRange(BS_MIN_AD)).toBe(true);
    expect(inBsRange(BS_MAX_AD)).toBe(true);
    expect(inBsRange(addDays(BS_MAX_AD, 1))).toBe(false);
    expect(inBsRange("garbage")).toBe(false);
  });

  it("marks years after the last published one as provisional", () => {
    expect(BS_CONFIRMED_THROUGH).toBe(2083);
    expect(isProvisional("2027-04-13")).toBe(false); // 30 Chaitra 2083
    expect(isProvisional("2027-04-14")).toBe(true); // 1 Baisakh 2084
    expect(isProvisional("not a date")).toBe(false);
  });
});

describe("AD parsing", () => {
  it("accepts only real dates", () => {
    expect(parseIso("2024-02-29")).toEqual({ year: 2024, month: 2, day: 29 });
    expect(parseIso("2023-02-29")).toBeNull();
    expect(parseIso("2026-04-31")).toBeNull();
    expect(parseIso("2026-4-1")).toBeNull();
    expect(parseIso("2026-04-01T00:00:00Z")).toBeNull();
    expect(parseIso("0099-01-01")).toEqual({ year: 99, month: 1, day: 1 });
  });

  it("adds days across months, years and leap days", () => {
    expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(addDays("2024-02-29", 1)).toBe("2024-03-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2027-01-01", -1)).toBe("2026-12-31");
  });
});

describe("periods", () => {
  it("gives AD months with their real lengths", () => {
    expect(monthOf("2026-12-07", "AD")).toEqual({ key: "2026-12", from: "2026-12-01", to: "2026-12-31" });
    expect(monthByKey("2024-02", "AD").to).toBe("2024-02-29");
    expect(monthByKey("2026-02", "AD").to).toBe("2026-02-28");
    expect(monthByKey("2026-04", "AD").to).toBe("2026-04-30");
  });

  it("gives BS months as AD ranges", () => {
    expect(monthOf("2026-12-07", "BS")).toEqual({ key: "2083-08", from: "2026-11-17", to: "2026-12-15" });
    expect(monthOf("2026-11-16", "BS")).toEqual({ key: "2083-07", from: "2026-10-18", to: "2026-11-16" });
  });

  it("tiles every BS month with no gap or overlap", () => {
    let month = monthByKey("2000-01", "BS");

    while (month.key !== `${BS_LAST_YEAR}-12`) {
      const next = shiftMonth(month.key, 1, "BS");

      if (next.from !== addDays(month.to, 1)) throw new Error(`${month.key} → ${next.key} not adjacent`);

      month = next;
    }

    expect(month.to).toBe(BS_MAX_AD);
  });

  it("shifts months across year ends in both calendars", () => {
    expect(shiftMonth("2083-12", 1, "BS").key).toBe("2084-01");
    expect(shiftMonth("2083-01", -1, "BS").key).toBe("2082-12");
    expect(shiftMonth("2026-01", -13, "AD").key).toBe("2024-12");
    expect(lastMonths("2026-12-07", 12, "BS").map((m) => m.key)).toEqual([
      "2082-09",
      "2082-10",
      "2082-11",
      "2082-12",
      "2083-01",
      "2083-02",
      "2083-03",
      "2083-04",
      "2083-05",
      "2083-06",
      "2083-07",
      "2083-08",
    ]);
  });

  it("rejects malformed month keys", () => {
    expect(() => monthByKey("2083-13", "BS")).toThrow(RangeError);
    expect(() => monthByKey("2083-00", "AD")).toThrow(RangeError);
    expect(() => monthByKey("2083-8", "BS")).toThrow(RangeError);
    expect(() => monthByKey("' OR 1=1 --", "AD")).toThrow(RangeError);
  });

  it("gives years and Nepal's fiscal year", () => {
    expect(yearOf("2026-12-07", "AD")).toEqual({ key: "2026", from: "2026-01-01", to: "2026-12-31" });
    expect(yearOf("2026-12-07", "BS")).toEqual({ key: "2083", from: "2026-04-14", to: "2027-04-13" });
    expect(fiscalYearOf("2026-12-07")).toMatchObject({ key: "2083/84", from: "2026-07-17" });
    expect(fiscalYearOf("2026-07-16").key).toBe("2082/83");
    expect(fiscalYearOf("2026-07-17").key).toBe("2083/84");
    expect(addDays(fiscalYearOf("2026-07-16").to, 1)).toBe("2026-07-17");
  });
});

describe("text", () => {
  it("formats days in either calendar", () => {
    expect(formatDay("2026-12-07", "AD")).toBe("7 Dec 2026");
    expect(formatDay("2026-12-07", "BS")).toBe("21 Mangsir 2083");
    expect(formatDay("2026-12-07", "BS", { year: false })).toBe("21 Mangsir");
    // Outside the BS table: shown in AD rather than failing.
    expect(formatDay("1900-01-01", "BS")).toBe("1 Jan 1900");
    expect(formatDay("not a date", "BS")).toBe("not a date");
  });

  it("labels months", () => {
    expect(monthLabel("2083-08", "BS")).toBe("Mangsir 2083");
    expect(monthLabel("2026-12", "AD")).toBe("Dec 2026");
    expect(monthLabel("2026-12", "AD", { year: false })).toBe("Dec");
  });

  it("reads typed dates in the user's calendar", () => {
    expect(fromCalendarText("2083-08-21", "BS")).toBe("2026-12-07");
    expect(fromCalendarText("2083/8/21", "BS")).toBe("2026-12-07");
    expect(fromCalendarText(" 2083.08.21 ", "BS")).toBe("2026-12-07");
    expect(fromCalendarText("2083-08-30", "BS")).toBeNull();
    expect(fromCalendarText("2026-12-07", "AD")).toBe("2026-12-07");
    expect(fromCalendarText("2026-02-30", "AD")).toBeNull();
    expect(fromCalendarText("21 Mangsir 2083", "BS")).toBeNull();
    expect(fromCalendarText("", "BS")).toBeNull();
    expect(toCalendarIso("2026-12-07", "BS")).toBe("2083-08-21");
    expect(toCalendarIso("2026-12-07", "AD")).toBe("2026-12-07");
  });
});

describe("frontend copy", () => {
  const copy = path.resolve(__dirname, "../../../md_frontend/lib/calendar.ts");

  it.runIf(existsSync(copy))("matches this file exactly", () => {
    expect(readFileSync(copy, "utf8")).toBe(readFileSync(path.resolve(__dirname, "calendar.ts"), "utf8"));
  });
});
