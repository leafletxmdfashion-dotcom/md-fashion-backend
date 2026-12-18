import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";

import { formatDay, inBsRange, parseIso, type Calendar } from "./calendar";

// Stable, machine-readable error codes. Clients branch on these, never on messages.
export const ErrorCode = {
  VALIDATION_ERROR: "VALIDATION_ERROR",
  BAD_REQUEST: "BAD_REQUEST",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  AUTH_INVALID_CREDENTIALS: "AUTH_INVALID_CREDENTIALS",
  AUTH_UNAUTHENTICATED: "AUTH_UNAUTHENTICATED",
  AUTH_FORBIDDEN: "AUTH_FORBIDDEN",
  PASSWORD_CHANGE_REQUIRED: "PASSWORD_CHANGE_REQUIRED",
  AUTH_CURRENT_PASSWORD_INCORRECT: "AUTH_CURRENT_PASSWORD_INCORRECT",
  PASSWORD_TOO_WEAK: "PASSWORD_TOO_WEAK",
  PASSWORD_REUSED: "PASSWORD_REUSED",
  TOKEN_INVALID: "TOKEN_INVALID",
  CSRF_INVALID: "CSRF_INVALID",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  /** Nothing can be posted because no season is open: the web app offers to start one. */
  SEASON_NOT_OPEN: "SEASON_NOT_OPEN",
  /** Something built on the record stops the change; the body lists what (`blockers`). */
  BLOCKED: "BLOCKED",
  /** Someone with this exact name or phone is already on file; resend with `confirmDistinct` if they differ. */
  DUPLICATE_PERSON: "DUPLICATE_PERSON",
  LAST_OWNER: "LAST_OWNER",
  RATE_LIMITED: "RATE_LIMITED",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** A record that stops an edit or delete, with where to open it. */
export interface Blocker {
  kind: string;
  id: string;
  label: string;
  href: string;
}

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, string[]>,
    readonly blockers?: Blocker[],
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const errors = {
  invalidCredentials: () => new AppError(401, ErrorCode.AUTH_INVALID_CREDENTIALS, "Invalid email, phone or password."),
  unauthenticated: () => new AppError(401, ErrorCode.AUTH_UNAUTHENTICATED, "Authentication required."),
  forbidden: () => new AppError(403, ErrorCode.AUTH_FORBIDDEN, "You do not have permission to perform this action."),
  csrf: () => new AppError(403, ErrorCode.CSRF_INVALID, "Invalid or missing CSRF token."),
  notFound: (what = "Resource") => new AppError(404, ErrorCode.NOT_FOUND, `${what} not found.`),
  badRequest: (message: string) => new AppError(400, ErrorCode.BAD_REQUEST, message),
  conflict: (message: string) => new AppError(409, ErrorCode.CONFLICT, message),
  blocked: (message: string, blockers: Blocker[]) => new AppError(409, ErrorCode.BLOCKED, message, undefined, blockers),
  tokenInvalid: () => new AppError(400, ErrorCode.TOKEN_INVALID, "This link is invalid or has expired."),
  rateLimited: (minutes?: number) =>
    new AppError(
      429,
      ErrorCode.RATE_LIMITED,
      minutes
        ? `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`
        : "Too many requests. Please try again later.",
    ),
};

export type ErrorBody = {
  success: false;
  error: { code: ErrorCode; message: string; details?: Record<string, string[]>; blockers?: Blocker[] };
};

function zodDetails(error: ZodError): Record<string, string[]> {
  const details: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.join(".") || "_";
    (details[key] ??= []).push(issue.message);
  }
  return details;
}

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(errors.notFound("Route"));
};

