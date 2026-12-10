import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";

import { prisma, Prisma, transaction } from "../../db/prisma";
import { factoryToday } from "../../lib/business-date";
import { formatDay } from "../../lib/calendar";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { actorOf, can, clientMeta } from "../../lib/request";
import { activeAtSeason } from "../../lib/season-query";
import { recordAudit } from "../audit/audit.service";
import { requireAuth } from "../auth/auth.middleware";
import { dashboardService } from "../dashboard/dashboard";
import { requirePermission } from "../permissions/permission.middleware";
import type { Permission } from "../permissions/permission.types";
import type { AuthContext, ClientMeta } from "../sessions/session.types";
import { payCheck, settleSeason, unsettleSeason } from "./season-pay";
import { seasonSections } from "./season-summary";

// Seasons: date ranges the admin starts and ends by hand (ending one never starts the next). Once
// any season exists, the database refuses anything dated outside the open season (migration
// 20261126000000_seasons); this module only starts, edits and ends them. Nothing is copied between
// seasons: stock, unfinished work and balances continue on their own.

type Tx = Prisma.TransactionClient;

function fieldError(path: string, message: string): AppError {
  return new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });
}

function audit(actor: AuthContext, meta: ClientMeta) {
  return { actorUserId: actor.user.id, sessionId: actor.sessionId, meta };
}

const day = (value: Date | null) => (value ? value.toISOString().slice(0, 10) : null);

/** Whole days from a to b (both YYYY-MM-DD). */
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

const name = z.string().trim().min(1, "Enter the season's name.").max(60, "Keep the name under 60 characters.");

const notes = z
  .string()
  .trim()
  .max(500, "Keep notes under 500 characters.")
  .nullish()
  .transform((value) => value || null);

/**
 * When a season starts: any real date, past or future. Only the last season's end limits it (see
 * start); work dated before a future start is refused until that day comes.
 */
const seasonStart = z.iso.date("Enter a valid date.");

export const startSchema = z.strictObject({ name, startDate: seasonStart, notes });

export const updateSchema = z.strictObject({
  name: name.optional(),
  notes: notes.optional(),
  /** Corrects when the open season started (see update for the limits). */
  startDate: seasonStart.optional(),
});

export const endSchema = z.strictObject({
  /** Any day on or after the start, past or future. Left out: today, or the start day if that is later. */
  endDate: z.iso.date("Enter a valid date.").optional(),
  /** Pay cutting masters for pieces not yet stitched at the cut count. */
  payAtCut: z.boolean().optional(),
});

const reopenSchema = z.strictObject({
  reason: z.string().trim().min(3, "Give a reason (at least 3 characters).").max(500),
});

const idSchema = z.object({ id: z.uuid() });

// ── Reads ──────────────────────────────────────────────────────────────────

interface SeasonRow {
  id: string;
  number: number;
  name: string;
  start_date: Date;
  end_date: Date | null;
  status: string;
  notes: string | null;
  started_by: string;
  started_at: Date;
  closed_by: string | null;
  closed_at: Date | null;
  closing: Figures | null;
}

const SEASON_SELECT = Prisma.sql`
  SELECT s.id, s.number, s.name, s.start_date, s.end_date, s.status, s.notes,
         su.name AS started_by, s.started_at, cu.name AS closed_by, s.closed_at,
         s.closing
  FROM seasons s
  JOIN users su ON su.id = s.started_by
  LEFT JOIN users cu ON cu.id = s.closed_by`;

function dto(row: SeasonRow) {
  const today = factoryToday();
  const start = day(row.start_date)!;
  const end = day(row.end_date);

  return {
    id: row.id,
    number: row.number,
    name: row.name,
    status: row.status as "OPEN" | "CLOSED",
    startDate: start,
    endDate: end,
    /** Days the season ran (to today while open), counting both ends; 0 before a future start. */
    days: Math.max(0, daysBetween(start, end ?? today) + 1),
    notes: row.notes,
    startedBy: row.started_by,
    startedAt: row.started_at,
    closedBy: row.closed_by,
    closedAt: row.closed_at,
    /** What it closed with (saved when it ended); null while open. */
    figures: row.closing,
  };
}

