import type { Request, Response } from "express";
import { z } from "zod";

import { FACTORY_TIME_ZONE, factoryToday } from "./business-date";
import { toCalendarIso, type Calendar } from "./calendar";
import { AppError, ErrorCode } from "./errors";
import { toCsv } from "./list-query";
import { calendarOf } from "./request";

// Every list's "Export" runs here: the same query as the list (same filters, sort and
// permission rules), all matching rows rather than one page, built into CSV on the server.

/**
 * Most rows one export returns. One query fetches up to EXPORT_MAX + 1 rows, so the file is a
 * single consistent snapshot; more than EXPORT_MAX is refused (never silently cut short).
 * ponytail: built in memory; stream with a cursor if exports ever need to be larger.
 */
export const EXPORT_MAX = 50_000;

/** Byte-order mark, so spreadsheet apps read the file as UTF-8. */
export const BOM = String.fromCharCode(0xfeff);

export type Cell = string | number | boolean | Date | null | undefined;

export interface CsvColumn<T> {
  header: string;
  value: (row: T) => Cell;
}

/** `?ids=a,b` limits the export to rows the user selected (still within the current filters). */
const idsSchema = z
  .string()
  .optional()
  .transform((raw) => (raw ? raw.split(",").filter(Boolean) : undefined))
  .pipe(z.array(z.uuid()).max(1_000, "Select at most 1,000 rows to export.").optional());

export function selectedIds(req: Request): Set<string> | null {
  const ids = idsSchema.parse((req.query as Record<string, unknown>).ids);
  return ids ? new Set(ids) : null;
}

/** The list query widened to every matching row (plus one, to detect too many). */
export function allRows<Q extends object>(query: Q): Q & { page: number; pageSize: number } {
  return { ...query, page: 1, pageSize: EXPORT_MAX + 1 };
}

function cell(value: Cell): string | number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return value;
}

const factoryTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: FACTORY_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/**
 * A cell as a BS user reads it: a date (YYYY-MM-DD) in BS, a timestamp as its BS date and factory
 * time. Anything else (or a date outside the BS calendar) is left as it is.
 */
function inCalendar(value: string | number | null, calendar: Calendar): string | number | null {
  if (calendar === "AD" || typeof value !== "string") return value;

  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return toCalendarIso(value, calendar);

  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)) {
    const at = new Date(value);
    const date = factoryToday(at);
    const bs = toCalendarIso(date, calendar);

    return bs === date ? value : `${bs} ${factoryTime.format(at)}`;
  }

  return value;
}

/**
 * Sends `rows` (already filtered and sorted by the list query) as CSV. Selected ids, when given,
 * narrow it further; `rowId` must match the id the table uses for the row.
 */
export function sendCsv<T>(
  req: Request,
  res: Response,
  name: string,
  columns: CsvColumn<T>[],
  rows: T[],
  rowId: (row: T) => string,
): void {
  if (rows.length > EXPORT_MAX) {
    throw new AppError(
      400,
      ErrorCode.BAD_REQUEST,
      `More than ${EXPORT_MAX.toLocaleString("en-IN")} rows match. Narrow the filters or dates to export.`,
    );
  }

  const ids = selectedIds(req);
  const picked = ids ? rows.filter((row) => ids.has(rowId(row))) : rows;

  // A BS user's file has BS dates; each column that has any says so in its header.
  const calendar = calendarOf(req);
  const converted = new Set<number>();
  const body = picked.map((row) =>
    columns.map((column, index) => {
      const value = cell(column.value(row));
      const shown = inCalendar(value, calendar);

      if (shown !== value) converted.add(index);

      return shown;
    }),
  );
  const headers = columns.map((column, index) => (converted.has(index) ? `${column.header} (BS)` : column.header));
  const stamp = toCalendarIso(factoryToday(), calendar);

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${name}${ids ? "-selected" : ""}-${stamp}.csv"`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Export-Rows", String(picked.length));
  // BOM so spreadsheet apps read the file as UTF-8.
  res.send(`${BOM}${toCsv(headers, body)}`);
}

/** "FI-0042" style document numbers, as the screens show them. */
export const docNumber = (prefix: string, number: number | null | undefined) =>
  number === null || number === undefined ? null : `${prefix}-${String(number).padStart(4, "0")}`;

/**
 * YYYY-MM-DD for a date or timestamp: a timestamp's day at the factory (an entry made at 00:30 in
 * Kathmandu is that day, not the UTC day before). A date column read as UTC midnight keeps its day.
 */
export const day = (value: Date | string | null | undefined) =>
  value === null || value === undefined ? null : value instanceof Date ? factoryToday(value) : value.slice(0, 10);
