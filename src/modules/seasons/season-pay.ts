import { randomUUID } from "node:crypto";

import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";

import { prisma, Prisma, transaction } from "../../db/prisma";
import { factoryToday } from "../../lib/business-date";
import { sendCsv } from "../../lib/csv-export";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { actorOf, clientMeta } from "../../lib/request";
import { recordAudit } from "../audit/audit.service";
import { requireAuth } from "../auth/auth.middleware";
import { ENTRIES } from "../payments/payments.service";
import { requirePermission } from "../permissions/permission.middleware";
import type { AuthContext, ClientMeta } from "../sessions/session.types";

// Season pay for cutting masters, as the factory's own sheet does it: per item, the pieces a master
// cut in the season (C) and how many of them have come back stitched (S); pay = S × the item's
// season rate (the same rate for every master). Against it: the money they took in the season
// (kharcha) and what they were owed before it (opening). Net due = opening + earned + other − kharcha.
// Ending the season settles it into one ledger earning; until then the statement is live.
//
// A lot cut by several masters shares its stitched pieces in proportion to what each cut.

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const money = (value: Prisma.Decimal | string | number) => new Prisma.Decimal(value).toFixed(2);

const day = (value: Date) => value.toISOString().slice(0, 10);

function fieldError(path: string, message: string): AppError {
  return new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });
}

interface SeasonDates {
  id: string;
  name: string;
  status: string;
  from: string;
  to: string;
}

async function seasonDates(db: Db, seasonId: string): Promise<SeasonDates> {
  const season = await db.season.findUnique({ where: { id: seasonId } });

  if (!season) throw errors.notFound("Season");

  return {
    id: season.id,
    name: season.name,
    status: season.status,
    from: day(season.startDate),
    // While open: to today, or to its start day when it starts in the future.
    to: season.endDate ? day(season.endDate) : [day(season.startDate), factoryToday()].sort().at(-1)!,
  };
}

// ── Lot cost: the season rate × pieces cut ─────────────────────────────────

/**
 * Posts (or re-posts at a new rate) the cutting labour of season-paid cuttings on their lots: the
 * season rate of the lot's item × pieces cut. A cutting with no rate yet waits ("rate pending",
 * which keeps its lot from completing). Completed lots are refused: their cost is final.
 */
export async function postSeasonLabour(tx: Tx, actor: AuthContext, batchIds: string[]): Promise<void> {
  if (batchIds.length === 0) return;

  const rows = await tx.$queryRaw<
    {
      id: string;
      lot_id: string;
      lot_number: string;
      lot_status: string;
      cut: number;
      cutting_date: Date;
      rate: string | null;
    }[]
  >`
    SELECT b.id, b.lot_id, l.lot_number, l.status AS lot_status, b.total_accepted_pieces AS cut, b.cutting_date,
           r.rate::text AS rate
    FROM cutting_batches b
    JOIN production_lots l ON l.id = b.lot_id
    LEFT JOIN seasons s ON s.id = b.season_id
    LEFT JOIN season_rates r ON r.season_id = s.id AND r.article_id = l.article_id
    WHERE b.id = ANY(${batchIds}::uuid[]) AND b.status = 'FINALIZED' AND b.season_pay
    ORDER BY l.id, b.id`;

  for (const row of rows) {
    if (row.rate === null) continue;

    const amount = new Prisma.Decimal(row.rate).times(row.cut);
    const live = await tx.lotCost.findMany({
      where: { batchId: row.id, kind: "CUTTING_LABOUR", reversalOfId: null, reversedBy: { is: null } },
    });

    if (live.length === 1 && live[0]!.amount.equals(amount)) continue;

    if (row.lot_status === "COMPLETED") {
      throw errors.conflict(
        `${row.lot_number} is completed, so its cutting cost is final. Reopen it to change the rate.`,
      );
    }

    const today = factoryToday();

    for (const cost of live) {
      await tx.lotCost.create({
        data: {
          lotId: cost.lotId,
          batchId: row.id,
          sourceId: cost.sourceId,
          kind: "CUTTING_LABOUR",
          entryDate: new Date(today),
          quantity: cost.quantity.negated(),
          rate: cost.rate,
          amount: cost.amount.negated(),
          reversalOfId: cost.id,
          note: "Season rate changed",
          createdById: actor.user.id,
        },
      });
    }

    if (row.cut > 0) {
      await tx.lotCost.create({
        data: {
          lotId: row.lot_id,
          batchId: row.id,
          sourceId: randomUUID(),
          kind: "CUTTING_LABOUR",
          // The first posting is dated with the cutting; a later change is dated today.
          entryDate: live.length === 0 ? row.cutting_date : new Date(today),
          quantity: row.cut,
          rate: row.rate,
          amount: money(amount),
          createdById: actor.user.id,
        },
      });
    }
  }
}

