import { prisma, Prisma } from "../../db/prisma";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { karigarCode } from "../../lib/labels";
import { recordAudit } from "../audit/audit.service";
import type { AuthContext, ClientMeta } from "../sessions/session.types";

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

/** The kinds of work a person is picked for. Login roles are separate and do not matter here. */
export const WORK_PURPOSES = ["CUTTING", "STITCHING", "PACKING"] as const;
export type WorkPurpose = (typeof WORK_PURPOSES)[number];

/** Which jobs may be given each kind of work. Rework and extra receipt workers count as stitching. */
export const PURPOSE_JOBS: Record<WorkPurpose, readonly string[]> = {
  CUTTING: ["CUTTING_MASTER"],
  STITCHING: ["KARIGAR", "STITCHING_SUPERVISOR"],
  PACKING: ["PACKING_STAFF"],
};

export const PURPOSE_OF_TEAM = { JOGADI: "STITCHING", PACKING: "PACKING" } as const;

export type SeasonStatus = "ACTIVE" | "ARCHIVED" | "NOT_ENROLLED";

/**
 * Person `k` may be given new work now: on the open season's roster, or, before any season is
 * open, simply active. New work always posts into the open season, so that is the roster to ask.
 */
export const ELIGIBLE = Prisma.sql`(CASE WHEN EXISTS (SELECT 1 FROM seasons WHERE status = 'OPEN')
  THEN EXISTS (SELECT 1 FROM karigar_season_memberships sm JOIN seasons os ON os.id = sm.season_id
               WHERE os.status = 'OPEN' AND sm.karigar_id = k.id AND sm.status = 'ACTIVE')
  ELSE k.active END)`;

/** Season start, end and reopen take this exclusively; roster changes share it, so neither sees the other half-done. */
const shareSeasons = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('seasons'))`;

const fieldError = (path: string, message: string) =>
  new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });

export interface EligibleWorker {
  id: string;
  name: string;
}

/**
 * Of `ids`, the people who may be given this work now, locked until the posting commits. Archiving
 * takes the same rows FOR UPDATE, so an archive and a posting never interleave: the roster is read
 * only after the lock is held.
 */
export async function lockEligibleWorkers(
  tx: Tx,
  { purpose, ids }: { purpose: WorkPurpose; ids: string[] },
): Promise<EligibleWorker[]> {
  if (!ids.length) return [];

  await tx.$queryRaw`SELECT id FROM karigars WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR SHARE`;

  return tx.$queryRaw<EligibleWorker[]>`
    SELECT k.id, k.name FROM karigars k
    WHERE k.id = ANY(${ids}::uuid[]) AND k.category = ANY(${[...PURPOSE_JOBS[purpose]]}) AND ${ELIGIBLE}
    ORDER BY k.name, k.number`;
}

/** The one worker a form named, or a field error saying who may be chosen. */
export async function lockEligibleWorker(tx: Tx, purpose: WorkPurpose, id: string, path: string, message: string) {
  const [worker] = await lockEligibleWorkers(tx, { purpose, ids: [id] });

  if (!worker) throw fieldError(path, message);

  return worker;
}

/** The open season's roster follows a person's active flag when that is changed the old way (edit form, status switch). */
export async function mirrorToOpenSeason(tx: Tx, karigarId: string, active: boolean, actorId: string): Promise<void> {
  const status = active ? "ACTIVE" : "ARCHIVED";

  await tx.$executeRaw`
    INSERT INTO karigar_season_memberships (season_id, karigar_id, status, changed_by)
    SELECT id, ${karigarId}::uuid, ${status}, ${actorId}::uuid FROM seasons WHERE status = 'OPEN'
    ON CONFLICT (season_id, karigar_id) DO UPDATE
      SET status = EXCLUDED.status, origin = 'EXPLICIT', changed_by = EXCLUDED.changed_by, changed_at = now()
      WHERE karigar_season_memberships.status <> EXCLUDED.status`;
}

/**
 * Puts people on a new season's roster, in the transaction that creates it. With a reviewed list,
 * only those people; without one (older clients, and the very first season) everyone active today.
 */
export async function enrollSeason(tx: Tx, seasonId: string, rosterIds: string[] | undefined, actorId: string) {
  if (!rosterIds) {
    await tx.$executeRaw`
      INSERT INTO karigar_season_memberships (season_id, karigar_id, status, origin, changed_by)
      SELECT ${seasonId}::uuid, id, 'ACTIVE', 'INFERRED', ${actorId}::uuid FROM karigars WHERE active`;

    return;
  }

  const ids = [...new Set(rosterIds)];
  const [found] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM karigars WHERE id = ANY(${ids}::uuid[])`;

  if (found!.n !== ids.length)
    throw fieldError("rosterIds", "Someone on the list no longer exists. Reload and try again.");

  await tx.$executeRaw`
    INSERT INTO karigar_season_memberships (season_id, karigar_id, status, changed_by)
    SELECT ${seasonId}::uuid, id, 'ACTIVE', ${actorId}::uuid FROM karigars WHERE id = ANY(${ids}::uuid[])`;
  await syncActiveFlags(tx, seasonId);
}