export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  let appError: AppError;

  if (err instanceof AppError) {
    appError = err;
  } else if (err instanceof ZodError) {
    appError = new AppError(400, ErrorCode.VALIDATION_ERROR, "Request validation failed.", zodDetails(err));
  } else if (isBodyParserError(err)) {
    appError =
      err.type === "entity.too.large"
        ? new AppError(413, ErrorCode.PAYLOAD_TOO_LARGE, "Request body too large.")
        : new AppError(400, ErrorCode.BAD_REQUEST, "Malformed request body.");
  } else if (typeof err === "object" && err !== null && "code" in err && err.code === "P2002") {
    // A unique constraint caught a race the service check could not (e.g. the same email twice at once).
    appError = new AppError(409, ErrorCode.CONFLICT, "This already exists. Reload and try again.");
  } else if (seasonLock(err)) {
    // A season trigger refused a date (see migration 20261126000000_seasons): say why, plainly.
    // With no season open at all, a code of its own lets the web app offer to start one.
    const reason = seasonLock(err)!;
    appError = new AppError(
      409,
      reason.startsWith(NO_OPEN_SEASON) ? ErrorCode.SEASON_NOT_OPEN : ErrorCode.CONFLICT,
      reason,
    );
  } else if (isConcurrencyConflict(err)) {
    // Postgres aborted one of two transactions racing for the same rows; the data is intact.
    req.log.warn({ err }, "concurrent update conflict");
    appError = new AppError(409, ErrorCode.CONFLICT, "Someone else changed this at the same time. Please try again.");
  } else {
    // Unknown errors (SQL, hashing, programming errors) are logged server-side only.
    req.log.error({ err }, "unhandled error");
    appError = new AppError(500, ErrorCode.INTERNAL_ERROR, "Something went wrong. Please try again.");
  }

  // Messages name dates (a season trigger's "17 Nov 2026", a check's "2026-11-17"): BS users read them in BS.
  const calendar = req.auth?.user.calendar ?? "AD";
  const details = appError.details
    ? Object.fromEntries(
        Object.entries(appError.details).map(([key, list]) => [key, list.map((text) => datesIn(text, calendar))]),
      )
    : undefined;
  const body: ErrorBody = {
    success: false,
    error: {
      code: appError.code,
      message: datesIn(appError.message, calendar),
      ...(details ? { details } : {}),
      ...(appError.blockers ? { blockers: appError.blockers } : {}),
    },
  };
  res.status(appError.status).json(body);
};

/** How season_lock_message (migration 20261129010000_season_posting_identity) starts when none is open. */
const NO_OPEN_SEASON = "No season is open.";

/** The reason a season trigger gave for refusing a date ("SEASON_LOCKED: … ::"), or null. */
function seasonLock(err: unknown): string | null {
  const message = typeof err === "object" && err !== null && "message" in err ? String(err.message) : "";

  return /SEASON_LOCKED: (.+?) ::/s.exec(message)?.[1] ?? null;
}

/** Deadlock (40P01) or serialization failure (40001), as Prisma reports them (P2034, or P2010 for raw SQL). */
function isConcurrencyConflict(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("code" in err)) return false;
  const message = "message" in err ? String(err.message) : "";
  return err.code === "P2034" || (err.code === "P2010" && /\b(40P01|40001)\b/.test(message));
}

function isBodyParserError(err: unknown): err is { type: string } {
  return typeof err === "object" && err !== null && "type" in err && typeof err.type === "string" && "status" in err;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The AD dates written in a message ("17 Nov 2026" or "2026-11-17") in the user's calendar. */
export function datesIn(text: string, calendar: Calendar): string {
  if (calendar === "AD") return text;

  const bs = (iso: string, written: string) => (parseIso(iso) && inBsRange(iso) ? formatDay(iso, "BS") : written);

  return text
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, (iso) => bs(iso, iso))
    .replace(
      /\b(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4})\b/g,
      (written: string, d: string, mon: string, y: string) =>
        bs(`${y}-${String(MONTHS.indexOf(mon) + 1).padStart(2, "0")}-${d.padStart(2, "0")}`, written),
    );
}