// ── Rates ──────────────────────────────────────────────────────────────────

export const rateSchema = z.strictObject({
  articleId: z.uuid("Choose the item."),
  rate: z
    .number({ error: "Enter the rate per piece." })
    .min(0, "Rate cannot be negative.")
    .max(99_999, "Rate is too large.")
    .multipleOf(0.01, "Use at most 2 decimals."),
});

async function setRate(actor: AuthContext, seasonId: string, input: z.infer<typeof rateSchema>, meta: ClientMeta) {
  await transaction(async (tx) => {
    const season = await seasonDates(tx, seasonId);

    if (season.status !== "OPEN") throw errors.conflict(`${season.name} has ended; its rates are final.`);

    const article = await tx.article.findUnique({ where: { id: input.articleId }, select: { name: true } });

    if (!article) throw fieldError("articleId", "Choose the item.");

    await tx.$executeRaw`
      INSERT INTO season_rates (season_id, article_id, rate, updated_by)
      VALUES (${seasonId}::uuid, ${input.articleId}::uuid, ${input.rate}, ${actor.user.id}::uuid)
      ON CONFLICT (season_id, article_id) DO UPDATE SET rate = EXCLUDED.rate, updated_by = EXCLUDED.updated_by,
        updated_at = now()`;

    // The lot cost of every cutting of this item in the season follows the rate.
    const batches = await tx.$queryRaw<{ id: string }[]>`
      SELECT b.id FROM cutting_batches b JOIN production_lots l ON l.id = b.lot_id
      WHERE l.article_id = ${input.articleId}::uuid AND b.status = 'FINALIZED' AND b.season_pay
        AND b.season_id = ${season.id}::uuid`;

    await postSeasonLabour(
      tx,
      actor,
      batches.map((batch) => batch.id),
    );
    await recordAudit(tx, {
      type: "SEASON_RATE_SET",
      actorUserId: actor.user.id,
      sessionId: actor.sessionId,
      meta,
      metadata: { seasonId, articleId: input.articleId, item: article.name, rate: money(input.rate) },
    });
  });
}

// ── Statements ─────────────────────────────────────────────────────────────

export interface StatementLine {
  articleId: string;
  item: string;
  cut: number;
  stitched: number;
  /** Cut but not stitched yet. */
  pending: number;
  /** Pieces paid: stitched (plus pending when paid at the cut count). */
  paid: number;
  rate: string | null;
  amount: string;
  lots: { lotId: string; lotNumber: string; date: string; cut: number; stitched: number }[];
}

