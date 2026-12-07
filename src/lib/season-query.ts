import { Prisma } from "../db/prisma";

/** Whether a document had not yet been reversed at the selected season's close. */
export function activeAtSeason(reversedColumn: string, seasonId?: string): Prisma.Sql {
  const reversed = Prisma.raw(reversedColumn);
  if (!seasonId) return Prisma.sql`${reversed} IS NULL`;
  return Prisma.sql`(${reversed} IS NULL OR COALESCE(${reversed} > (SELECT closed_at FROM seasons WHERE id = ${seasonId}::uuid), false))`;
}

/** A bill entered later must not retroactively price a closed season's purchase. */
export function billedAtSeason(alias: string, seasonId?: string): Prisma.Sql {
  const status = Prisma.raw(`${alias}.bill_status`);
  const billed = Prisma.raw(`${alias}.billed_at`);
  return seasonId
    ? Prisma.sql`(${status} = 'BILLED' AND (${billed} IS NULL OR ${billed} <= COALESCE((SELECT closed_at FROM seasons WHERE id = ${seasonId}::uuid), 'infinity'::timestamptz)))`
    : Prisma.sql`${status} = 'BILLED'`;
}

/** The first later rate change records the rate in force at the season's close. */
export function rateAtSeason(alias: string, sourceType: "PACKING_ENTRY" | "STITCHING_ISSUE", seasonId?: string): Prisma.Sql {
  const rate = Prisma.raw(`${alias}.rate`);
  if (!seasonId) return Prisma.sql`${rate}`;
  const id = Prisma.raw(`${alias}.id`);
  const later = Prisma.sql`rc.source_type = ${sourceType} AND rc.source_id = ${id}
    AND rc.created_at > (SELECT closed_at FROM seasons WHERE id = ${seasonId}::uuid)`;
  return Prisma.sql`CASE WHEN EXISTS (SELECT 1 FROM rate_changes rc WHERE ${later})
    THEN (SELECT rc.old_rate FROM rate_changes rc WHERE ${later} ORDER BY rc.created_at, rc.number LIMIT 1)
    ELSE ${rate} END`;
}

/** Include postings through a selected season, plus legacy postings before any season. */
export function throughSeason(column: string, seasonId?: string): Prisma.Sql {
  if (!seasonId) return Prisma.sql`TRUE`;
  const season = Prisma.raw(column);
  return Prisma.sql`(${season} IS NULL OR ${season} IN (
    SELECT id FROM seasons WHERE number <= (SELECT number FROM seasons WHERE id = ${seasonId}::uuid)
  ))`;
}
