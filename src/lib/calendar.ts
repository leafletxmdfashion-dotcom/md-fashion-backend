import { dateConfigMap } from "nepali-date-converter";

// Bikram Sambat (BS) ⇄ AD for business dates. Dates are stored and sent as AD (YYYY-MM-DD); BS is
// only how a user sees, enters and groups them. Pure arithmetic on whole days counted in UTC, so the
// result never depends on the device or server timezone. Month lengths come from
// nepali-date-converter's table (cross-checked day by day against bikram-sambat for 2001–2090).
//
// This file is copied verbatim to md_frontend/lib/calendar.ts (a backend test fails if they differ).

export type Calendar = "AD" | "BS";

/** A calendar date; month is 1–12. */
export interface Ymd {
  year: number;
  month: number;
  day: number;
}

export const BS_MONTHS = [
  "Baisakh",
  "Jestha",
  "Asar",
  "Shrawan",
  "Bhadra",
  "Asoj",
  "Kartik",
  "Mangsir",
  "Poush",
  "Magh",
  "Falgun",
  "Chaitra",
] as const;

const AD_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * The last BS year whose month lengths the Nepal Panchanga Nirnayak Samiti has published. Later
 * years are projections and can change when the official calendar comes out; stored dates are AD,
 * so a correction only changes how those dates are shown, never the data.
 */
export const BS_CONFIRMED_THROUGH = 2083;

const DAY_MS = 86_400_000;
/** 1 Baisakh 2000 BS. */
const EPOCH = Date.UTC(1943, 3, 14);
const FIRST_YEAR = 2000;

const config = dateConfigMap as unknown as Record<string, Record<string, number>>;
const MONTH_DAYS: number[][] = Object.keys(config)
  .map(Number)
  .sort((a, b) => a - b)
  .map((year, index) => {
    const days = Object.values(config[String(year)]!);

    if (year !== FIRST_YEAR + index || days.length !== 12 || days.some((d) => d < 29 || d > 32)) {
      throw new Error(`Bikram Sambat table is malformed at ${year}.`);
    }

    return days;
  });

/** Days from the epoch to 1 Baisakh of each year (one extra entry: the end of the table). */
const YEAR_START: number[] = [0];

for (const months of MONTH_DAYS) YEAR_START.push(YEAR_START.at(-1)! + months.reduce((a, b) => a + b, 0));

const TABLE_DAYS = YEAR_START.at(-1)!;

export const BS_FIRST_YEAR = FIRST_YEAR;
export const BS_LAST_YEAR = FIRST_YEAR + MONTH_DAYS.length - 1;

const pad = (value: number, size = 2) => String(value).padStart(size, "0");

/** YYYY-MM-DD for a calendar date (either calendar). */
export const isoOf = ({ year, month, day }: Ymd) => `${pad(year, 4)}-${pad(month)}-${pad(day)}`;

/** Milliseconds of an AD date at UTC midnight (years 0–99 included). */
function utc(year: number, month: number, day: number): number {
  const date = new Date(Date.UTC(2000, month - 1, day));

  date.setUTCFullYear(year, month - 1, day);

  return date.getTime();
}

/** A real AD date written YYYY-MM-DD, else null. */
export function parseIso(value: string): Ymd | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);

  if (!match) return null;

  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(utc(year, month, day));

  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? { year, month, day }
    : null;
}

function dayNumber(iso: string): number {
  const date = parseIso(iso);

  if (!date) throw new RangeError(`Not a date: ${iso}`);

  return Math.round((utc(date.year, date.month, date.day) - EPOCH) / DAY_MS);
}

function isoFromDayNumber(days: number): string {
  const date = new Date(EPOCH + days * DAY_MS);

  return isoOf({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() });
}

/** First and last AD dates the BS table covers. */
export const BS_MIN_AD = isoFromDayNumber(0);
export const BS_MAX_AD = isoFromDayNumber(TABLE_DAYS - 1);

/** Whether an AD date can be shown in BS. */
export function inBsRange(iso: string): boolean {
  if (!parseIso(iso)) return false;

  const days = dayNumber(iso);

  return days >= 0 && days < TABLE_DAYS;
}

/** Days in a BS month (1–12). Throws RangeError outside the table. */
export function bsMonthDays(year: number, month: number): number {
  const days = Number.isInteger(year) && Number.isInteger(month) ? MONTH_DAYS[year - FIRST_YEAR]?.[month - 1] : undefined;

  if (days === undefined) throw new RangeError(`No Bikram Sambat month ${year}-${month}.`);

  return days;
}

/** AD (YYYY-MM-DD) → BS. Throws RangeError for an invalid date or one outside the table. */
export function adToBs(iso: string): Ymd {
  const days = dayNumber(iso);

  if (days < 0 || days >= TABLE_DAYS) throw new RangeError(`${iso} is outside the Bikram Sambat calendar.`);

  let index = 0;

  while (YEAR_START[index + 1]! <= days) index++;

  const months = MONTH_DAYS[index]!;
  let rest = days - YEAR_START[index]!;
  let month = 0;

  while (rest >= months[month]!) rest -= months[month++]!;

  return { year: FIRST_YEAR + index, month: month + 1, day: rest + 1 };
}

/** BS → AD (YYYY-MM-DD). Throws RangeError for a day the month does not have: nothing rolls over. */
export function bsToAd({ year, month, day }: Ymd): string {
  const length = bsMonthDays(year, month);

  if (!Number.isInteger(day) || day < 1 || day > length) {
    throw new RangeError(`${BS_MONTHS[month - 1]} ${year} has ${length} days.`);
  }

  const months = MONTH_DAYS[year - FIRST_YEAR]!;
  let days = YEAR_START[year - FIRST_YEAR]! + day - 1;

  for (let index = 0; index < month - 1; index++) days += months[index]!;

  return isoFromDayNumber(days);
}