/** Per item, what one master cut in the season and how much of it is stitched (live). */
async function liveLines(db: Db, season: SeasonDates, karigarId: string, payAtCut = false): Promise<StatementLine[]> {
  const rows = await db.$queryRaw<
    {
      article_id: string;
      item: string;
      lot_id: string;
      lot_number: string;
      cutting_date: Date;
      cut: number;
      stitched: number;
      rate: string | null;
    }[]
  >`
    WITH lot AS (
      SELECT x.lot_id,
             (SELECT COALESCE(sum(total_accepted_pieces), 0) FROM cutting_batches
              WHERE lot_id = x.lot_id AND status = 'FINALIZED') AS cut,
             (SELECT COALESCE(sum(rl.received), 0) FROM stitching_receipt_lines rl
              JOIN stitching_receipts r ON r.id = rl.receipt_id AND r.status = 'POSTED' WHERE r.lot_id = x.lot_id) AS stitched
      FROM (SELECT DISTINCT lot_id FROM cutting_batches WHERE cutting_master_id = ${karigarId}::uuid) x
    )
    SELECT l.article_id, l.article_name AS item, l.id AS lot_id, l.lot_number, b.cutting_date,
           b.total_accepted_pieces AS cut,
           LEAST(b.total_accepted_pieces,
                 CASE WHEN lot.cut > 0 THEN round(lot.stitched::numeric * b.total_accepted_pieces / lot.cut) ELSE 0 END
           )::int AS stitched,
           r.rate::text AS rate
    FROM cutting_batches b
    JOIN production_lots l ON l.id = b.lot_id
    JOIN lot ON lot.lot_id = b.lot_id
    LEFT JOIN season_rates r ON r.season_id = ${season.id}::uuid AND r.article_id = l.article_id
    WHERE b.cutting_master_id = ${karigarId}::uuid AND b.status = 'FINALIZED' AND b.season_pay
      AND b.season_id = ${season.id}::uuid
    ORDER BY l.article_name, b.cutting_date, l.lot_number`;

  const lines = new Map<string, StatementLine>();

  for (const row of rows) {
    const line = lines.get(row.article_id) ?? {
      articleId: row.article_id,
      item: row.item,
      cut: 0,
      stitched: 0,
      pending: 0,
      paid: 0,
      rate: row.rate === null ? null : money(row.rate),
      amount: "0.00",
      lots: [],
    };

    line.cut += row.cut;
    line.stitched += row.stitched;
    line.lots.push({
      lotId: row.lot_id,
      lotNumber: row.lot_number,
      date: day(row.cutting_date),
      cut: row.cut,
      stitched: row.stitched,
    });
    lines.set(row.article_id, line);
  }

  return [...lines.values()].map((line) => {
    const pending = line.cut - line.stitched;
    const paid = payAtCut ? line.cut : line.stitched;

    return {
      ...line,
      pending,
      paid,
      amount: line.rate === null ? "0.00" : money(new Prisma.Decimal(line.rate).times(paid)),
    };
  });
}

/** Ledger kinds that are money the person took (kharcha): payments, advances, expenses, other minus. */
const TAKEN = Prisma.sql`(e.kind IN ('PAYMENT', 'ADVANCE', 'EXPENSE') OR (e.kind = 'OTHER' AND e.amount < 0))`;

/** Opening balance, and the season's own ledger entries split into money taken and other. */
async function accounts(db: Db, season: SeasonDates, karigarId: string) {
  const inSeason = Prisma.sql`e.season_id = ${season.id}::uuid AND e.entry_date <= ${season.to}::date AND e.source_type <> 'SEASON'`;
  const beforeSeason = Prisma.sql`(e.season_id IN (SELECT id FROM seasons WHERE number < (SELECT number FROM seasons WHERE id = ${season.id}::uuid))
    OR (e.season_id IS NULL AND e.entry_date < ${season.from}::date))`;
  const [totals] = await db.$queryRaw<{ opening: string; kharcha: string; other: string }[]>`
    SELECT COALESCE(sum(e.amount) FILTER (WHERE ${beforeSeason}), 0)::text AS opening,
           COALESCE(-sum(e.amount) FILTER (WHERE ${inSeason} AND ${TAKEN}), 0)::text AS kharcha,
           COALESCE(sum(e.amount) FILTER (WHERE ${inSeason} AND NOT ${TAKEN}), 0)::text AS other
    FROM (${ENTRIES(karigarId)}) e`;
  const entries = await db.$queryRaw<
    {
      id: string;
      date: Date;
      type: string;
      kind: string;
      kind_name: string | null;
      taken: boolean;
      description: string;
      amount: string;
    }[]
  >`
    SELECT e.id, e.entry_date AS date, e.type, e.kind, e.kind_name, ${TAKEN} AS taken, e.description,
           e.amount::text AS amount
    FROM (${ENTRIES(karigarId)}) e WHERE ${inSeason}
    ORDER BY e.entry_date, e.seq`;

  return {
    opening: money(totals!.opening),
    kharcha: money(totals!.kharcha),
    other: money(totals!.other),
    // `taken` = counted in kharcha; the rest is "other". Both add up to the totals above.
    entries: entries.map(({ kind_name, ...entry }) => ({
      ...entry,
      kindName: kind_name,
      date: day(entry.date),
      amount: money(entry.amount),
    })),
  };
}