/** The last day of a season: its end date, or while open, today (its start day if that is later). */
const lastDayOf = (season: { startDate: string; endDate: string | null }) => {
  const today = factoryToday();

  return season.endDate ?? (season.startDate > today ? season.startDate : today);
};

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
    prisma.$queryRaw<SeasonRow[]>`${SEASON_SELECT} ORDER BY s.number DESC`,
    activity(prisma),
  ]);
  const seasons = (await Promise.all(rows.map(withFabricUnits))).map(dto);
  const last = seasons.find((season) => season.status === "CLOSED");
  // Adjacent seasons can share a date; postings retain the season that accepted them.
  const suggested = last ? last.endDate! : (posted.first ?? today);

  return {
    seasons,
    current: seasons.find((season) => season.status === "OPEN") ?? null,
    /** For the Start season form. */
    next: {
      /** The last season's end date; null before the first season (any date). */
      earliestStart: last ? last.endDate! : null,
      suggestedStart: suggested < today ? suggested : today,
      /** The first date anything was posted on: the first season should start on or before it. */
      firstPosting: posted.first,
      /** The last season's name, to suggest the next one from. */
      lastName: last?.name ?? null,
    },
  };
}

async function get(id: string) {
  const [row] = await prisma.$queryRaw<SeasonRow[]>`${SEASON_SELECT} WHERE s.id = ${id}::uuid`;

  if (!row) throw errors.notFound("Season");

  return dto(await withFabricUnits(row));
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

    const last = await lastClosed(tx);

    if (last && input.startDate < day(last.endDate)!) {
      throw fieldError(
        "startDate",
        `${last.name} ran until ${formatDay(day(last.endDate)!, "AD")}. Start the next season on or after that date.`,
      );
    }

    const created = await tx.season.create({
      data: {
        name: input.name,
        startDate: new Date(input.startDate),
        notes: input.notes,
        startedById: actor.user.id,
      },
      select: { id: true },
    });

    if (!last) await tx.$executeRaw`SELECT assign_first_season_postings(${created.id}::uuid)`;

    await recordAudit(tx, {
      type: "SEASON_STARTED",
      ...audit(actor, meta),
      metadata: { seasonId: created.id, name: input.name, startDate: input.startDate },
    });

    return created.id;
  });

  return get(id);
}

/** The season that ended last: the next one cannot start before its end. */
const lastClosed = (tx: Tx) =>
  tx.season.findFirst({
    where: { status: "CLOSED" },
    orderBy: [{ endDate: "desc" }, { number: "desc" }],
    select: { name: true, endDate: true },
  });

/**
 * Renames the open season, changes its notes, or corrects when it started. A new start may not
 * come before the last season's end, nor after work already posted in this season (that work
 * would fall outside it). Moving the first season earlier claims the records it now covers.
 */