/** The date `days` after (or before, when negative) an AD date. */
export function addDays(iso: string, days: number): string {
  return isoFromDayNumber(dayNumber(iso) + days);
}

/** Whether the date falls in a BS year whose month lengths are not yet official. */
export function isProvisional(iso: string): boolean {
  return inBsRange(iso) && adToBs(iso).year > BS_CONFIRMED_THROUGH;
}

// ── Periods (either calendar) ──────────────────────────────────────────────

export interface Period {
  /** YYYY-MM (month) or YYYY (year), in the calendar's own numbering. */
  key: string;
  /** First and last AD dates of the period, inclusive. */
  from: string;
  to: string;
}

/** A month by its key (YYYY-MM in the calendar's numbering). Throws RangeError for a bad key. */
export function monthByKey(key: string, calendar: Calendar): Period {
  const match = /^(\d{4})-(\d{2})$/.exec(key);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);

  if (!match || month < 1 || month > 12) throw new RangeError(`Not a month: ${key}`);

  if (calendar === "BS") {
    return { key, from: bsToAd({ year, month, day: 1 }), to: bsToAd({ year, month, day: bsMonthDays(year, month) }) };
  }

  const last = new Date(utc(year, month + 1, 1) - DAY_MS).getUTCDate();

  return { key, from: isoOf({ year, month, day: 1 }), to: isoOf({ year, month, day: last }) };
}

/** The month a date falls in. */
export function monthOf(iso: string, calendar: Calendar): Period {
  const date = calendar === "BS" ? adToBs(iso) : parseIso(iso);

  if (!date) throw new RangeError(`Not a date: ${iso}`);

  return monthByKey(`${pad(date.year, 4)}-${pad(date.month)}`, calendar);
}

/** The month `count` months after (negative: before) a month key. */
export function shiftMonth(key: string, count: number, calendar: Calendar): Period {
  const [year, month] = key.split("-").map(Number) as [number, number];
  const index = year * 12 + (month - 1) + count;

  return monthByKey(`${pad(Math.floor(index / 12), 4)}-${pad((index % 12) + 1)}`, calendar);
}

/** The `count` months ending with the one `iso` falls in, oldest first. */
export function lastMonths(iso: string, count: number, calendar: Calendar): Period[] {
  const current = monthOf(iso, calendar);

  return Array.from({ length: count }, (_, index) => shiftMonth(current.key, index - count + 1, calendar));
}

/** The calendar year a date falls in (BS: 1 Baisakh to the end of Chaitra). */
export function yearOf(iso: string, calendar: Calendar): Period {
  if (calendar === "BS") {
    const { year } = adToBs(iso);

    return {
      key: String(year),
      from: bsToAd({ year, month: 1, day: 1 }),
      to: bsToAd({ year, month: 12, day: bsMonthDays(year, 12) }),
    };
  }

  const date = parseIso(iso);

  if (!date) throw new RangeError(`Not a date: ${iso}`);

  const year = pad(date.year, 4);

  return { key: year, from: `${year}-01-01`, to: `${year}-12-31` };
}

/** Nepal's fiscal year a date falls in: 1 Shrawan to the end of Asar. Key "2083/84". */
export function fiscalYearOf(iso: string): Period {
  const bs = adToBs(iso);
  const start = bs.month >= 4 ? bs.year : bs.year - 1;

  return {
    key: `${start}/${pad((start + 1) % 100)}`,
    from: bsToAd({ year: start, month: 4, day: 1 }),
    to: bsToAd({ year: start + 1, month: 3, day: bsMonthDays(start + 1, 3) }),
  };
}

// ── Text ───────────────────────────────────────────────────────────────────

/** "Mangsir 2083" / "Dec 2026" for a month key; `year: false` drops the year. */
export function monthLabel(key: string, calendar: Calendar, { year = true } = {}): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  const name = (calendar === "BS" ? BS_MONTHS : AD_MONTHS)[m - 1];

  if (!name) return key;

  return year ? `${name} ${y}` : name;
}

/**
 * "21 Mangsir 2083" (BS) or "7 Dec 2026" (AD). An AD date outside the BS table falls back to AD;
 * anything that is not a date is returned as given.
 */
export function formatDay(iso: string, calendar: Calendar, { year = true } = {}): string {
  const ad = parseIso(iso);

  if (!ad) return iso;

  const bs = calendar === "BS" && inBsRange(iso);
  const date = bs ? adToBs(iso) : ad;
  const text = `${date.day} ${(bs ? BS_MONTHS : AD_MONTHS)[date.month - 1]}`;

  return year ? `${text} ${date.year}` : text;
}

/** The YYYY-MM-DD a user reads or types in their calendar (BS numbering for BS). */
export function toCalendarIso(iso: string, calendar: Calendar): string {
  return calendar === "BS" && inBsRange(iso) ? isoOf(adToBs(iso)) : iso;
}

/**
 * Reads a date typed in the user's calendar (YYYY-MM-DD; "/" or "." also accepted; month and day
 * may have one digit) into AD YYYY-MM-DD. Null when it is not a real date of that calendar.
 */
export function fromCalendarText(text: string, calendar: Calendar): string | null {
  const match = /^\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s*$/.exec(text);

  if (!match) return null;

  const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };

  if (calendar === "AD") {
    const iso = isoOf(date);

    return parseIso(iso) ? iso : null;
  }

  try {
    return bsToAd(date);
  } catch {
    return null;
  }
}