/** One master's season: live while it is open, as settled once it has ended. */
async function statement(seasonId: string, karigarId: string) {
  const season = await seasonDates(prisma, seasonId);
  const karigar = await prisma.karigar.findUnique({
    where: { id: karigarId },
    select: { id: true, number: true, name: true, category: true },
  });

  if (!karigar) throw errors.notFound("Person");

  const [settlement] = await prisma.$queryRaw<
    { id: string; opening: string; kharcha: string; other: string; net: string; paid_at_cut: number }[]
  >`SELECT id, opening::text, kharcha::text, other::text, net::text, paid_at_cut FROM season_settlements
    WHERE season_id = ${seasonId}::uuid AND karigar_id = ${karigarId}::uuid AND status = 'POSTED'`;
  const live = await liveLines(prisma, season, karigarId);
  const account = await accounts(prisma, season, karigarId);
  const lines: StatementLine[] = settlement
    ? (
        await prisma.$queryRaw<
          {
            article_id: string;
            item: string;
            cut: number;
            stitched: number;
            paid: number;
            rate: string;
            amount: string;
          }[]
        >`SELECT article_id, item, cut, stitched, paid, rate::text, amount::text FROM season_settlement_lines
          WHERE settlement_id = ${settlement.id}::uuid ORDER BY position`
      ).map((line) => ({
        articleId: line.article_id,
        item: line.item,
        cut: line.cut,
        stitched: line.stitched,
        pending: line.cut - line.stitched,
        paid: line.paid,
        rate: money(line.rate),
        amount: money(line.amount),
        lots: live.find((item) => item.articleId === line.article_id)?.lots ?? [],
      }))
    : live;
  const earned = lines.reduce((sum, line) => sum.plus(line.amount), new Prisma.Decimal(0));
  const books = settlement
    ? {
        opening: money(settlement.opening),
        kharcha: money(settlement.kharcha),
        other: money(settlement.other),
        net: money(settlement.net),
      }
    : {
        opening: account.opening,
        kharcha: account.kharcha,
        other: account.other,
        net: money(earned.plus(account.opening).plus(account.other).minus(account.kharcha)),
      };

  return {
    season: { id: season.id, name: season.name, status: season.status, from: season.from, to: season.to },
    karigar,
    settled: Boolean(settlement),
    paidAtCut: settlement?.paid_at_cut ?? 0,
    lines,
    totals: {
      cut: lines.reduce((sum, line) => sum + line.cut, 0),
      stitched: lines.reduce((sum, line) => sum + line.stitched, 0),
      pending: lines.reduce((sum, line) => sum + line.pending, 0),
      earned: money(earned),
      ...books,
    },
    missingRates: lines.filter((line) => line.rate === null).map((line) => line.item),
    entries: account.entries,
  };
}

/** Every cutting master with their season so far (or as settled), for the season's pay list. */
async function masters(seasonId: string) {
  const season = await seasonDates(prisma, seasonId);
  const people = await prisma.$queryRaw<{ id: string }[]>`
    SELECT k.id FROM karigars k
    WHERE k.category = 'CUTTING_MASTER' AND (k.active OR EXISTS (
      SELECT 1 FROM cutting_batches b WHERE b.cutting_master_id = k.id AND b.season_pay
        AND b.season_id = ${season.id}::uuid))
    ORDER BY k.name`;
  const list = await Promise.all(people.map((person) => statement(seasonId, person.id)));

  return list.map((item) => ({
    karigar: item.karigar,
    settled: item.settled,
    totals: item.totals,
    items: item.lines.length,
    missingRates: item.missingRates,
  }));
}

/** Every item cut by a season-paid master in the season, with its rate (null = not set). */
async function rates(seasonId: string) {
  const season = await seasonDates(prisma, seasonId);
  const rows = await prisma.$queryRaw<
    { article_id: string; item: string; code: string; cut: number; rate: string | null }[]
  >`
    SELECT a.id AS article_id, a.name AS item, a.code, COALESCE(sum(b.total_accepted_pieces), 0)::int AS cut,
           r.rate::text AS rate
    FROM articles a
    LEFT JOIN season_rates r ON r.season_id = ${seasonId}::uuid AND r.article_id = a.id
    LEFT JOIN production_lots l ON l.article_id = a.id
    LEFT JOIN cutting_batches b ON b.lot_id = l.id AND b.status = 'FINALIZED' AND b.season_pay
      AND b.season_id = ${season.id}::uuid
    GROUP BY a.id, r.rate
    HAVING r.rate IS NOT NULL OR sum(b.total_accepted_pieces) > 0
    ORDER BY a.name`;

  return rows.map((row) => ({
    articleId: row.article_id,
    item: row.item,
    code: row.code,
    cut: row.cut,
    rate: row.rate === null ? null : money(row.rate),
  }));
}

