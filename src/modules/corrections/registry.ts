import { Prisma, type Db } from "../../db/prisma";
import type { Permission } from "../permissions/permission.types";
import type { AuthContext, ClientMeta } from "../sessions/session.types";

// Every area whose entries can be deleted registers a handler here. The corrections engine
// (corrections.ts) walks handlers to preview a delete and to Undo everything across areas.

/** A record as a person sees it in a list of what will change: number, label and where to open it. */
export interface RecordRef {
  kind: string;
  id: string;
  /** What people call it: "P-12", "CUT-4". */
  number: string;
  label: string;
  href: string;
  /** When it was entered; siblings in a chain go newest first. */
  postedAt: Date;
}

export interface RemoveContext {
  /** Set when the delete is part of Undo everything: every delete of one undo shares it. */
  chainId: string | null;
  meta: ClientMeta;
  /**
   * Set for "Correct in current season": the record belongs to an ended season, so everything the
   * delete posts is dated today, in the open season, and the ended season's figures stay as closed.
   */
  seasonCorrection?: { fromSeason: string; intoSeason: string };
}

/** Tables whose rows carry season_id and can be corrected after their season ended. */
export type SeasonTable =
  | "stitching_issues"
  | "stitching_receipts"
  | "packing_entries"
  | "cutting_batches"
  | "fabric_inwards";

export interface CorrectionHandler<Doc = unknown> {
  kind: string;
  /** The area's Edit & delete permission. */
  permission: Permission;
  /** Payments and advances: "Fix own entries" never reaches them. */
  money?: boolean;
  /**
   * Set when a record of an ended season may still be corrected in the current one: the engine
   * then asks for that explicitly (reason, the area's own permission, an open season).
   */
  seasonTable?: SeasonTable;
  load(tx: Db, id: string, lock: boolean): Promise<Doc | null>;
  ref(doc: Doc): RecordRef;
  createdById(doc: Doc): string;
  /** Records built directly on this one that stop a delete; for shared stock, only as many as needed. */
  dependents(tx: Db, doc: Doc): Promise<RecordRef[]>;
  /** Why it can never be deleted here (ended season, completed lot), or null. */
  hardBlock(tx: Db, doc: Doc): Promise<string | null>;
  /** Plain sentences on what a delete changes ("Patta cloth stock 170 → 70 kg"). */
  effects(tx: Db, doc: Doc, showMoney: boolean): Promise<string[]>;
  /** The area's own delete, including its *_DELETED audit event (with ctx.chainId). */
  remove(tx: Db, actor: AuthContext, doc: Doc, reason: string | null, ctx: RemoveContext): Promise<void>;
}

const handlers = new Map<string, CorrectionHandler>();

export function registerCorrection<Doc>(handler: CorrectionHandler<Doc>): void {
  // Stored type-erased (method params are bivariant); each only ever receives docs its own load() returned.
  handlers.set(handler.kind, handler);
}

export function unregisterCorrection(kind: string): void {
  handlers.delete(kind);
}

export function correctionHandler(kind: string): CorrectionHandler | undefined {
  return handlers.get(kind);
}

/** The name of the ended season a record belongs to, or null while its season is open. */
export async function endedSeasonOf(tx: Db, table: SeasonTable, id: string): Promise<string | null> {
  // SAFETY: `table` is one of the literals above, never request input.
  const [row] = await tx.$queryRaw<{ name: string }[]>`
    SELECT s.name FROM ${Prisma.raw(table)} r JOIN seasons s ON s.id = r.season_id
    WHERE r.id = ${id}::uuid AND s.status <> 'OPEN'`;

  return row?.name ?? null;
}

/** The reason a record of an ended season cannot be changed in place, or null while its season is open. */
export async function seasonEnded(tx: Db, table: SeasonTable, id: string): Promise<string | null> {
  return (await endedSeasonOf(tx, table, id)) ? "It belongs to an ended season. Use Correct in current season." : null;
}
