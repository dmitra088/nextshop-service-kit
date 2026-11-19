import type { ErrorRequestHandler, Request, RequestHandler } from "express";
import type { Logger } from "pino";

/** Every error response from a NextShop service has this shape. Extra fields (such as `issues`) are optional. */
export type ErrorBody = { error: { code: string; message: string; [key: string]: unknown } };

/**
 * An error that is safe to show to the client. Throw it (or pass it to `next`) from any handler; `errorHandler` turns it
 * into `{ error: { code, message, ...details } }` with `status`.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    options: { details?: Record<string, unknown>; cause?: unknown } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = options.details;
  }
}

export const errorBody = (code: string, message: string, details?: Record<string, unknown>): ErrorBody => ({
  error: { ...details, code, message },
});

/** Mount after every route: anything unmatched gets a JSON 404 instead of Express's HTML page. */
export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json(errorBody("not_found", "Not found."));
};

/** The SQLSTATE (such as `"23505"`) and the constraint name of an error Postgres raised. */
export type PgErrorInfo = { code: string; constraint: string | undefined };

/**
 * drizzle-orm 0.45's `DrizzleQueryError`: its message is `Failed query: <sql>` followed by `params: <bound values>`,
 * and the driver's error sits on `cause`. Its `name` is plain "Error", so it is recognised by shape, which also keeps
 * drizzle-orm out of service-kit's dependencies.
 */
export type DrizzleQueryErrorLike = Error & { query: string; params: unknown[] };

export const isDrizzleQueryError = (value: unknown): value is DrizzleQueryErrorLike =>
  value instanceof Error &&
  typeof (value as { query?: unknown }).query === "string" &&
  Array.isArray((value as { params?: unknown }).params);

// Five digits or upper-case letters, such as 23505 or 40P01.
const SQLSTATE = /^[0-9A-Z]{5}$/;

/** pg's `DatabaseError`, or anything shaped like it: an Error whose `code` is a SQLSTATE. */
export function isPgError(value: unknown): value is Error & { code: string; constraint?: unknown } {
  if (!(value instanceof Error)) return false;
  const { code, errno } = value as { code?: unknown; errno?: unknown };
  // Node's system errors can carry a code of the same shape (EPIPE); they also carry an errno, which pg's never do.
  return typeof code === "string" && SQLSTATE.test(code) && typeof errno !== "number";
}

/**
 * `{ code, constraint }` for an error Postgres raised, or `undefined` for anything else. It looks inside a
 * DrizzleQueryError, whose own `code` is undefined: the SQLSTATE and the constraint name are on its `cause`.
 */
export function pgErrorOf(error: unknown): PgErrorInfo | undefined {
  const driverError = isDrizzleQueryError(error) ? error.cause : error;
  if (!isPgError(driverError)) return undefined;
  const { code, constraint } = driverError;
  return { code, constraint: typeof constraint === "string" ? constraint : undefined };
}

const CONFLICT_MESSAGE = "That conflicts with something that already exists.";
const CONSTRAINT_VIOLATION_MESSAGE = "That change breaks a data rule.";
const DB_BUSY_MESSAGE = "The database is busy. Please try again in a moment.";

/**
 * The AppError a Postgres error answers with (bare, or wrapped in a DrizzleQueryError), or `undefined` when the API
 * doesn't name it. A constraint listed in `byConstraint` gets that AppError's status, code, message and details, so a
 * route can answer `returns_one_open_per_item` with 409 `already_returned`. Otherwise a unique violation (23505) is
 * 409 `conflict`; a foreign key (23503) or check (23514) violation is 422 `constraint_violation`; a deadlock (40P01),
 * serialization failure (40001), lock timeout (55P03) or statement timeout (57014) is 503 `db_busy`.
 *
 * The message is always the API's own, because Postgres' message, detail and hint can quote the row or the bound
 * values. The original error stays on `cause`, where only the log sees it.
 */