async function update(actor: AuthContext, id: string, input: z.infer<typeof updateSchema>, meta: ClientMeta) {
  await transaction(async (tx) => {
    await lockSeasons(tx);

    const season = await tx.season.findUnique({ where: { id } });

    if (!season) throw errors.notFound("Season");

    if (season.status !== "OPEN") throw errors.conflict(`${season.name} has ended and cannot be changed.`);

    if (input.name !== undefined) await assertNameFree(tx, input.name, id);

    const oldStart = day(season.startDate)!;
    const newStart = input.startDate !== undefined && input.startDate !== oldStart ? input.startDate : null;
    const last = newStart ? await lastClosed(tx) : null;

    if (newStart && last && newStart < day(last.endDate)!) {
      throw fieldError(
        "startDate",
        `${last.name} ran until ${formatDay(day(last.endDate)!, "AD")}. Start this season on or after that date.`,
      );
    }

    if (newStart && newStart > oldStart) {
      const [posted] = await tx.$queryRaw<{ first: Date | null }[]>`
        SELECT min(day) AS first FROM season_activity_dates WHERE season_id = ${id}::uuid AND day < ${newStart}::date`;

      if (posted?.first) {
        throw fieldError(
          "startDate",
          `Work in ${season.name} is dated ${formatDay(day(posted.first)!, "AD")}. Start the season on or before that date.`,
        );
      }
    }

    await tx.season.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(newStart ? { startDate: new Date(newStart) } : {}),
      },
    });

    // The first season, moved earlier, takes in the earlier records it now covers.
    if (newStart && newStart < oldStart && !last && (await tx.season.count()) === 1) {
      await tx.$executeRaw`SELECT assign_first_season_postings(${id}::uuid)`;
    }
    await recordAudit(tx, {
      type: "SEASON_UPDATED",
      ...audit(actor, meta),
      metadata: {
        seasonId: id,
        fields: Object.keys(input),
        ...(newStart ? { startDateFrom: oldStart, startDateTo: newStart } : {}),
      },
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
    const endDate = input.endDate ?? lastDayOf({ startDate, endDate: null });

    // Past or future is fine; a season's days only run forwards from its start.
    if (endDate < startDate) {
      throw fieldError(
        "endDate",
        `${season.name} starts on ${formatDay(startDate, "AD")}. Choose that day or a later one to end it on, or change its start first.`,
      );
    }

    // Everything posted in the season must stay inside it.
    const { last } = await activity(tx, startDate);

    if (last && last > endDate) {
      throw fieldError(
        "endDate",
        `Work in ${season.name} is dated up to ${formatDay(last, "AD")}. End the season on or after that date.`,
      );
    }

    const blockers = await closeBlockers(tx, id, startDate, endDate);

    if (blockers.length > 0)
      throw errors.conflict(blockers.map((blocker) => `${blocker.title} ${blocker.detail}`).join(" "));

    // Cutting masters' season pay, settled into their ledgers on the last day.
    await settleSeason(tx, actor, id, endDate, input.payAtCut ?? false);

    const closing = await figures(tx, id, startDate, endDate);
    const [clock] = await tx.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
    await tx.season.update({
      where: { id },
      data: {
        status: "CLOSED",
        endDate: new Date(endDate),
        closedById: actor.user.id,
        closedAt: clock!.at,
        closing,
      },
    });
    // Prisma's JavaScript Date has millisecond precision; keep the database's full
    // timestamp precision for comparisons with reversals serialized by the same lock.
    await tx.$executeRaw`UPDATE seasons SET closed_at = clock_timestamp() WHERE id = ${id}::uuid`;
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

/** Open work that stops the season ending: what it is, how to clear it, and the page to do it on. */
export interface Blocker {
  title: string;
  detail: string;
  href: string;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Work still open that would leave the season's books wrong if it ended now. */
async function closeBlockers(db: Tx | typeof prisma, seasonId: string, from: string, to: string): Promise<Blocker[]> {
  const [row] = await db.$queryRaw<{ drafts: number; stitching: number; packing: number }[]>`
    SELECT
      (SELECT count(*) FROM cutting_batches WHERE status = 'ISSUED')::int AS drafts,
      (SELECT count(*) FROM stitching_issues WHERE status = 'POSTED' AND rate IS NULL
          AND season_id = ${seasonId}::uuid AND issue_date BETWEEN ${from}::date AND ${to}::date)::int AS stitching,
      (SELECT count(*) FROM packing_entries WHERE status = 'POSTED' AND rate IS NULL
          AND season_id = ${seasonId}::uuid AND pack_date BETWEEN ${from}::date AND ${to}::date)::int AS packing`;
  const blockers: Blocker[] = [];

  if (row!.drafts > 0) {
    blockers.push({
      title: `${plural(row!.drafts, "cutting has", "cuttings have")} fabric issued but not finalized.`,
      detail: `Finalize or reverse ${row!.drafts === 1 ? "it" : "them"}.`,
      href: "/cutting?status=ISSUED",
    });
  }

  if (row!.stitching > 0) {
    blockers.push({
      title: `${plural(row!.stitching, "stitching issue has", "stitching issues have")} no rate yet.`,
      detail: "Set the rate so the season's pay is complete.",
      href: "/stitching?ratePending=1",
    });
  }

  if (row!.packing > 0) {
    blockers.push({
      title: `${plural(row!.packing, "packing entry has", "packing entries have")} no rate yet.`,
      detail: "Set the rate so the season's pay is complete.",
      href: "/packing?tab=entries&ratePending=1",
    });
  }

  return blockers;
}

/**
 * What a season did and what it hands on: work done in it, and stock, work in hand and balances as
 * they stood on its last day. Saved when it ends; worked out live for the open season.
 */
/** Fabric by unit (KG, METER): bought and used in the season, and in store at its end. Never added across units. */
async function fabricByUnit(db: Tx | typeof prisma, seasonId: string, from: string, to: string) {
  // numeric sums come back as Decimal, hence Number() below
  const rows = await db.$queryRaw<
    { unit: string; bought: Prisma.Decimal; used: Prisma.Decimal; left: Prisma.Decimal }[]
  >`
    SELECT f.unit,
           COALESCE(sum(m.qty_in) FILTER (WHERE m.type = 'PURCHASE_IN' AND m.season_id = ${seasonId}::uuid
                    AND m.movement_date BETWEEN ${from}::date AND ${to}::date), 0)
             - COALESCE(sum(m.qty_out) FILTER (WHERE m.type = 'PURCHASE_REVERSAL' AND m.season_id = ${seasonId}::uuid
                    AND m.movement_date BETWEEN ${from}::date AND ${to}::date), 0) AS bought,
           -COALESCE(sum(m.qty_in - m.qty_out) FILTER (WHERE m.type LIKE 'CUTTING%' AND m.season_id = ${seasonId}::uuid
                    AND m.movement_date BETWEEN ${from}::date AND ${to}::date), 0) AS used,
           COALESCE(sum(m.qty_in - m.qty_out) FILTER (WHERE (m.season_id IN (SELECT id FROM seasons WHERE number <= (SELECT number FROM seasons WHERE id = ${seasonId}::uuid)) OR m.season_id IS NULL) AND m.movement_date <= ${to}::date), 0) AS left
      FROM fabric_movements m JOIN fabrics f ON f.id = m.fabric_id
     GROUP BY f.unit
     ORDER BY f.unit`;

  return rows
    .map((line) => ({ unit: line.unit, bought: Number(line.bought), used: Number(line.used), left: Number(line.left) }))
    .filter((line) => line.bought !== 0 || line.used !== 0 || line.left !== 0);
}

/**
 * Seasons closed before fabric was saved per unit: work it out from their dates (locked, so it
 * matches what was there when they ended).
 */
// ponytail: computed on each read, not saved back (a closed season's row is locked); a few seasons a year.
async function withFabricUnits(row: SeasonRow): Promise<SeasonRow> {
  // Partial: old saved JSON lacks `fabric` even though Figures says it is always there.
  if (!row.closing || (row.closing as Partial<Figures>).fabric || !row.end_date) return row;

  const fabric = await fabricByUnit(prisma, row.id, day(row.start_date)!, day(row.end_date)!);

  return { ...row, closing: { ...row.closing, fabric } };
}

async function figures(db: Tx | typeof prisma, seasonId: string, from: string, to: string) {
  const throughSeason = Prisma.sql`(season_id IN (SELECT id FROM seasons WHERE number <= (SELECT number FROM seasons WHERE id = ${seasonId}::uuid)) OR season_id IS NULL)`;
  const [row] = await db.$queryRaw<Record<string, string>[]>`
    SELECT
      (SELECT COALESCE(sum(qty_in) FILTER (WHERE type = 'PURCHASE_IN'), 0)
              - COALESCE(sum(qty_out) FILTER (WHERE type = 'PURCHASE_REVERSAL'), 0)
         FROM fabric_movements WHERE season_id = ${seasonId}::uuid AND movement_date BETWEEN ${from}::date AND ${to}::date)::text AS fabric_bought,
      (SELECT COALESCE(sum(total_consumed_kg + total_wastage_kg), 0) FROM cutting_batches
         WHERE status = 'FINALIZED' AND season_id = ${seasonId}::uuid AND cutting_date BETWEEN ${from}::date AND ${to}::date)::text AS fabric_used,
      (SELECT COALESCE(sum(qty_in - qty_out), 0) FROM fabric_movements WHERE ${throughSeason} AND movement_date <= ${to}::date)::text AS fabric_left,
      (SELECT COALESCE(sum(total_accepted_pieces), 0) FROM cutting_batches
         WHERE status = 'FINALIZED' AND season_id = ${seasonId}::uuid AND cutting_date BETWEEN ${from}::date AND ${to}::date)::text AS cut,
      -- Good pieces: Good from stitching plus pieces put right in rework (as the dashboard counts them).
      ((SELECT COALESCE(sum(good), 0) FROM stitching_receipts
         WHERE status = 'POSTED' AND season_id = ${seasonId}::uuid AND receipt_date BETWEEN ${from}::date AND ${to}::date)
       + (SELECT COALESCE(sum(recovered), 0) FROM rework_resolutions
         WHERE season_id = ${seasonId}::uuid AND resolved_on BETWEEN ${from}::date AND ${to}::date))::text AS stitched,
      (SELECT COALESCE(sum(pieces), 0) FROM packing_entries
         WHERE status = 'POSTED' AND season_id = ${seasonId}::uuid AND pack_date BETWEEN ${from}::date AND ${to}::date)::text AS packed,
      (SELECT COALESCE(sum(qty_out) FILTER (WHERE type = 'DISPATCH'), 0)
              - COALESCE(sum(qty_in) FILTER (WHERE type = 'DISPATCH_REVERSAL'), 0)
         FROM godown_movements WHERE season_id = ${seasonId}::uuid AND movement_date BETWEEN ${from}::date AND ${to}::date)::text AS dispatched,
      (SELECT COALESCE(sum(qty_in - qty_out), 0) FROM godown_movements WHERE ${throughSeason} AND movement_date <= ${to}::date)::text AS godown_left,
      (SELECT count(*) FROM production_lots WHERE status = 'ACTIVE' AND ${throughSeason} AND production_date <= ${to}::date)::text AS open_lots,
      (SELECT COALESCE(sum(amount), 0) FROM lot_costs WHERE season_id = ${seasonId}::uuid AND entry_date BETWEEN ${from}::date AND ${to}::date)::text AS cost,
      (SELECT COALESCE(sum(amount), 0) FROM karigar_ledger WHERE source_type = 'SEASON'
         AND season_id = ${seasonId}::uuid AND entry_date BETWEEN ${from}::date AND ${to}::date)::text AS cutting_pay,
      (SELECT COALESCE(sum(b) FILTER (WHERE b > 0), 0) FROM (SELECT sum(amount) AS b FROM karigar_ledger
         WHERE ${throughSeason} AND entry_date <= ${to}::date GROUP BY karigar_id) x)::text AS payable`;
  const value = (key: string) => Number(row![key] ?? 0);
  const fabric = await fabricByUnit(db, seasonId, from, to);

  return {
    /** Fabric by unit (KG, METER): bought and used in the season, and in store at its end. */
    fabric,
    fabricBought: value("fabric_bought"),
    fabricUsed: value("fabric_used"),
    fabricLeft: value("fabric_left"),
    cut: value("cut"),
    stitched: value("stitched"),
    packed: value("packed"),
    dispatched: value("dispatched"),
    godownLeft: value("godown_left"),
    openLots: value("open_lots"),
    cost: value("cost"),
    cuttingPay: value("cutting_pay"),
    payable: value("payable"),
  };
}

type Figures = Awaited<ReturnType<typeof figures>>;

/** Which money a user may see: costs (costing.view) and what people are paid or owed (payments.view). */
interface MoneyShown {
  cost: boolean;
  pay: boolean;
}

const moneyShown = (req: Request): MoneyShown => ({ cost: can(req, "costing.view"), pay: can(req, "payments.view") });

/** Figures with the money the user may not see left out (null). */
function masked(values: Figures | null, shown: MoneyShown) {
  if (!values) return null;

  return {
    ...values,
    cost: shown.cost ? values.cost : null,
    cuttingPay: shown.pay ? values.cuttingPay : null,
    payable: shown.pay ? values.payable : null,
  };
}

const maskedSeason = (season: ReturnType<typeof dto>, shown: MoneyShown) => ({
  ...season,
  figures: masked(season.figures, shown),
});

/** A season's figures: as saved when it ended, or worked out live while it is open. */
async function figuresOf(season: ReturnType<typeof dto>): Promise<Figures> {
  return season.figures ?? (await figures(prisma, season.id, season.startDate, lastDayOf(season)));
}

/** What ending the season today would meet, its cutting pay, and its figures (saved ones once ended). */
async function closeCheck(id: string, shown: MoneyShown) {
  const season = await get(id);
  const to = lastDayOf(season);
  const open = season.status === "OPEN";
  const [pay, pipeline, waiting] = await Promise.all([
    payCheck(prisma, id),
    open ? dashboardService.pipeline() : null,
    open ? dashboardService.waiting({ stitching: false, packing: false, fabric: true }) : null,
  ]);

  return {
    blockers: open ? await closeBlockers(prisma, season.id, season.startDate, to) : [],
    /** For the end date: it defaults to this, and cannot be before the last day work is posted on. */
    end: { suggested: to, lastPosting: open ? (await activity(prisma, season.startDate)).last : null },
    /** Work in hand right now (open season only): it carries on into the next season, nothing blocks. */
    inHand:
      pipeline && waiting
        ? {
            toIssue: pipeline.toIssue,
            withTeams: pipeline.withTeams,
            inRework: pipeline.inRework,
            toPack: pipeline.toPack,
            inGodown: pipeline.inGodown,
            pendingBills: waiting.fabricBills?.purchases ?? 0,
          }
        : null,
    cuttingPay: pay.map((person) => ({ ...person, earned: shown.pay ? person.earned : null })),
    figures: masked(await figuresOf(season), shown),
  };
}

/**
 * A season at a glance: its figures and every lot worked in it, with what was done to each in the
 * season. A lot started before it is "carried in"; one still open after it ended "carries on".
 */
async function summary(id: string, shown: MoneyShown, allowed: (permission: Permission) => boolean) {
  const season = await get(id);
  const from = season.startDate;
  const to = lastDayOf(season);
  const lots = await prisma.$queryRaw<
    {
      id: string;
      lot_number: string;
      item: string;
      status: string;
      production_date: Date;
      season_id: string | null;
      cut: number;
      stitched: number;
      packed: number;
    }[]
  >`
    SELECT * FROM (
      SELECT l.id, l.lot_number, l.article_name AS item, l.status, l.production_date, l.season_id,
             (SELECT COALESCE(sum(total_accepted_pieces), 0) FROM cutting_batches WHERE lot_id = l.id
                AND status IN ('FINALIZED', 'REVERSED') AND ${activeAtSeason("reversed_at", id)} AND season_id = ${id}::uuid AND cutting_date BETWEEN ${from}::date AND ${to}::date)::int AS cut,
             (SELECT COALESCE(sum(good), 0) FROM stitching_receipts WHERE lot_id = l.id
                AND ${activeAtSeason("reversed_at", id)} AND season_id = ${id}::uuid AND receipt_date BETWEEN ${from}::date AND ${to}::date)::int AS stitched,
             (SELECT COALESCE(sum(pieces), 0) FROM packing_entries WHERE lot_id = l.id
                AND ${activeAtSeason("reversed_at", id)} AND season_id = ${id}::uuid AND pack_date BETWEEN ${from}::date AND ${to}::date)::int AS packed
      FROM production_lots l
      WHERE l.production_date <= ${to}::date
    ) x
    WHERE cut + stitched + packed > 0
    ORDER BY production_date DESC, lot_number
    LIMIT 1000`;

  return {
    season: maskedSeason(season, shown),
    figures: masked(await figuresOf(season), shown),
    sections: await seasonSections(season.id, from, to, allowed),
    /** The season before this one, whose stock and unfinished work this one carried in. */
    previous: await prisma.season.findFirst({
      where: { status: "CLOSED", number: { lt: season.number } },
      orderBy: { number: "desc" },
      select: { id: true, name: true },
    }),
    lots: lots.map((lot) => ({
      lotId: lot.id,
      lotNumber: lot.lot_number,
      item: lot.item,
      status: lot.status,
      productionDate: day(lot.production_date)!,
      cut: lot.cut,
      stitched: lot.stitched,
      packed: lot.packed,
      carriedIn: lot.season_id !== id,
      carriesOn: season.status === "CLOSED" && lot.status === "ACTIVE",
    })),
  };
}

/** Reopens the season that ended last, before another starts: its cutting pay is taken back. */
async function reopen(actor: AuthContext, id: string, reason: string, meta: ClientMeta) {
  await transaction(async (tx) => {
    await lockSeasons(tx);

    const season = await tx.season.findUnique({ where: { id } });

    if (!season) throw errors.notFound("Season");

    if (season.status !== "CLOSED") throw errors.conflict(`${season.name} has not ended.`);

    if (await tx.season.findFirst({ where: { status: "OPEN" }, select: { id: true } })) {
      throw errors.conflict(
        "Another season is open. Only the last season can be reopened, before the next one starts.",
      );
    }

    const later = await tx.season.findFirst({ where: { number: { gt: season.number } }, select: { name: true } });

    if (later) throw errors.conflict(`${later.name} came after it. Only the last season can be reopened.`);

    await tx.season.update({
      where: { id },
      data: { status: "OPEN", endDate: null, closedById: null, closedAt: null, closing: Prisma.DbNull },
    });
    await unsettleSeason(tx, actor, id, reason);
    await recordAudit(tx, { type: "SEASON_REOPENED", ...audit(actor, meta), metadata: { seasonId: id, reason } });
  });

  return get(id);
}

export const seasonService = { list, get, start, update, end, closeCheck, reopen };

// ── Routes ─────────────────────────────────────────────────────────────────

const idOf = (req: Request) => idSchema.parse(req.params).id;

export function seasonRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  const view = requirePermission("seasons.view");
  const manage = requirePermission("seasons.manage");

  router.get("/", view, (async (req, res) => {
    const data = await list();
    const shown = moneyShown(req);

    res.json({
      success: true,
      data: {
        ...data,
        seasons: data.seasons.map((season) => maskedSeason(season, shown)),
        current: data.current && maskedSeason(data.current, shown),
      },
    });
  }) satisfies RequestHandler);

  router.get("/:id", view, (async (req, res) => {
    res.json({ success: true, data: { season: maskedSeason(await get(idOf(req)), moneyShown(req)) } });
  }) satisfies RequestHandler);

  router.get("/:id/summary", view, (async (req, res) => {
    res.json({ success: true, data: await summary(idOf(req), moneyShown(req), (permission) => can(req, permission)) });
  }) satisfies RequestHandler);

  router.post("/", manage, (async (req, res) => {
    const season = await start(actorOf(req), startSchema.parse(req.body), clientMeta(req));

    res.status(201).json({ success: true, data: { season: maskedSeason(season, moneyShown(req)) } });
  }) satisfies RequestHandler);

  router.patch("/:id", manage, (async (req, res) => {
    const season = await update(actorOf(req), idOf(req), updateSchema.parse(req.body), clientMeta(req));

    res.json({ success: true, data: { season: maskedSeason(season, moneyShown(req)) } });
  }) satisfies RequestHandler);

  router.get("/:id/close-check", view, (async (req, res) => {
    res.json({ success: true, data: await closeCheck(idOf(req), moneyShown(req)) });
  }) satisfies RequestHandler);

  router.post("/:id/reopen", requirePermission("seasons.reopen"), (async (req, res) => {
    const { reason } = reopenSchema.parse(req.body);

    res.json({
      success: true,
      data: { season: maskedSeason(await reopen(actorOf(req), idOf(req), reason, clientMeta(req)), moneyShown(req)) },
    });
  }) satisfies RequestHandler);

  router.post("/:id/end", manage, (async (req, res) => {
    const season = await end(actorOf(req), idOf(req), endSchema.parse(req.body ?? {}), clientMeta(req));

    res.json({ success: true, data: { season: maskedSeason(season, moneyShown(req)) } });
  }) satisfies RequestHandler);

  return router;
}