// ── Settling when the season ends ──────────────────────────────────────────

/** For each master with season cuttings: earned so far, pieces not stitched, items with no rate. */
export async function payCheck(db: Db, seasonId: string) {
  const season = await seasonDates(db, seasonId);
  const people = await db.$queryRaw<{ id: string; name: string }[]>`
    SELECT DISTINCT k.id, k.name FROM karigars k JOIN cutting_batches b ON b.cutting_master_id = k.id
    WHERE b.season_pay AND b.status = 'FINALIZED' AND b.season_id = ${season.id}::uuid
    ORDER BY k.name`;
  const result: { karigarId: string; name: string; earned: string; pending: number; missingRates: string[] }[] = [];

  for (const person of people) {
    const lines = await liveLines(db, season, person.id);

    result.push({
      karigarId: person.id,
      name: person.name,
      earned: money(lines.reduce((sum, line) => sum.plus(line.amount), new Prisma.Decimal(0))),
      pending: lines.reduce((sum, line) => sum + line.pending, 0),
      missingRates: lines.filter((line) => line.rate === null).map((line) => line.item),
    });
  }

  return result;
}

/**
 * Settles every master's season as it ends (inside the end-season transaction): fixed statement
 * lines, and one ledger earning dated the season's last day. Pieces not yet stitched are refused
 * unless the admin chose to pay them at the cut count.
 */