export function toAppError(error: unknown, byConstraint?: Readonly<Record<string, AppError>>): AppError | undefined {
  const pg = pgErrorOf(error);
  if (!pg) return undefined;

  // hasOwn, so a constraint that happens to be called "constructor" can't pick up Object.prototype's.
  const named =
    pg.constraint !== undefined && byConstraint && Object.hasOwn(byConstraint, pg.constraint)
      ? byConstraint[pg.constraint]
      : undefined;
  // A fresh AppError, so the caller's (possibly shared) instance never gets this request's cause.
  if (named) return new AppError(named.status, named.code, named.message, { details: named.details, cause: error });

  switch (pg.code) {
    case "23505":
      return new AppError(409, "conflict", CONFLICT_MESSAGE, { cause: error });
    case "23503":
    case "23514":
      return new AppError(422, "constraint_violation", CONSTRAINT_VIOLATION_MESSAGE, { cause: error });
    case "40P01":
    case "40001":
    case "55P03":
    case "57014":
      return new AppError(503, "db_busy", DB_BUSY_MESSAGE, { cause: error });
    default:
      return undefined;
  }
}

type HttpishError = { status?: unknown; statusCode?: unknown; type?: unknown; expose?: unknown };

/** body-parser and http-errors attach `status` (and `type`) to client errors such as malformed JSON. */
function clientErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { status, statusCode } = error as HttpishError;
  const value = typeof status === "number" ? status : statusCode;
  return typeof value === "number" && value >= 400 && value < 500 ? value : undefined;
}

function clientErrorBody(error: unknown, status: number): ErrorBody {
  const type = typeof error === "object" && error !== null ? (error as HttpishError).type : undefined;
  switch (type) {
    case "entity.parse.failed":
      return errorBody("invalid_json", "The request body is not valid JSON.");
    case "entity.too.large":
      return errorBody("payload_too_large", "The request body is too large.");
    case "encoding.unsupported":
    case "charset.unsupported":
      return errorBody("unsupported_media_type", "The request body uses an unsupported encoding.");
    default:
      return status === 413
        ? errorBody("payload_too_large", "The request body is too large.")
        : errorBody("bad_request", "The request could not be processed.");
  }
}

const requestLogger = (req: Request): Pick<Logger, "error"> | undefined =>
  (req as { log?: Pick<Logger, "error"> }).log;

/** The `Retry-After` for a 429 AppError: its `retryAfterSeconds` detail, the seconds left in the limit's window. */
function retryAfterOf429(error: AppError): string | undefined {
  const seconds = error.details?.retryAfterSeconds;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? String(Math.ceil(seconds))
    : undefined;
}

/**
 * Mount last. AppErrors keep their status and message, and Postgres errors the API names are mapped by `toAppError`;
 * anything else becomes a generic 500 so stack traces, SQL and internal messages never reach the client. Unexpected
 * errors are logged with the request id. Every 503 carries `Retry-After: 5`, and a 429 whose details hold
 * `retryAfterSeconds` carries that as its `Retry-After`.
 */
export const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  const known = error instanceof AppError ? error : toAppError(error);
  if (known) {
    // A deliberate 5xx (say, a dependency is down) is worth a log line with its cause; 501 is a planned answer.
    if (known.status >= 500 && known.status !== 501) requestLogger(req)?.error({ err: known }, known.message);
    // The API promises every 503 a Retry-After, whoever raised it, and every 429 the seconds left in its window, so a
    // route that throws its own 429 (a limit that counts only failures) gets the header too.
    if (known.status === 503) res.set("Retry-After", "5");
    const retryAfter = known.status === 429 ? retryAfterOf429(known) : undefined;
    if (retryAfter !== undefined) res.set("Retry-After", retryAfter);
    res.status(known.status).json(errorBody(known.code, known.message, known.details));
    return;
  }

  const status = clientErrorStatus(error);
  if (status !== undefined) {
    res.status(status).json(clientErrorBody(error, status));
    return;
  }

  const log = requestLogger(req);
  if (log) log.error({ err: error }, "unhandled error");
  else console.error("unhandled error", error);
  res.status(500).json(errorBody("internal_error", "Something went wrong on our side. Please try again."));
};