/** A reopened season carries on with today's staff, minus the people it had archived. */
export async function resumeSeason(tx: Tx, seasonId: string, actorId: string): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO karigar_season_memberships (season_id, karigar_id, status, origin, changed_by)
    SELECT ${seasonId}::uuid, id, 'ACTIVE', 'INFERRED', ${actorId}::uuid FROM karigars WHERE active
    ON CONFLICT DO NOTHING`;
  await syncActiveFlags(tx, seasonId);
}

/** karigars.active mirrors the open season's roster, for lists and older clients that read it. */
async function syncActiveFlags(tx: Tx, seasonId: string): Promise<void> {
  await tx.$executeRaw`
    UPDATE karigars k SET active = x.on_roster
    FROM (SELECT p.id, EXISTS (SELECT 1 FROM karigar_season_memberships m
                               WHERE m.season_id = ${seasonId}::uuid AND m.karigar_id = p.id AND m.status = 'ACTIVE') AS on_roster
          FROM karigars p) x
    WHERE x.id = k.id AND k.active <> x.on_roster`;
}

export interface MembershipInput {
  seasonId: string;
  status: "ACTIVE" | "ARCHIVED";
  reason?: string | null;
}

/**
 * Archives or restores one person in one season. The person keeps their id, number, login and
 * ledger. A closed season needs a reason, and changing it never touches posted work or pay, which
 * stand on their own snapshots.
 */
export async function setSeasonStatus(
  tx: Tx,
  actor: AuthContext,
  meta: ClientMeta,
  karigarId: string,
  input: MembershipInput,
): Promise<void> {
  await shareSeasons(tx);

  const [person] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM karigars WHERE id = ${karigarId}::uuid FOR UPDATE`;

  if (!person) throw errors.notFound("Karigar");

  const [season] = await tx.$queryRaw<{ name: string; status: string; current: string | null }[]>`
    SELECT s.name, s.status, m.status AS current
    FROM seasons s LEFT JOIN karigar_season_memberships m ON m.season_id = s.id AND m.karigar_id = ${karigarId}::uuid
    WHERE s.id = ${input.seasonId}::uuid`;

  if (!season) throw fieldError("seasonId", "Choose a season.");
  if (season.current === input.status) return;

  if (season.status !== "OPEN" && !input.reason) {
    throw fieldError("reason", `${season.name} has ended. Say why its staff list is being corrected.`);
  }

  await tx.$executeRaw`
    INSERT INTO karigar_season_memberships (season_id, karigar_id, status, reason, changed_by)
    VALUES (${input.seasonId}::uuid, ${karigarId}::uuid, ${input.status}, ${input.reason ?? null}, ${actor.user.id}::uuid)
    ON CONFLICT (season_id, karigar_id) DO UPDATE
      SET status = EXCLUDED.status, origin = 'EXPLICIT', reason = EXCLUDED.reason,
          changed_by = EXCLUDED.changed_by, changed_at = now()`;

  if (season.status === "OPEN") {
    await tx.karigar.update({ where: { id: karigarId }, data: { active: input.status === "ACTIVE" } });
  }

  await recordAudit(tx, {
    type: "KARIGAR_SEASON_STATUS",
    actorUserId: actor.user.id,
    sessionId: actor.sessionId,
    meta,
    metadata: {
      karigarId,
      seasonId: input.seasonId,
      season: season.name,
      from: season.current ?? "NOT_ENROLLED",
      to: input.status,
      reason: input.reason ?? null,
    },
  });
}

