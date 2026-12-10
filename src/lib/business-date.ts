import { z } from "zod";

import { Prisma } from "../db/prisma";
import { addDays, inBsRange, monthOf, type Calendar, type Period } from "./calendar";

// ponytail: one factory, one timezone; make it a setting if a second site opens elsewhere.
export const FACTORY_TIME_ZONE = "Asia/Kathmandu";

/** Today's date (YYYY-MM-DD) at the factory, whatever timezone the server runs in. */
export function factoryToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: FACTORY_TIME_ZONE }).format(now);
}

/** A business date (purchase, cutting, issue, receipt): any valid day up to the factory's today. */
export const businessDate = z.iso
  .date("Enter a valid date.")
  .refine((value) => value <= factoryToday(), "Date cannot be in the future.");

/** The month (in the user's calendar) a date falls in, as AD dates: BS Mangsir 2083 = 2026-11-17…12-15. */
export function monthAt(calendar: Calendar, date: string = factoryToday()): Period {
  return monthOf(date, calendarAt(calendar, date));
}

/** BS tables cover 1943–2034 only: dates (and the year before them) outside that use AD months. */
export function calendarAt(calendar: Calendar, date: string): Calendar {
  return calendar === "BS" && inBsRange(date) && inBsRange(addDays(date, -366)) ? "BS" : "AD";
}

/**
 * SQL that names the month (key from `months`) a date column falls in, else NULL, so totals can be
 * grouped by the user's calendar months (BS months do not start on the 1st).
 */
export function monthKeySql(column: Prisma.Sql, months: Period[]): Prisma.Sql {
  if (months.length === 0) return Prisma.sql`NULL::text`;

  return Prisma.sql`CASE ${Prisma.join(
    months.map((month) => Prisma.sql`WHEN ${column} BETWEEN ${month.from}::date AND ${month.to}::date THEN ${month.key}`),
    " ",
  )} END`;
}
