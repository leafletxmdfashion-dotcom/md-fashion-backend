import type { Prisma } from "../../db/prisma";
import { ELIGIBLE, PURPOSE_JOBS, PURPOSE_OF_TEAM } from "../karigars/season-roster";
import type { TeamKind } from "./teams";

interface RosterMember {
  teamId: string;
  id: string;
  name: string;
}

/**
 * New work snapshots a team's eligible members: on the open season's roster and in a job that fits
 * the team's work. The teams and people stay locked while that snapshot is recorded, and the roster
 * is read only after the locks are held, so an archive never slips in between.
 */
export async function lockActiveTeamRosters(tx: Prisma.TransactionClient, ids: string[], kind: TeamKind) {
  if (!ids.length) return [];

  const teams = await tx.$queryRaw<{ id: string; name: string }[]>`
    SELECT id, name FROM jogadi_teams
    WHERE id = ANY(${ids}::uuid[]) AND kind = ${kind} AND active
    ORDER BY id FOR SHARE`;

  if (!teams.length) return [];

  const teamIds = teams.map((team) => team.id);

  await tx.$queryRaw`
    SELECT k.id FROM jogadi_members m JOIN karigars k ON k.id = m.karigar_id
    WHERE m.team_id = ANY(${teamIds}::uuid[]) AND m.left_at IS NULL
    ORDER BY k.id FOR SHARE OF k`;

  const members = await tx.$queryRaw<RosterMember[]>`
    SELECT m.team_id AS "teamId", k.id, k.name
    FROM jogadi_members m JOIN karigars k ON k.id = m.karigar_id
    WHERE m.team_id = ANY(${teamIds}::uuid[]) AND m.left_at IS NULL
      AND k.category = ANY(${[...PURPOSE_JOBS[PURPOSE_OF_TEAM[kind]]]}) AND ${ELIGIBLE}
    ORDER BY k.name, k.number`;

  return teams.map((team) => ({ ...team, members: members.filter((member) => member.teamId === team.id) }));
}
