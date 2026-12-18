import { prisma, Prisma, transaction } from "../../db/prisma";
import { factoryToday, monthAt } from "../../lib/business-date";
import type { Calendar } from "../../lib/calendar";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { columnFilters, contains, orderBy, page, where } from "../../lib/list-query";
import { activeAtSeason, rateAtSeason } from "../../lib/season-query";
import { recordAudit } from "../audit/audit.service";
import { assertLotOpenForWork } from "../costing/costing";
import { postableDate } from "../seasons/seasons";
import { seasonEnded, type RemoveContext } from "../corrections/registry";
import type { AuthContext, ClientMeta } from "../sessions/session.types";
import { postRateDifference, rateHistory } from "../stitching/rate-change";
import type { SetRateInput } from "../stitching/stitching.schema";
import { paisaText, splitByWeights, splitEarning, toPaisa, type SplitMember } from "../stitching/stitching.split";
import { lockEligibleWorker } from "../karigars/season-roster";
import { lockActiveTeamRosters } from "../teams/team-roster";
import { ENTRY_COLUMNS, LINE_COLUMNS, type EntryListQuery, type LineListQuery, type PackInput } from "./packing.schema";

// Packing: Good pieces from stitching (receipt Good + recovered rework) wait to be packed
// with no transfer step. A packing team packs them, per size, at a typed rate per piece:
// the earning is split equally into the members' ledgers, packing labour is booked on the
// lot and the pieces go into the godown, all in one transaction. Entries from before teams
// name one packer. Corrections are reversals. Lock order: lot, team, entry, godown stock.

type Tx = Prisma.TransactionClient;

export const packingNumber = (number: number) => `PK-${String(number).padStart(4, "0")}`;

const pcs = (count: number) => `${count.toLocaleString("en-IN")} piece${count === 1 ? "" : "s"}`;

function fieldError(path: string, message: string): AppError {
  return new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });
}

function audit(actor: AuthContext, meta: ClientMeta) {
  return { actorUserId: actor.user.id, sessionId: actor.sessionId, meta };
}

/** "PK-12", "pk12" or "12" → 12, so entry numbers are searchable. */
function numberOf(text: string): number | null {
  const match = /^(?:pk-?)?0*(\d{1,9})$/i.exec(text.trim());

  return match ? Number(match[1]) : null;
}

export interface SizeBalance {
  lot_id: string;
  size: string;
  good: number;
  packed: number;
  position: number;
}

/**
 * Good and packed pieces per lot and size. Good = posted receipt Good + recovered rework;
 * packed = posted packing. One lot when lotId is given.
 */
export function packingBalance(db: Tx | typeof prisma, lotId?: string) {
  const lot = (column: string) => (lotId ? Prisma.sql`AND ${Prisma.raw(column)} = ${lotId}::uuid` : Prisma.empty);

  return db.$queryRaw<SizeBalance[]>`
    WITH moves AS (
      SELECT r.lot_id, rl.size_label AS size, rl.good AS good, 0 AS packed
      FROM stitching_receipt_lines rl JOIN stitching_receipts r ON r.id = rl.receipt_id AND r.status = 'POSTED'
      WHERE rl.good > 0 ${lot("r.lot_id")}
      UNION ALL
      SELECT lot_id, size_label, recovered, 0 FROM rework_items
      WHERE recovered > 0 AND status <> 'CANCELLED' ${lot("lot_id")}
      UNION ALL
      SELECT e.lot_id, pl.size_label, 0, pl.quantity
      FROM packing_lines pl JOIN packing_entries e ON e.id = pl.entry_id AND e.status = 'POSTED'
      WHERE true ${lot("e.lot_id")}
    )
    SELECT m.lot_id, m.size, sum(m.good)::int AS good, sum(m.packed)::int AS packed,
           COALESCE((SELECT min(p.position) FROM lot_made_pieces p WHERE p.lot_id = m.lot_id AND p.size_label = m.size), 999)::int AS position
    FROM moves m GROUP BY m.lot_id, m.size`;
}

const bySizeOrder = (a: SizeBalance, b: SizeBalance) => a.position - b.position || a.size.localeCompare(b.size);

async function lockLot(tx: Tx, lotId: string) {
  const [lot] = await tx.$queryRaw<
    { id: string; lot_number: string; article_id: string; article_name: string; status: string }[]
  >`
    SELECT id, lot_number, article_id, article_name, status FROM production_lots WHERE id = ${lotId}::uuid FOR UPDATE`;

  if (!lot) throw fieldError("lotId", "Choose a lot.");

  assertLotOpenForWork(lot);

  return lot;
}

/** What an entry packed without a paid assignee shows where the packer's name would be. */
export const NO_PACKING_PAY = "No packing pay";

