import type { Db } from "../../db/prisma";
import type { ClientMeta } from "../sessions/session.types";

export type AuditEventType =
  | "OWNER_BOOTSTRAPPED"
  | "LOGIN_SUCCESS"
  | "LOGIN_FAILURE"
  | "LOGOUT"
  | "LOGOUT_ALL"
  | "PASSWORD_CHANGED"
  | "PASSWORD_RESET_REQUESTED"
  | "PASSWORD_RESET_COMPLETED"
  | "INVITATION_CREATED"
  | "USER_CREATED"
  | "PASSWORD_SET_BY_ADMIN"
  | "INVITATION_RESENT"
  | "INVITATION_ACCEPTED"
  | "INVITATION_REVOKED"
  | "USER_UPDATED"
  | "USER_DISABLED"
  | "USER_ENABLED"
  | "ROLE_CHANGED"
  | "PERMISSION_CHANGED"
  | "PERMISSION_OVERRIDE_CHANGED"
  | "ROLE_CREATED"
  | "ROLE_DELETED"
  | "SESSION_REVOKED"
  | "FABRIC_CREATED"
  | "FABRIC_UPDATED"
  | "FABRIC_INWARD_POSTED"
  | "FABRIC_INWARD_REVERSED"
  | "FABRIC_INWARD_EDITED"
  | "FABRIC_INWARD_DELETED"
  | "FABRIC_BILL_ADDED"
  | "FABRIC_STOCK_ADJUSTED"
  | "KARIGAR_CREATED"
  | "KARIGAR_UPDATED"
  | "KARIGAR_SEASON_STATUS"
  | "ARTICLE_CREATED"
  | "ARTICLE_UPDATED"
  | "SIZE_TEMPLATE_SAVED"
  | "SIZE_TEMPLATE_DELETED"
  | "LOT_CREATED"
  | "LOT_UPDATED"
  | "CUTTING_DRAFT_SAVED"
  | "CUTTING_DRAFT_DELETED"
  | "CUTTING_FABRIC_ISSUED"
  | "CUTTING_FINALIZED"
  | "CUTTING_REVERSED"
  | "CUTTING_EDITED"
  | "SEASON_CORRECTION_POSTED"
  | "JOGADI_CREATED"
  | "JOGADI_UPDATED"
  | "TEAM_CREATED"
  | "TEAM_UPDATED"
  | "STITCHING_ISSUED"
  | "STITCHING_ISSUE_REVERSED"
  | "STITCHING_ISSUE_EDITED"
  | "STITCHING_RECEIPT_EDITED"
  | "WASTAGE_ENTRY_POSTED"
  | "WASTAGE_ENTRY_REVERSED"
  | "WASTAGE_SOURCE_USED_UP"
  | "WASTAGE_SOURCE_REOPENED"
  | "CUTTING_FROM_WASTAGE"
  | "IMPORT_POSTED"
  | "IMPORT_REVERSED"
  | "IMPORT_EDITED"
  | "IMPORT_DELETED"
  | "STITCHING_RECEIVED"
  | "STITCHING_RECEIPT_REVERSED"
  | "REWORK_UPDATED"
  | "REWORK_RESOLVED"
  | "PACKING_POSTED"
  | "PACKING_REVERSED"
  | "DISPATCH_POSTED"
  | "DISPATCH_REVERSED"
  | "DISPATCH_EDITED"
  | "DISPATCH_DELETED"
  | "GODOWN_ADJUSTED"
  | "ARTICLE_DELETED"
  | "ARTICLES_MERGED"
  | "LEDGER_ENTRY_POSTED"
  | "MONEY_KIND_SAVED"
  | "SETTINGS_SAVED"
  | "LOT_COST_ADDED"
  | "LOT_COMPLETED"
  | "LOT_REOPENED"
  | "SEASON_STARTED"
  | "SEASON_UPDATED"
  | "SEASON_ENDED"
  | "SEASON_REOPENED"
  | "SEASON_RATE_SET"
  | "LOT_COST_REMOVED"
  | "APPROVAL_REQUESTED"
  | "APPROVAL_APPROVED"
  | "APPROVAL_REJECTED"
  | "APPROVAL_CANCELLED"
  | "STITCHING_RATE_SET"
  | "PACKING_RATE_SET"
  | "LEDGER_ENTRY_REVERSED"
  | "LEDGER_ENTRY_EDITED"
  | "LEDGER_ENTRY_DELETED"
  | "CHAIN_UNDONE"
  | "KARIGAR_LOGIN_LINKED";

export type AuditValue = string | number | boolean | null | AuditValue[] | { [key: string]: AuditValue };

export interface AuditEvent {
  type: AuditEventType;
  actorUserId?: string | null;
  targetUserId?: string | null;
  sessionId?: string | null;
  meta?: ClientMeta;
  // Identifiers and reasons only. Never passwords, hashes, tokens or CSRF values.
  // Nested values allowed for edits ({ before, after }) and chains ({ items: [...] }).
  metadata?: Record<string, AuditValue>;
}

// Accepts a transaction client so the audit row commits or rolls back with the change it records.
export async function recordAudit(db: Db, event: AuditEvent): Promise<void> {
  await db.auditEvent.create({
    data: {
      eventType: event.type,
      actorUserId: event.actorUserId ?? null,
      targetUserId: event.targetUserId ?? null,
      sessionId: event.sessionId ?? null,
      ipAddress: event.meta?.ip ?? null,
      userAgent: event.meta?.userAgent ?? null,
      requestId: event.meta?.requestId ?? null,
      metadata: event.metadata ?? {},
    },
  });
}