export async function settleSeason(tx: Tx, actor: AuthContext, seasonId: string, endDate: string, payAtCut: boolean) {
  const season = { ...(await seasonDates(tx, seasonId)), to: endDate };
  const check = await payCheck(tx, seasonId);
  const missing = check.flatMap((person) => person.missingRates.map((item) => `${item} (${person.name})`));

  if (missing.length > 0) {
    throw errors.conflict(`Set the cutting rate first for: ${[...new Set(missing)].join(", ")}.`);
  }

  const pending = check.filter((person) => person.pending > 0);

  if (pending.length > 0 && !payAtCut) {
    throw errors.conflict(
      `Pieces cut this season are not stitched yet: ${pending.map((person) => `${person.name} ${person.pending}`).join(", ")}. Receive them first, or choose to pay them at the cut count.`,
    );
  }

  for (const person of check) {
    const lines = await liveLines(tx, season, person.karigarId, payAtCut);
    const account = await accounts(tx, season, person.karigarId);
    const earned = lines.reduce((sum, line) => sum.plus(line.amount), new Prisma.Decimal(0));
    const paidPieces = lines.reduce((sum, line) => sum + line.paid, 0);
    const net = earned.plus(account.opening).plus(account.other).minus(account.kharcha);
    const [created] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO season_settlements (season_id, karigar_id, cut, stitched, paid_at_cut, earned, opening, kharcha, other,
                                      net, created_by)
      VALUES (${seasonId}::uuid, ${person.karigarId}::uuid, ${lines.reduce((sum, line) => sum + line.cut, 0)},
              ${lines.reduce((sum, line) => sum + line.stitched, 0)},
              ${payAtCut ? lines.reduce((sum, line) => sum + line.pending, 0) : 0}, ${money(earned)}::numeric,
              ${account.opening}::numeric, ${account.kharcha}::numeric, ${account.other}::numeric, ${money(net)}::numeric,
              ${actor.user.id}::uuid)
      RETURNING id`;
    const id = created!.id;

    for (const [position, line] of lines.entries()) {
      await tx.$executeRaw`
        INSERT INTO season_settlement_lines (settlement_id, article_id, item, position, cut, stitched, paid, rate, amount)
        VALUES (${id}::uuid, ${line.articleId}::uuid, ${line.item}, ${position}, ${line.cut}, ${line.stitched},
                ${line.paid}, ${line.rate}::numeric, ${line.amount}::numeric)`;
    }

    if (earned.gt(0)) {
      await tx.karigarLedgerEntry.create({
        data: {
          karigarId: person.karigarId,
          entryDate: new Date(endDate),
          type: "EARNING",
          payMode: "SEASONAL",
          quantity: paidPieces,
          rate: earned.dividedBy(Math.max(1, paidPieces)).toDecimalPlaces(2),
          amount: money(earned),
          sourceType: "SEASON",
          sourceId: id,
          description: `Season pay · ${season.name} · ${paidPieces.toLocaleString("en-IN")} pcs`.slice(0, 500),
          createdById: actor.user.id,
        },
      });
    }
  }
}

/** Takes back a season's settled pay (when it is reopened), dated today. */
export async function unsettleSeason(tx: Tx, actor: AuthContext, seasonId: string, reason: string) {
  const settled = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM season_settlements WHERE season_id = ${seasonId}::uuid AND status = 'POSTED'`;

  for (const { id } of settled) {
    const earning = await tx.karigarLedgerEntry.findFirst({
      where: { sourceType: "SEASON", sourceId: id, type: "EARNING" },
    });

    if (earning) {
      await tx.karigarLedgerEntry.create({
        data: {
          karigarId: earning.karigarId,
          // Today, or the settled day if that is later (a season ended ahead of time): inside the reopened season.
          entryDate: earning.entryDate > new Date(factoryToday()) ? earning.entryDate : new Date(factoryToday()),
          type: "EARNING_REVERSAL",
          payMode: "SEASONAL",
          quantity: earning.quantity.negated(),
          rate: earning.rate,
          amount: earning.amount.negated(),
          sourceType: "SEASON",
          sourceId: id,
          description: `Season reopened: ${reason}`.slice(0, 500),
          createdById: actor.user.id,
        },
      });
    }

    await tx.$executeRaw`UPDATE season_settlements SET status = 'REVERSED' WHERE id = ${id}::uuid`;
  }
}

// ── Routes (mounted at /seasons) ───────────────────────────────────────────

const idSchema = z.object({ id: z.uuid() });
const personSchema = z.object({ id: z.uuid(), karigarId: z.uuid() });

export function seasonPayRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  const view = requirePermission("payments.view");

  router.get("/:id/cutting-pay", view, (async (req, res) => {
    res.json({ success: true, data: { masters: await masters(idSchema.parse(req.params).id) } });
  }) satisfies RequestHandler);

  router.get("/:id/cutting-pay/:karigarId", view, (async (req, res) => {
    const { id, karigarId } = personSchema.parse(req.params);

    res.json({ success: true, data: await statement(id, karigarId) });
  }) satisfies RequestHandler);

  router.get("/:id/cutting-pay/:karigarId/export", view, (async (req: Request, res) => {
    const { id, karigarId } = personSchema.parse(req.params);
    const data = await statement(id, karigarId);
    type Line = (typeof data.lines)[number];
    const totals = new Map<string, string>();
    let running = new Prisma.Decimal(0);

    for (const line of data.lines) {
      running = running.plus(line.amount);
      totals.set(line.articleId, money(running));
    }

    sendCsv(
      req,
      res,
      `cutting-pay-${data.karigar.name}-${data.season.name}`.replace(/[^A-Za-z0-9-]+/g, "-"),
      [
        { header: "S.no.", value: (line: Line) => data.lines.indexOf(line) + 1 },
        { header: "Item name", value: (line: Line) => line.item },
        { header: "C Pics", value: (line: Line) => line.cut },
        { header: "S Pics", value: (line: Line) => line.stitched },
        { header: "Difference", value: (line: Line) => line.stitched - line.cut },
        { header: "Rate", value: (line: Line) => line.rate },
        { header: "Amount", value: (line: Line) => line.amount },
        { header: "Total", value: (line: Line) => totals.get(line.articleId) },
      ],
      data.lines,
      (line) => line.articleId,
    );
  }) satisfies RequestHandler);

  router.get("/:id/rates", view, (async (req, res) => {
    res.json({ success: true, data: { rates: await rates(idSchema.parse(req.params).id) } });
  }) satisfies RequestHandler);

  router.put("/:id/rates", requirePermission("seasons.manage"), requirePermission("rates.manage"), (async (
    req,
    res,
  ) => {
    const { id } = idSchema.parse(req.params);

    await setRate(actorOf(req), id, rateSchema.parse(req.body), clientMeta(req));
    res.json({ success: true, data: { rates: await rates(id) } });
  }) satisfies RequestHandler);

  return router;
}