/** Who packed an entry: its packing team, one person, or nobody paid (packed without packing pay). */
function packedBy(row: {
  team_id: string | null;
  team_name: string | null;
  packer_id: string | null;
  packer_name: string | null;
}) {
  return row.team_id
    ? { kind: "TEAM" as const, id: row.team_id, name: row.team_name ?? "" }
    : row.packer_id
      ? { kind: "PERSON" as const, id: row.packer_id, name: row.packer_name ?? "" }
      : { kind: "NONE" as const, id: null, name: NO_PACKING_PAY };
}

/** Waiting for a rate: only an entry somebody is to be paid for. */
const RATE_PENDING = Prisma.sql`rate IS NULL AND pay_mode = 'ASSIGNED' AND status = 'POSTED'`;

/** Entries a person packed alone or as a member of the packing team. */
const byPerson = (id: string) =>
  Prisma.sql`(e.packer_id = ${id}::uuid OR EXISTS (
    SELECT 1 FROM packing_entry_members pm WHERE pm.entry_id = e.id AND pm.karigar_id = ${id}::uuid))`;

const ENTRY_INCLUDE = {
  lot: { select: { id: true, lotNumber: true, articleId: true, articleName: true, articleCode: true } },
  lines: { orderBy: { position: "asc" } },
  members: { orderBy: { karigarName: "asc" } },
  createdBy: { select: { name: true } },
  reversedBy: { select: { name: true } },
} satisfies Prisma.PackingEntryInclude;

