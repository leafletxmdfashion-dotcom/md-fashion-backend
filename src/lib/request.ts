import type { Request } from "express";

import { hasPermission } from "../modules/permissions/permission.service";
import type { Permission } from "../modules/permissions/permission.types";
import type { AuthContext, Calendar, ClientMeta } from "../modules/sessions/session.types";
import { errors } from "./errors";

// IP and user agent are audit/risk signals only, never authentication factors.
// req.ip honours the explicit TRUST_PROXY setting.
export function clientMeta(req: Request): ClientMeta {
  return {
    ip: req.ip ?? null,
    userAgent: req.get("user-agent")?.slice(0, 512) ?? null,
    // Set by pino-http (app.ts) from a valid incoming X-Request-Id or a new UUID.
    requestId: typeof req.id === "string" ? req.id.slice(0, 100) : null,
  };
}

// Single normalization rule for every email lookup and write.
export function normalizeEmail(email: string): string {
  return email.normalize("NFKC").trim().toLowerCase();
}

/** The signed-in actor; routes run requireAuth first, so this only fails closed. */
export function actorOf(req: Request): AuthContext {
  if (!req.auth) throw errors.unauthenticated();

  return req.auth;
}

/** Whether the signed-in user holds a permission (for shaping responses, not for gating routes). */
export function can(req: Request, permission: Permission): boolean {
  return req.auth ? hasPermission(req.auth.user, permission) : false;
}

// Single normalization rule for every phone lookup and write: digits with an optional leading +,
// so "+977 980-123 4567" and "+9779801234567" are the same login.
export function normalizePhone(phone: string): string {
  const trimmed = phone.normalize("NFKC").trim();
  return (trimmed.startsWith("+") ? "+" : "") + trimmed.replace(/\D/g, "");
}

/** A login id is an email when it has an @, otherwise a phone number. */
export function loginLookup(id: string): { email: string } | { phone: string } {
  return id.includes("@") ? { email: normalizeEmail(id) } : { phone: normalizePhone(id) };
}

/** The calendar the signed-in user sees dates in (month totals, exports); AD when unknown. */
export function calendarOf(req: Request): Calendar {
  return req.auth?.user.calendar ?? "AD";
}
