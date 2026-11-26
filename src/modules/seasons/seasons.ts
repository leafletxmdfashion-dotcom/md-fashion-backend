import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";

import { prisma, Prisma, transaction } from "../../db/prisma";
import { businessDate, factoryToday } from "../../lib/business-date";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { actorOf, clientMeta } from "../../lib/request";
import { recordAudit } from "../audit/audit.service";
import { requireAuth } from "../auth/auth.middleware";
import { requirePermission } from "../permissions/permission.middleware";
import type { AuthContext, ClientMeta } from "../sessions/session.types";

// Seasons: date ranges the admin starts and ends by hand (ending one never starts the next). Once
// any season exists, the database refuses anything dated outside the open season (migration
// 20261126000000_seasons); this module only starts, edits and ends them. Nothing is copied between
// seasons: stock, unfinished work and balances continue on their own.

type Tx = Prisma.TransactionClient;

const KINDS = ["SUMMER", "WINTER", "OTHER"] as const;

function fieldError(path: string, message: string): AppError {
  return new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });
}

function audit(actor: AuthContext, meta: ClientMeta) {
  return { actorUserId: actor.user.id, sessionId: actor.sessionId, meta };
}

const day = (value: Date | null) => (value ? value.toISOString().slice(0, 10) : null);

const nextDay = (date: string) => new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);

/** Whole days from a to b (both YYYY-MM-DD). */
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

const name = z.string().trim().min(1, "Enter the season's name.").max(60, "Keep the name under 60 characters.");

const year = z
  .number({ error: "Enter the year, e.g. 2082." })
  .int("Enter the year, e.g. 2082.")
  .min(2000, "Enter the year in BS, e.g. 2082.")
  .max(2200, "Enter the year in BS, e.g. 2082.");

const notes = z
  .string()
  .trim()
  .max(500, "Keep notes under 500 characters.")
  .nullish()
  .transform((value) => value || null);

const isoDate = z.iso.date("Enter a valid date.");

const kind = z.enum(KINDS, { error: "Choose Summer, Winter or Other." });

export const startSchema = z
  .strictObject({ name, kind, year, startDate: businessDate, plannedEnd: isoDate, notes })
  .refine((input) => input.plannedEnd >= input.startDate, {
    path: ["plannedEnd"],
    message: "The planned end must be on or after the start.",
  });

export const updateSchema = z.strictObject({
  name: name.optional(),
  kind: kind.optional(),
  year: year.optional(),
  plannedEnd: isoDate.optional(),
  notes: notes.optional(),
});

export const endSchema = z.strictObject({ endDate: businessDate.optional() });

const idSchema = z.object({ id: z.uuid() });

// ── Reads ──────────────────────────────────────────────────────────────────

interface SeasonRow {
  id: string;
  number: number;
  name: string;
  kind: string;
  year: number;
  start_date: Date;
  planned_end: Date;
  end_date: Date | null;
  status: string;
  notes: string | null;
  started_by: string;
  started_at: Date;
  closed_by: string | null;
  closed_at: Date | null;
}

const SEASON_SELECT = Prisma.sql`
  SELECT s.id, s.number, s.name, s.kind, s.year, s.start_date, s.planned_end, s.end_date, s.status, s.notes,
         su.name AS started_by, s.started_at, cu.name AS closed_by, s.closed_at
  FROM seasons s
  JOIN users su ON su.id = s.started_by
  LEFT JOIN users cu ON cu.id = s.closed_by`;

function dto(row: SeasonRow) {
  const today = factoryToday();
  const start = day(row.start_date)!;
  const plannedEnd = day(row.planned_end)!;
  const end = day(row.end_date);
  const open = row.status === "OPEN";

  return {
    id: row.id,
    number: row.number,
    name: row.name,
    kind: row.kind as (typeof KINDS)[number],
    year: row.year,
    status: row.status as "OPEN" | "CLOSED",
    startDate: start,
    plannedEnd,
    endDate: end,
    /** Days the season ran (to today while open), counting both ends. */
    days: daysBetween(start, end ?? today) + 1,
    /** Days it was planned to run. */
    plannedDays: daysBetween(start, plannedEnd) + 1,
    /** Open season only: days past the planned end (0 until then). */
    overdueDays: open ? Math.max(0, daysBetween(plannedEnd, today)) : 0,
    notes: row.notes,
    startedBy: row.started_by,
    startedAt: row.started_at,
    closedBy: row.closed_by,
    closedAt: row.closed_at,
  };
}