export const packingService = {
  /** Lots with Good pieces still to pack, per size. */
  async queue(search: string | undefined) {
    const balances = await packingBalance(prisma);
    const lotIds = [...new Set(balances.map((row) => row.lot_id))];

    const lots = lotIds.length
      ? await prisma.productionLot.findMany({
          where: {
            id: { in: lotIds },
            ...(search ? { searchText: { contains: search.toLowerCase() } } : {}),
          },
          select: { id: true, lotNumber: true, articleName: true, articleCode: true, productionDate: true },
          orderBy: [{ productionDate: "desc" }, { lotNumber: "asc" }],
        })
      : [];

    const rows = lots
      .map((lot) => {
        const sizes = balances
          .filter((row) => row.lot_id === lot.id)
          .sort(bySizeOrder)
          .map((row) => ({ size: row.size, good: row.good, packed: row.packed, waiting: row.good - row.packed }));

        return {
          lot: { id: lot.id, lotNumber: lot.lotNumber, articleName: lot.articleName, articleCode: lot.articleCode },
          sizes,
          good: sizes.reduce((sum, size) => sum + size.good, 0),
          packed: sizes.reduce((sum, size) => sum + size.packed, 0),
          waiting: sizes.reduce((sum, size) => sum + size.waiting, 0),
        };
      })
      .filter((row) => row.waiting > 0);

    return {
      lots: rows,
      totals: {
        good: rows.reduce((sum, row) => sum + row.good, 0),
        packed: rows.reduce((sum, row) => sum + row.packed, 0),
        waiting: rows.reduce((sum, row) => sum + row.waiting, 0),
      },
    };
  },

  /** Today's and this month's packing (the month in the user's calendar). */
  async summary(showMoney: boolean, calendar: Calendar) {
    const today = factoryToday();
    const month = monthAt(calendar, today);

    const [balances, [packed]] = await Promise.all([
      packingBalance(prisma),
      prisma.$queryRaw<
        {
          today: number;
          month: number;
          total: number;
          entries_today: number;
          packers_today: number;
          earning_month: string;
        }[]
      >`
        SELECT COALESCE(sum(pieces) FILTER (WHERE pack_date = ${today}::date), 0)::int AS today,
               COALESCE(sum(pieces) FILTER (WHERE pack_date BETWEEN ${month.from}::date AND ${month.to}::date), 0)::int AS month,
               COALESCE(sum(pieces), 0)::int AS total,
               count(*) FILTER (WHERE pack_date = ${today}::date)::int AS entries_today,
               count(DISTINCT COALESCE(team_id, packer_id)) FILTER (WHERE pack_date = ${today}::date)::int AS packers_today,
               COALESCE(sum(earning) FILTER (WHERE pack_date BETWEEN ${month.from}::date AND ${month.to}::date), 0)::text AS earning_month
        FROM packing_entries WHERE status = 'POSTED'`,
    ]);

    return {
      waiting: balances.reduce((sum, row) => sum + Math.max(0, row.good - row.packed), 0),
      packedToday: packed!.today,
      packedThisMonth: packed!.month,
      packedTotal: packed!.total,
      entriesToday: packed!.entries_today,
      packersToday: packed!.packers_today,
      earningThisMonth: showMoney ? Number(packed!.earning_month).toFixed(2) : null,
    };
  },

  async listEntries(query: EntryListQuery, showMoney: boolean) {
    const clauses = columnFilters(ENTRY_COLUMNS, query);
    const seasonId = typeof query.seasonId === "string" ? query.seasonId : undefined;

    if (query.search) {
      const pattern = contains(query.search);

      clauses.push(Prisma.sql`(l.search_text LIKE ${pattern} OR lower(COALESCE(e.team_name, e.packer_name, 'No packing pay')) LIKE ${pattern}
        OR e.number = ${numberOf(query.search)}::int)`);
    }

    if (query.lotId) clauses.push(Prisma.sql`e.lot_id = ${query.lotId}::uuid`);

    if (query.packerId) clauses.push(byPerson(query.packerId));

    if (query.teamId) clauses.push(Prisma.sql`e.team_id = ${query.teamId}::uuid`);

    if (query.ratePending) {
      clauses.push(Prisma.sql`e.period_rate IS NULL AND e.pay_mode = 'ASSIGNED' AND e.period_status = 'POSTED'`);
    }

    // The list is the live packing; deleted entries show only when the Status filter asks for them.
    if (!query.status) clauses.push(Prisma.sql`e.period_status <> 'REVERSED'`);

    const filter = where(clauses);
    const from = Prisma.sql`FROM (SELECT source.*, ${rateAtSeason("source", "PACKING_ENTRY", seasonId)} AS period_rate,
        CASE WHEN ${activeAtSeason("source.reversed_at", seasonId)} THEN 'POSTED' ELSE 'REVERSED' END AS period_status
        FROM packing_entries source) e JOIN production_lots l ON l.id = e.lot_id`;

    const [rows, [summary], [pending]] = await Promise.all([
      prisma.$queryRaw<
        {
          id: string;
          number: number;
          pack_date: string;
          status: string;
          lot_id: string;
          lot_number: string;
          article_name: string;
          packer_id: string | null;
          packer_name: string | null;
          team_id: string | null;
          team_name: string | null;
          pay_mode: "ASSIGNED" | "UNASSIGNED";
          pieces: number;
          rate: string | null;
          earning: string;
          sizes: string;
        }[]
      >`
        SELECT e.id, e.number, e.pack_date::text AS pack_date,
               CASE WHEN ${activeAtSeason("e.reversed_at", seasonId)} THEN 'POSTED' ELSE 'REVERSED' END AS status,
               l.id AS lot_id, l.lot_number, l.article_name,
               e.packer_id, e.packer_name, e.team_id, e.team_name, e.pay_mode, e.pieces, e.period_rate::text AS rate,
               COALESCE(e.period_rate * e.pieces, 0)::text AS earning,
               (SELECT string_agg(pl.size_label || ' ' || pl.quantity, ' · ' ORDER BY pl.position)
                FROM packing_lines pl WHERE pl.entry_id = e.id) AS sizes
        ${from} ${filter} ${orderBy(ENTRY_COLUMNS, query, "e.pack_date DESC", "e.number DESC")} ${page(query)}`,
      prisma.$queryRaw<{ total: number; posted: number; pieces: number; earning: string }[]>`
        SELECT count(*)::int AS total, count(*) FILTER (WHERE ${activeAtSeason("e.reversed_at", seasonId)})::int AS posted,
               COALESCE(sum(e.pieces) FILTER (WHERE ${activeAtSeason("e.reversed_at", seasonId)}), 0)::int AS pieces,
               COALESCE(sum(e.period_rate * e.pieces) FILTER (WHERE ${activeAtSeason("e.reversed_at", seasonId)}), 0)::text AS earning
        ${from} ${filter}`,
      // Whatever the filters: posted entries whose rate is still to be set.
      prisma.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM packing_entries WHERE ${RATE_PENDING}`,
    ]);

    return {
      entries: rows.map((row) => ({
        id: row.id,
        number: row.number,
        date: row.pack_date,
        status: row.status,
        lot: { id: row.lot_id, lotNumber: row.lot_number, articleName: row.article_name },
        packedBy: packedBy(row),
        payMode: row.pay_mode,
        pieces: row.pieces,
        sizes: row.sizes,
        rate: showMoney && row.rate !== null ? Number(row.rate).toFixed(2) : null,
        ratePending: row.pay_mode === "ASSIGNED" && row.rate === null,
        earning: showMoney ? Number(row.earning).toFixed(2) : null,
      })),
      total: summary!.total,
      summary: {
        entries: summary!.posted,
        pieces: summary!.pieces,
        earning: showMoney ? Number(summary!.earning).toFixed(2) : null,
        ratePending: pending!.count,
      },
    };
  },

  /** Every packed size line: who packed which item, how many of which size, when. */
  async listLines(query: LineListQuery) {
    const seasonId = typeof query.seasonId === "string" ? query.seasonId : undefined;
    const clauses = [activeAtSeason("e.reversed_at", seasonId), ...columnFilters(LINE_COLUMNS, query)];

    if (query.search) {
      const pattern = contains(query.search);

      clauses.push(Prisma.sql`(l.search_text LIKE ${pattern} OR lower(COALESCE(e.team_name, e.packer_name, 'No packing pay')) LIKE ${pattern}
        OR lower(pl.size_label) = ${query.search.toLowerCase()})`);
    }

    if (query.lotId) clauses.push(Prisma.sql`e.lot_id = ${query.lotId}::uuid`);

    if (query.packerId) clauses.push(byPerson(query.packerId));

    if (query.teamId) clauses.push(Prisma.sql`e.team_id = ${query.teamId}::uuid`);

    const filter = where(clauses);
    const from = Prisma.sql`
      FROM packing_lines pl JOIN packing_entries e ON e.id = pl.entry_id JOIN production_lots l ON l.id = e.lot_id`;

    const [rows, [summary]] = await Promise.all([
      prisma.$queryRaw<
        {
          id: string;
          pack_date: string;
          number: number;
          entry_id: string;
          packer_id: string | null;
          packer_name: string | null;
          team_id: string | null;
          team_name: string | null;
          lot_id: string;
          lot_number: string;
          article_name: string;
          size_label: string;
          quantity: number;
        }[]
      >`
        SELECT pl.id, e.pack_date::text AS pack_date, e.number, e.id AS entry_id, e.packer_id, e.packer_name,
               e.team_id, e.team_name,
               l.id AS lot_id, l.lot_number, l.article_name, pl.size_label, pl.quantity
        ${from} ${filter} ${orderBy(LINE_COLUMNS, query, "e.pack_date DESC, e.number DESC", "pl.position")} ${page(query)}`,
      prisma.$queryRaw<{ total: number; pieces: number }[]>`
        SELECT count(*)::int AS total, COALESCE(sum(pl.quantity), 0)::int AS pieces ${from} ${filter}`,
    ]);

    return {
      lines: rows.map((row) => ({
        id: row.id,
        date: row.pack_date,
        entry: { id: row.entry_id, number: row.number },
        packedBy: packedBy(row),
        lot: { id: row.lot_id, lotNumber: row.lot_number },
        articleName: row.article_name,
        sizeLabel: row.size_label,
        quantity: row.quantity,
      })),
      total: summary!.total,
      pieces: summary!.pieces,
    };
  },

  /**
   * Per packing team (and, for entries from before teams, per person): entries, pieces,
   * items and pay in a date range (all time by default).
   */
  async staff(range: { dateFrom?: string | undefined; dateTo?: string | undefined; seasonId?: string | undefined }, showMoney: boolean) {
    // Productivity is about people: pieces packed without a paid assignee belong to nobody.
    const clauses = [activeAtSeason("e.reversed_at", range.seasonId), Prisma.sql`e.pay_mode = 'ASSIGNED'`];

    if (range.seasonId) clauses.push(Prisma.sql`e.season_id = ${range.seasonId}::uuid`);

    if (range.dateFrom) clauses.push(Prisma.sql`e.pack_date >= ${range.dateFrom}::date`);

    if (range.dateTo) clauses.push(Prisma.sql`e.pack_date <= ${range.dateTo}::date`);

    const rows = await prisma.$queryRaw<
      {
        id: string;
        kind: "TEAM" | "PERSON";
        code: string;
        name: string;
        members: string | null;
        entries: number;
        pieces: number;
        lots: number;
        items: string;
        first_date: string;
        last_date: string;
        earned: string;
      }[]
    >`
      SELECT COALESCE(e.team_id, e.packer_id) AS id,
             CASE WHEN e.team_id IS NULL THEN 'PERSON' ELSE 'TEAM' END AS kind,
             COALESCE(max(t.code), 'K-' || lpad(max(k.number)::text, 3, '0')) AS code,
             COALESCE(max(t.name), max(k.name)) AS name,
             (SELECT string_agg(kk.name, ', ' ORDER BY kk.name) FROM jogadi_members jm JOIN karigars kk ON kk.id = jm.karigar_id
              WHERE jm.team_id = e.team_id AND jm.left_at IS NULL) AS members,
             count(*)::int AS entries, sum(e.pieces)::int AS pieces,
             count(DISTINCT e.lot_id)::int AS lots,
             string_agg(DISTINCT l.article_name, ', ') AS items,
             min(e.pack_date)::text AS first_date, max(e.pack_date)::text AS last_date,
             COALESCE(sum(e.pieces * (${rateAtSeason("e", "PACKING_ENTRY", range.seasonId)})), 0)::text AS earned
      FROM packing_entries e
      JOIN production_lots l ON l.id = e.lot_id
      LEFT JOIN jogadi_teams t ON t.id = e.team_id
      LEFT JOIN karigars k ON k.id = e.packer_id
      ${where(clauses)}
      GROUP BY e.team_id, e.packer_id ORDER BY sum(e.pieces) DESC, 4`;

    return {
      staff: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        code: row.code,
        name: row.name,
        members: row.members,
        entries: row.entries,
        pieces: row.pieces,
        lots: row.lots,
        items: row.items,
        firstDate: row.first_date,
        lastDate: row.last_date,
        earned: showMoney ? Number(row.earned).toFixed(2) : null,
      })),
    };
  },

  /**
   * The rate per piece last used to pack this lot's item (the same team's first), to prefill
   * the form. Null for people who may not see money.
   */
  async lastRate(query: { lotId: string; teamId?: string | undefined }, showMoney: boolean) {
    if (!showMoney) return null;

    const [row] = await prisma.$queryRaw<{ rate: string }[]>`
      SELECT e.rate::text AS rate FROM packing_entries e JOIN production_lots l ON l.id = e.lot_id
      WHERE e.status = 'POSTED' AND e.rate IS NOT NULL AND l.article_id = (SELECT article_id FROM production_lots WHERE id = ${query.lotId}::uuid)
      ORDER BY (e.team_id IS NOT DISTINCT FROM ${query.teamId ?? null}::uuid) DESC, e.created_at DESC LIMIT 1`;

    return row ? Number(row.rate).toFixed(2) : null;
  },

  async getEntry(id: string, showMoney: boolean, seasonId?: string) {
    const entry = await prisma.packingEntry.findUnique({
      where: { id },
      include: ENTRY_INCLUDE,
      relationLoadStrategy: "join",
    });

    if (!entry) throw errors.notFound("Packing entry");

    const [historical] = seasonId ? await prisma.$queryRaw<{ active: boolean; rate: string | null }[]>`
      SELECT ${activeAtSeason("e.reversed_at", seasonId)} AS active,
             (${rateAtSeason("e", "PACKING_ENTRY", seasonId)})::text AS rate
      FROM packing_entries e WHERE e.id = ${id}::uuid` : [];
    const effectiveRate = historical ? historical.rate : entry.rate?.toFixed(2) ?? null;
    const earning = historical ? new Prisma.Decimal(effectiveRate ?? 0).times(entry.pieces).toFixed(2) : entry.earning.toFixed(2);
    const members = entry.members.map((member) => ({ karigarId: member.karigarId, name: member.karigarName }));
    const shares = showMoney && members.length > 0 ? equalShares(earning, members) : null;
    const rateChanges = showMoney ? await rateHistory("PACKING_ENTRY", entry.id, seasonId) : null;

    return {
      id: entry.id,
      number: entry.number,
      status: historical ? (historical.active ? "POSTED" : "REVERSED") : entry.status,
      date: entry.packDate.toISOString().slice(0, 10),
      lot: { id: entry.lot.id, lotNumber: entry.lot.lotNumber, articleName: entry.lot.articleName },
      packedBy: packedBy({
        team_id: entry.teamId,
        team_name: entry.teamName,
        packer_id: entry.packerId,
        packer_name: entry.packerName,
      }),
      /** The team as it was when packed, each with their equal share of the pay (money only). */
      members: members.map((member) => ({ ...member, earning: shares?.get(member.karigarId) ?? null })),
      /** ASSIGNED: a team or person is paid (the rate may be pending). UNASSIGNED: no packing pay. */
      payMode: entry.payMode as "ASSIGNED" | "UNASSIGNED",
      pieces: entry.pieces,
      rate: showMoney && effectiveRate !== null ? new Prisma.Decimal(effectiveRate).toFixed(2) : null,
      ratePending: entry.payMode === "ASSIGNED" && effectiveRate === null,
      rateChanges,
      earning: showMoney ? earning : null,
      notes: entry.notes,
      lines: entry.lines.map((line) => ({ sizeLabel: line.sizeLabel, quantity: line.quantity })),
      createdBy: entry.createdBy.name,
      createdAt: entry.createdAt,
      reversal: entry.reversedAt && !historical?.active
        ? { at: entry.reversedAt, by: entry.reversedBy?.name ?? null, reason: entry.reversalReason }
        : null,
    };
  },

  async pack(actor: AuthContext, input: PackInput, meta: ClientMeta) {
    const id = await transaction(async (tx) => {
      const lot = await lockLot(tx, input.lotId);

      if (lot.status === "CANCELLED") throw fieldError("lotId", `${lot.lot_number} is cancelled.`);

      let team: { id: string; name: string } | null = null;
      let members: { id: string; name: string }[];

      if (input.payMode === "UNASSIGNED") {
        // Packed without packing pay: the pieces move, nobody earns.
        members = [];
      } else if (input.teamId) {
        const [found] = await lockActiveTeamRosters(tx, [input.teamId], "PACKING");

        if (!found) {
          throw fieldError("teamId", "Choose an active packing team.");
        }

        team = found;
        // By name, as the entry shows them: the leftover paisa of an equal split goes in this order.
        members = found.members;

        if (members.length === 0) {
          throw fieldError("teamId", `${found.name} has no active members. Add active members in Teams.`);
        }
      } else {
        // One person packing on their own: no team needed.
        members = [
          await lockEligibleWorker(tx, "PACKING", input.packerId!, "teamId", "Choose an active packing team or person."),
        ];
      }

      const balances = await packingBalance(tx, lot.id);
      const waitingOf = new Map(balances.map((row) => [row.size, row.good - row.packed]));

      input.lines.forEach((line, index) => {
        const waiting = waitingOf.get(line.sizeLabel) ?? 0;

        if (line.quantity > waiting) {
          throw fieldError(
            `lines.${index}.quantity`,
            waiting <= 0
              ? `No ${line.sizeLabel} pieces of ${lot.lot_number} are waiting to be packed.`
              : `Only ${pcs(waiting)} of ${line.sizeLabel} are waiting to be packed.`,
          );
        }
      });

      const position = new Map(balances.map((row) => [row.size, row.position]));
      const lines = [...input.lines].sort(
        (a, b) => (position.get(a.sizeLabel) ?? 999) - (position.get(b.sizeLabel) ?? 999),
      );
      const pieces = lines.reduce((sum, line) => sum + line.quantity, 0);
      // Rate pending: the pieces go to the godown now, the pay is posted when the rate is set.
      const earning = input.rate === null ? 0n : BigInt(pieces) * toPaisa(input.rate);
      const amounts = splitByWeights(
        earning,
        members.map((member) => ({ karigarId: member.id, weight: 1n })),
      );
      const solo = team ? null : (members[0] ?? null);

      const date = new Date(input.packDate);

      const entry = await tx.packingEntry.create({
        data: {
          lotId: lot.id,
          teamId: team?.id ?? null,
          teamName: team?.name ?? null,
          packerId: solo?.id ?? null,
          packerName: solo?.name ?? null,
          payMode: input.payMode,
          packDate: date,
          pieces,
          rate: input.rate,
          earning: paisaText(earning),
          notes: input.notes,
          createdById: actor.user.id,
          lines: {
            createMany: {
              data: lines.map((line, index) => ({
                sizeLabel: line.sizeLabel,
                position: index,
                quantity: line.quantity,
              })),
            },
          },
          ...(members.length > 0
            ? {
                members: {
                  createMany: { data: members.map((member) => ({ karigarId: member.id, karigarName: member.name })) },
                },
              }
            : {}),
        },
        select: { id: true, number: true },
      });

      const description = `Packing ${packingNumber(entry.number)} · ${lot.lot_number} · ${pcs(pieces)} · ${team?.name ?? solo?.name ?? NO_PACKING_PAY}`;
      const paid = members.filter((member) => amounts.get(member.id)! > 0n);

      if (paid.length > 0) {
        await tx.karigarLedgerEntry.createMany({
          data: paid.map((member) => ({
            karigarId: member.id,
            entryDate: date,
            type: "EARNING",
            payMode: "PER_PIECE",
            quantity: pieces,
            // SAFETY: only reached with pay to post, which needs a rate.
            rate: input.rate!,
            amount: paisaText(amounts.get(member.id)!),
            sourceType: "PACKING",
            sourceId: entry.id,
            description,
            createdById: actor.user.id,
          })),
        });
      }

      if (earning > 0n) {
        await tx.lotCost.create({
          data: {
            lotId: lot.id,
            sourceId: entry.id,
            kind: "PACKING_LABOUR",
            entryDate: date,
            quantity: pieces,
            rate: input.rate!,
            amount: paisaText(earning),
            createdById: actor.user.id,
          },
        });
      }

      await tx.godownMovement.createMany({
        data: lines.map((line) => ({
          articleId: lot.article_id,
          sizeLabel: line.sizeLabel,
          movementDate: date,
          type: "PACKED_IN",
          qtyIn: line.quantity,
          lotId: lot.id,
          packingEntryId: entry.id,
          createdById: actor.user.id,
        })),
      });

      await recordAudit(tx, {
        type: "PACKING_POSTED",
        ...audit(actor, meta),
        metadata: {
          entryId: entry.id,
          lotId: lot.id,
          payMode: input.payMode,
          teamId: team?.id ?? null,
          packerId: solo?.id ?? null,
          members: members.length,
          pieces,
        },
      });

      return entry.id;
    });

    return this.getEntry(id, actor.user.permissions.has("costing.view"));
  },

  /**
   * Sets a pending rate (posts the pay for the pieces packed) or changes one (posts the
   * difference on top, split equally like the entry's own pay).
   */
  async setRate(actor: AuthContext, id: string, input: SetRateInput, meta: ClientMeta) {
    const found = await prisma.packingEntry.findUnique({ where: { id }, select: { lotId: true } });

    if (!found) throw errors.notFound("Packing entry");

    await transaction(async (tx) => {
      const lot = await lockLot(tx, found.lotId);
      const [entry] = await tx.$queryRaw<
        {
          number: number;
          status: string;
          rate: string | null;
          pieces: number;
          pack_date: Date;
          who: string;
          pay_mode: string;
        }[]
      >`
        SELECT number, status, rate::text AS rate, pieces, pack_date, COALESCE(team_name, packer_name) AS who, pay_mode
        FROM packing_entries WHERE id = ${id}::uuid FOR UPDATE`;

      if (!entry) throw errors.notFound("Packing entry");

      if (entry.status === "REVERSED") throw errors.conflict(`${packingNumber(entry.number)} has been reversed.`);

      if (entry.pay_mode !== "ASSIGNED") {
        throw errors.conflict(
          `${packingNumber(entry.number)} was packed without packing pay, so it has no rate. To pay someone for it, delete it and pack again with a team or person.`,
        );
      }

      const rate = input.rate.toFixed(2);

      if (entry.rate === rate) throw fieldError("rate", `The rate is already Rs ${rate}.`);

      if (entry.rate !== null && !input.reason) {
        throw fieldError("reason", `Say why: pay already posted for ${pcs(entry.pieces)} is adjusted.`);
      }

      const members = await entryMembers(tx, id);
      const earning = BigInt(entry.pieces) * toPaisa(rate);

      if (entry.rate === null) {
        // Nothing was paid while the rate was blank: post the pay now, as packing would have.
        const split = splitEarning(earning, "EQUAL", members);

        // SAFETY: an equal split over at least one member always succeeds.
        if (!split.ok) throw errors.conflict(split.message);

        const description = `Packing ${packingNumber(entry.number)} · ${lot.lot_number} · ${pcs(entry.pieces)} · ${entry.who}`;
        // On the packing date, or today when that date is in a closed season.
        const payDate = await postableDate(tx, entry.pack_date);

        await tx.karigarLedgerEntry.createMany({
          data: [...split.amounts]
            .filter(([, amount]) => amount > 0n)
            .map(([karigarId, amount]) => ({
              karigarId,
              entryDate: payDate,
              type: "EARNING",
              payMode: "PER_PIECE",
              quantity: entry.pieces,
              rate,
              amount: paisaText(amount),
              sourceType: "PACKING",
              sourceId: id,
              description,
              createdById: actor.user.id,
            })),
        });

        if (earning > 0n) {
          await tx.lotCost.create({
            data: {
              lotId: lot.id,
              sourceId: id,
              kind: "PACKING_LABOUR",
              entryDate: payDate,
              quantity: entry.pieces,
              rate,
              amount: paisaText(earning),
              createdById: actor.user.id,
            },
          });
        }
      }

      await postRateDifference(tx, actor, {
        sourceType: "PACKING_ENTRY",
        sourceId: id,
        lotId: lot.id,
        oldRate: entry.rate,
        newRate: rate,
        pieces: entry.pieces,
        members,
        method: "EQUAL",
        costKind: "PACKING_LABOUR",
        label: `${packingNumber(entry.number)} · ${lot.lot_number}`,
        reason: input.reason,
      });
      await tx.packingEntry.update({ where: { id }, data: { rate, earning: paisaText(earning) } });
      await recordAudit(tx, {
        type: "PACKING_RATE_SET",
        ...audit(actor, meta),
        metadata: { entryId: id, oldRate: entry.rate, newRate: rate, pieces: entry.pieces, reason: input.reason },
      });
    });

    return this.getEntry(id, true);
  },

  /** Undoes a packing entry whose pieces are still in the godown: every member's pay is reversed. */
  async reverse(actor: AuthContext, id: string, reason: string, meta: ClientMeta) {
    const found = await prisma.packingEntry.findUnique({ where: { id }, select: { lotId: true } });

    if (!found) throw errors.notFound("Packing entry");

    await transaction((tx) => removeEntry(tx, actor, id, reason, { chainId: null, meta }));

    return this.getEntry(id, actor.user.permissions.has("costing.view"));
  },
};

/** Who shares an entry's pay: its members as packed, by name (a one-person entry from before teams: its packer). */
async function entryMembers(tx: Tx, entryId: string): Promise<SplitMember[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT k.id FROM karigars k
    WHERE k.id IN (SELECT karigar_id FROM packing_entry_members WHERE entry_id = ${entryId}::uuid)
       OR (k.id = (SELECT packer_id FROM packing_entries WHERE id = ${entryId}::uuid)
           AND NOT EXISTS (SELECT 1 FROM packing_entry_members WHERE entry_id = ${entryId}::uuid))
    ORDER BY k.name, k.number`;

  return rows.map((row) => ({ karigarId: row.id }));
}

/** Each member's equal share of an entry's pay, as posted (same split as at packing). */
function equalShares(earning: string, members: { karigarId: string }[]): Map<string, string> {
  const split = splitEarning(toPaisa(earning), "EQUAL", members);

  return new Map(split.ok ? [...split.amounts].map(([id, paisa]) => [id, paisaText(paisa)]) : []);
}

/** Deletes a packing entry inside the caller's transaction: pieces leave the godown and wait to be packed again; any pay is taken back. */
export async function removeEntry(
  tx: Tx,
  actor: AuthContext,
  id: string,
  reason: string,
  ctx: RemoveContext,
): Promise<void> {
  const { meta } = ctx;

  // The legacy Reverse routes land here too: a closed record is only ever corrected on request.
  if (!ctx.seasonCorrection) {
    const ended = await seasonEnded(tx, "packing_entries", id);

    if (ended) throw errors.conflict(ended);
  }
  const found = await tx.packingEntry.findUnique({ where: { id }, select: { lotId: true } });

  if (!found) throw errors.notFound("Packing entry");
  const lot = await lockLot(tx, found.lotId);
  const [entry] = await tx.$queryRaw<{ number: number; status: string; rate: string | null; pieces: number }[]>`
    SELECT number, status, rate::text AS rate, pieces FROM packing_entries WHERE id = ${id}::uuid FOR UPDATE`;

  if (!entry) throw errors.notFound("Packing entry");

  if (entry.status === "REVERSED")
    throw errors.conflict(`${packingNumber(entry.number)} has already been reversed.`);

  const lines = await tx.packingLine.findMany({ where: { entryId: id }, orderBy: { position: "asc" } });

  const stock = await tx.$queryRaw<{ size_label: string; balance: number }[]>`
    SELECT size_label, balance FROM godown_stock
    WHERE article_id = ${lot.article_id}::uuid AND size_label IN (${Prisma.join(lines.map((line) => line.sizeLabel))})
    FOR UPDATE`;

  for (const line of lines) {
    const balance = stock.find((row) => row.size_label === line.sizeLabel)?.balance ?? 0;

    if (balance < line.quantity) {
      throw errors.conflict(
        `Only ${pcs(balance)} of ${lot.article_name} ${line.sizeLabel} are left in the godown; the rest has gone out. Reverse the dispatch first.`,
      );
    }
  }

  const date = new Date(factoryToday());

  await tx.godownMovement.createMany({
    data: lines.map((line) => ({
      articleId: lot.article_id,
      sizeLabel: line.sizeLabel,
      movementDate: date,
      type: "PACKING_REVERSAL",
      qtyOut: line.quantity,
      lotId: lot.id,
      packingEntryId: id,
      reason,
      createdById: actor.user.id,
    })),
  });

  // If the rate changed after this entry was paid, take back that difference too.
  if (entry.rate !== null) {
    const paidAt = await tx.lotCost.findFirst({
      where: { sourceId: id, kind: "PACKING_LABOUR", reversalOfId: null },
      select: { rate: true },
    });
    const paidRate = paidAt ? paidAt.rate.toFixed(2) : "0.00";

    if (paidRate !== entry.rate) {
      await postRateDifference(tx, actor, {
        sourceType: "PACKING_ENTRY",
        sourceId: id,
        lotId: lot.id,
        oldRate: entry.rate,
        newRate: paidRate,
        pieces: entry.pieces,
        members: await entryMembers(tx, id),
        method: "EQUAL",
        costKind: "PACKING_LABOUR",
        label: `${packingNumber(entry.number)} · ${lot.lot_number}`,
        reason: `Reversed: ${reason}`.slice(0, 300),
      });
    }
  }

  const [earnings, costs] = await Promise.all([
    tx.karigarLedgerEntry.findMany({ where: { sourceType: "PACKING", sourceId: id, type: "EARNING" } }),
    tx.lotCost.findMany({ where: { sourceId: id, kind: "PACKING_LABOUR", reversalOfId: null } }),
  ]);

  if (earnings.length > 0) {
    await tx.karigarLedgerEntry.createMany({
      data: earnings.map((earning) => ({
        karigarId: earning.karigarId,
        entryDate: date,
        type: "EARNING_REVERSAL",
        payMode: earning.payMode,
        quantity: earning.quantity.negated(),
        rate: earning.rate,
        amount: earning.amount.negated(),
        sourceType: "PACKING",
        sourceId: id,
        description: `${earning.description} · reversed: ${reason}`.slice(0, 500),
        createdById: actor.user.id,
      })),
    });
  }

  if (costs.length > 0) {
    await tx.lotCost.createMany({
      data: costs.map((cost) => ({
        lotId: cost.lotId,
        sourceId: id,
        kind: cost.kind,
        entryDate: date,
        quantity: cost.quantity.negated(),
        rate: cost.rate,
        amount: cost.amount.negated(),
        reversalOfId: cost.id,
        createdById: actor.user.id,
      })),
    });
  }

  await tx.packingEntry.update({
    where: { id },
    data: { status: "REVERSED", reversedAt: new Date(), reversedById: actor.user.id, reversalReason: reason },
  });
  await recordAudit(tx, { type: "PACKING_REVERSED", ...audit(actor, meta), metadata: { entryId: id, reason, chainId: ctx.chainId } });
}