// ── Duplicate suggestions ────────────────────────────────────────────────────

/** Names compare without case or extra spaces; phones by their digits. */
const NAME_KEY = (column: Prisma.Sql) => Prisma.sql`lower(regexp_replace(btrim(${column}), '\\s+', ' ', 'g'))`;
const PHONE_KEY = (column: Prisma.Sql) =>
  Prisma.sql`NULLIF(regexp_replace(COALESCE(${column}, ''), '\\D', '', 'g'), '')`;

export interface DuplicateCandidate {
  id: string;
  code: string;
  name: string;
  phone: string | null;
  category: string;
  /** In the open season; null when none is open. */
  seasonStatus: SeasonStatus | null;
  active: boolean;
  /** Exact name or phone is a strong match; SIMILAR is only a hint. */
  match: "EXACT_NAME" | "EXACT_PHONE" | "SIMILAR";
}

/** People already on file who may be the one being added: exact name or phone first, then similar names. */
export async function duplicateCandidates(db: Db, name: string, phone?: string | null, exactOnly = false) {
  const rows = await db.$queryRaw<(Omit<DuplicateCandidate, "code"> & { number: number })[]>`
    SELECT k.id, k.number, k.name, k.phone, k.category, k.active, x.match,
           CASE WHEN os.id IS NULL THEN NULL ELSE COALESCE(sm.status, 'NOT_ENROLLED') END AS "seasonStatus"
    FROM karigars k
    CROSS JOIN LATERAL (SELECT CASE
        WHEN ${NAME_KEY(Prisma.sql`k.name`)} = ${NAME_KEY(Prisma.sql`${name}::text`)} THEN 'EXACT_NAME'
        WHEN ${PHONE_KEY(Prisma.sql`k.phone`)} = ${PHONE_KEY(Prisma.sql`${phone ?? null}::text`)} THEN 'EXACT_PHONE'
        WHEN similarity(lower(k.name), lower(${name})) > 0.4 THEN 'SIMILAR' END AS match) x
    LEFT JOIN seasons os ON os.status = 'OPEN'
    LEFT JOIN karigar_season_memberships sm ON sm.season_id = os.id AND sm.karigar_id = k.id
    WHERE x.match IS NOT NULL ${exactOnly ? Prisma.sql`AND x.match <> 'SIMILAR'` : Prisma.empty}
    ORDER BY array_position(ARRAY['EXACT_NAME', 'EXACT_PHONE', 'SIMILAR'], x.match),
             similarity(lower(k.name), lower(${name})) DESC, k.number
    LIMIT 10`;

  return rows.map(({ number, ...row }): DuplicateCandidate => ({ ...row, code: karigarCode(number) }));
}

/**
 * Refuses to add a person whose exact name or phone is already on file, unless the user has said
 * they are someone else. Checked under a lock, so two people adding the same name see each other.
 */
export async function assertNotDuplicate(tx: Tx, name: string, phone: string | null, confirmed: boolean) {
  if (confirmed) return;

  // ponytail: one lock for all new people; adding staff is rare. Key it by name if that ever queues.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('karigar-identity'))`;

  const [match] = await duplicateCandidates(tx, name, phone, true);

  if (match) {
    throw new AppError(
      409,
      ErrorCode.DUPLICATE_PERSON,
      `${match.name} (${match.code}) is already on file. Use or restore that person, or confirm this is someone else.`,
    );
  }
}