/** First and last dates anything was posted on (from a date, when given). */
async function activity(db: Tx | typeof prisma, from?: string) {
  const [row] = await db.$queryRaw<{ first: Date | null; last: Date | null }[]>`
    SELECT min(day) AS first, max(day) AS last FROM season_activity_dates
    ${from ? Prisma.sql`WHERE day >= ${from}::date` : Prisma.empty}`;

  return { first: day(row?.first ?? null), last: day(row?.last ?? null) };
}

async function list() {
  const today = factoryToday();
  const [rows, posted] = await Promise.all([
    prisma.$queryRaw<SeasonRow[]>`${SEASON_SELECT} ORDER BY s.start_date DESC`,
    activity(prisma),
  ]);
  const seasons = rows.map(dto);
  const last = seasons.find((season) => season.status === "CLOSED");
  // The first season covers everything already posted; a later one starts the day after the last.
  const suggested = last ? nextDay(last.endDate!) : (posted.first ?? today);

  return {
    seasons,
    current: seasons.find((season) => season.status === "OPEN") ?? null,
    /** For the Start season form. */
    next: {
      /** The day after the last season ended; null before the first season (any date). */
      earliestStart: last ? nextDay(last.endDate!) : null,
      suggestedStart: suggested < today ? suggested : today,
      /** The first date anything was posted on: the first season should start on or before it. */
      firstPosting: posted.first,
      /** Summer after Winter and the other way round. */
      suggestedKind: !last ? null : last.kind === "SUMMER" ? ("WINTER" as const) : ("SUMMER" as const),
      lastYear: last?.year ?? null,
    },
  };
}

async function get(id: string) {
  const [row] = await prisma.$queryRaw<SeasonRow[]>`${SEASON_SELECT} WHERE s.id = ${id}::uuid`;

  if (!row) throw errors.notFound("Season");

  return dto(row);
}

// ── Writes ─────────────────────────────────────────────────────────────────

/** Two admins cannot start, edit or end a season at once. */
const lockSeasons = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('seasons'))`;

async function assertNameFree(tx: Tx, text: string, except?: string) {
  const found = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM seasons WHERE lower(btrim(name)) = lower(btrim(${text}))
    ${except ? Prisma.sql`AND id <> ${except}::uuid` : Prisma.empty}`;

  if (found.length > 0) throw fieldError("name", `There is already a season called ${text}.`);
}

async function start(actor: AuthContext, input: z.infer<typeof startSchema>, meta: ClientMeta) {
  const id = await transaction(async (tx) => {
    await lockSeasons(tx);

    const current = await tx.season.findFirst({ where: { status: "OPEN" }, select: { name: true } });

    if (current) throw errors.conflict(`${current.name} is still open. End it before starting the next season.`);

    await assertNameFree(tx, input.name);

    const last = await tx.season.findFirst({
      where: { status: "CLOSED" },
      orderBy: { endDate: "desc" },
      select: { name: true, endDate: true },
    });

    if (last && input.startDate <= day(last.endDate)!) {
      throw fieldError("startDate", `${last.name} ran until ${day(last.endDate)}. Start the next season after it.`);
    }

    const created = await tx.season.create({
      data: {
        name: input.name,
        kind: input.kind,
        year: input.year,
        startDate: new Date(input.startDate),
        plannedEnd: new Date(input.plannedEnd),
        notes: input.notes,
        startedById: actor.user.id,
      },
      select: { id: true },
    });

    await recordAudit(tx, {
      type: "SEASON_STARTED",
      ...audit(actor, meta),
      metadata: { seasonId: created.id, name: input.name, startDate: input.startDate, plannedEnd: input.plannedEnd },
    });

    return created.id;
  });

  return get(id);
}

