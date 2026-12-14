import type { Db } from "../../db/prisma";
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
}

export interface CorrectionHandler<Doc = unknown> {
  kind: string;
  /** The area's Edit & delete permission. */
  permission: Permission;
  /** Payments and advances: "Fix own entries" never reaches them. */
  money?: boolean;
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
