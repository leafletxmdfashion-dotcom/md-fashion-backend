import type { Permission, RoleRef } from "../permissions/permission.types";

export type UserStatus = "ACTIVE" | "INVITED" | "DISABLED" | "LOCKED";

/** The calendar a user sees and enters dates in; storage is always AD. */
export type Calendar = "AD" | "BS";

export interface AuthenticatedUser {
  id: string;
  email: string | null;
  phone: string | null;
  name: string;
  status: UserStatus;
  role: RoleRef;
  permissions: ReadonlySet<Permission>;
  mustChangePassword: boolean;
  /** The staff / karigar record linked to this login, if any. */
  karigarId: string | null;
  /** How this user sees dates (lists, exports, month totals). */
  calendar: Calendar;
}

export interface AuthContext {
  sessionId: string;
  /** Absolute expiry; the session also ends after SESSION_IDLE_TIMEOUT_MINUTES without requests. */
  expiresAt: Date;
  user: AuthenticatedUser;
}

export interface ClientMeta {
  ip: string | null;
  userAgent: string | null;
  /** X-Request-Id of the request (also in the server log line). */
  requestId?: string | null;
}

export interface SessionSummary {
  id: string;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  ipAddress: string | null;
  userAgent: string | null;
}

export type SessionRevokeReason =
  | "logout"
  | "logout_all"
  | "login_rotation"
  | "password_changed"
  | "password_reset"
  | "user_disabled"
  | "revoked_by_user"
  | "revoked_by_admin";