/** Renames the open season or moves its planned end; when it started is fixed. */
async function update(actor: AuthContext, id: string, input: z.infer<typeof updateSchema>, meta: ClientMeta) {
  await transaction(async (tx) => {
    await lockSeasons(tx);

    const season = await tx.season.findUnique({ where: { id } });

    if (!season) throw errors.notFound("Season");

    if (season.status !== "OPEN") throw errors.conflict(`${season.name} has ended and cannot be changed.`);

    if (input.name !== undefined) await assertNameFree(tx, input.name, id);

    if (input.plannedEnd !== undefined && input.plannedEnd < day(season.startDate)!) {
      throw fieldError("plannedEnd", "The planned end must be on or after the start.");
    }

    await tx.season.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.year !== undefined ? { year: input.year } : {}),
        ...(input.plannedEnd !== undefined ? { plannedEnd: new Date(input.plannedEnd) } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      },
    });
    await recordAudit(tx, {
      type: "SEASON_UPDATED",
      ...audit(actor, meta),
      metadata: { seasonId: id, fields: Object.keys(input) },
    });
  });

  return get(id);
}

/** Ends the open season: its dates are locked from then on. The next season is not started. */
async function end(actor: AuthContext, id: string, input: z.infer<typeof endSchema>, meta: ClientMeta) {
  await transaction(async (tx) => {
    await lockSeasons(tx);

    const season = await tx.season.findUnique({ where: { id } });

    if (!season) throw errors.notFound("Season");

    if (season.status !== "OPEN") throw errors.conflict(`${season.name} has already ended.`);

    const startDate = day(season.startDate)!;
    const endDate = input.endDate ?? factoryToday();

    if (endDate < startDate) {
      throw fieldError("endDate", `${season.name} started on ${startDate}; it cannot end before that.`);
    }

    // Everything posted in the season must stay inside it.
    const { last } = await activity(tx, startDate);

    if (last && last > endDate) {
      throw fieldError("endDate", `Work is posted up to ${last}. End the season on or after that date.`);
    }

    await tx.season.update({
      where: { id },
      data: { status: "CLOSED", endDate: new Date(endDate), closedById: actor.user.id, closedAt: new Date() },
    });
    await recordAudit(tx, {
      type: "SEASON_ENDED",
      ...audit(actor, meta),
      metadata: { seasonId: id, name: season.name, startDate, endDate },
    });
  });

  return get(id);
}

/**
 * The date to post late work on (pay for a rate set after the work): its own date while that can
 * still be posted, otherwise today, so it lands in the open season instead of a closed one.
 */
export async function postableDate(tx: Tx, date: Date): Promise<Date> {
  const [row] = await tx.$queryRaw<{ message: string | null }[]>`SELECT season_lock_message(${date}::date) AS message`;

  return row?.message ? new Date(factoryToday()) : date;
}

export const seasonService = { list, get, start, update, end };

// ── Routes ─────────────────────────────────────────────────────────────────

const idOf = (req: Request) => idSchema.parse(req.params).id;

export function seasonRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  const view = requirePermission("seasons.view");
  const manage = requirePermission("seasons.manage");

  router.get("/", view, (async (_req, res) => {
    res.json({ success: true, data: await list() });
  }) satisfies RequestHandler);

  router.get("/:id", view, (async (req, res) => {
    res.json({ success: true, data: { season: await get(idOf(req)) } });
  }) satisfies RequestHandler);

  router.post("/", manage, (async (req, res) => {
    const season = await start(actorOf(req), startSchema.parse(req.body), clientMeta(req));

    res.status(201).json({ success: true, data: { season } });
  }) satisfies RequestHandler);

  router.patch("/:id", manage, (async (req, res) => {
    const season = await update(actorOf(req), idOf(req), updateSchema.parse(req.body), clientMeta(req));

    res.json({ success: true, data: { season } });
  }) satisfies RequestHandler);

  router.post("/:id/end", manage, (async (req, res) => {
    const season = await end(actorOf(req), idOf(req), endSchema.parse(req.body ?? {}), clientMeta(req));

    res.json({ success: true, data: { season } });
  }) satisfies RequestHandler);

  return router;
}
