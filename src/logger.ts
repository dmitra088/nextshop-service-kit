import { randomUUID } from "node:crypto";
import { pino, type DestinationStream, type Level, type LevelWithSilent, type Logger } from "pino";
import { pinoHttp, type HttpLogger } from "pino-http";
import { isDrizzleQueryError, isPgError, pgErrorOf } from "./errors.js";

export type { Logger } from "pino";

const LEVELS: readonly LevelWithSilent[] = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

const isLevel = (value: string | undefined): value is LevelWithSilent =>
  value !== undefined && (LEVELS as readonly string[]).includes(value);

export type CreateLoggerOptions = {
  /** Defaults to `LOG_LEVEL`, then `info`. */
  level?: string;
  /** Where the JSON lines go. Defaults to stdout; tests pass a stream that collects them. */
  destination?: DestinationStream;
};

type ErrorLike = Record<string, unknown> & { message: string };

// pino's own test for an error: anything with a string message.
const isErrorLike = (value: unknown): value is ErrorLike =>
  typeof value === "object" && value !== null && typeof (value as { message?: unknown }).message === "string";

// pino's `type`: the constructor's name ("DrizzleQueryError", "DatabaseError"), else `name`.
const typeOf = (error: ErrorLike): unknown =>
  typeof error.constructor === "function" ? error.constructor.name : error.name;

/** Whether a DrizzleQueryError or a pg error sits anywhere pino's serializer would look: causes, `errors`, fields. */
function reachesDatabaseError(error: ErrorLike, seen: Set<object>): boolean {
  if (seen.has(error)) return false;
  seen.add(error);
  if (isDrizzleQueryError(error) || isPgError(error)) return true;
  const nested: unknown[] = [error.cause];
  if (Array.isArray(error.errors)) nested.push(...(error.errors as unknown[]));
  for (const key in error) nested.push(error[key]);
  return nested.some((value) => isErrorLike(value) && reachesDatabaseError(value, seen));
}

/** One error of a chain that holds a database error. Causes are nested instead of joined into one message. */
function serializeNode(error: ErrorLike, seen: Set<object>): Record<string, unknown> {
  seen.add(error);
  const nested = (value: unknown) => (isErrorLike(value) && !seen.has(value) ? serializeNode(value, seen) : undefined);

  if (isDrizzleQueryError(error)) {
    const pg = pgErrorOf(error);
    return {
      type: typeOf(error),
      message: `Failed query: ${error.query}`,
      code: pg?.code,
      constraint: pg?.constraint,
      // A Postgres error underneath is summed up by its code and constraint: its message, detail and hint can quote
      // the row or the bound values ("Key (email)=(…) already exists."). Without a SQLSTATE the query never got an
      // answer (no connection, a dropped socket), and that error, which quotes no values, is the only clue to why.
      cause: pg ? undefined : nested(error.cause),
    };
  }

  const node: Record<string, unknown> = { type: typeOf(error), message: error.message, stack: error.stack };
  if (Array.isArray(error.errors)) {
    node.aggregateErrors = (error.errors as unknown[])
      .map((item) => (isErrorLike(item) ? nested(item) : item))
      .filter((item) => item !== undefined);
  }
  node.cause = nested(error.cause);
  const pgError = isPgError(error);
  for (const key in error) {
    if (node[key] !== undefined) continue;
    // Like a DrizzleQueryError's params, a pg error's detail and hint can quote the row or the bound values.
    if (pgError && (key === "detail" || key === "hint")) continue;
    const value = error[key];
    if (!isErrorLike(value)) node[key] = value;
    else if (key !== "cause") node[key] = nested(value);
  }
  return node;
}

/**
 * The `err` serializer: pino's standard one, unless a database error is involved. pino would join a
 * DrizzleQueryError's message, which ends with its params (emails, addresses, phone numbers), into the message and
 * stack of every error wrapping it, and copy `params` and pg's `detail` and `hint` as fields. So when a
 * DrizzleQueryError or a pg error is anywhere in the error, the chain is rebuilt with causes nested: a
 * DrizzleQueryError keeps its type, `Failed query: <sql>`, the SQLSTATE and the constraint; a pg error loses `detail`
 * and `hint`; every other error keeps its own type, message, stack and fields.
 */
function serializeError(value: unknown): unknown {
  // pino-http runs pino's standard serializer first and hands over the result; the original error is on its `raw`.
  const raw = !(value instanceof Error) && isErrorLike(value) && isErrorLike(value.raw) ? value.raw : undefined;
  const error = raw ?? value;
  if (isErrorLike(error) && reachesDatabaseError(error, new Set())) return serializeNode(error, new Set());
  return raw ? value : pino.stdSerializers.err(error as Error);
}

/**
 * Called without a message (`logger.error(err)`, `logger.error({ err })`), pino copies the error's message into the
 * line's `msg`, where no serializer reaches, and a DrizzleQueryError's message ends with its params. Returns the
 * message to log instead, when one is needed.
 */
function messageInPlaceOfError(args: readonly unknown[]): string | undefined {
  const [first, message] = args;
  if (message !== undefined) return undefined;
  const error =
    first instanceof Error
      ? first
      : typeof first === "object" && first !== null && (first as { msg?: unknown }).msg === undefined
        ? (first as { err?: unknown }).err
        : undefined;
  return isDrizzleQueryError(error) ? `Failed query: ${error.query}` : undefined;
}

/**
 * JSON logger for one service. Every line carries `service`, an ISO timestamp and a string level. Cookies,
 * authorization headers, the internal token and password fields are redacted wherever they show up, and errors are
 * logged without a failed query's bound values or Postgres' detail and hint.
 */
export function createLogger(service: string, options: CreateLoggerOptions = {}): Logger {
  const requested = options.level ?? process.env.LOG_LEVEL;
  return pino(
    {
      level: isLevel(requested) ? requested : "info",
      base: { service },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      serializers: { err: serializeError },
      hooks: {
        logMethod(args, method) {
          const message = messageInPlaceOfError(args);
          method.apply(this, message === undefined ? args : [args[0], message]);
        },
      },
      redact: {
        paths: [
          "req.headers.cookie",
          "req.headers.authorization",
          'req.headers["x-internal-token"]',
          'res.headers["set-cookie"]',
          "headers.cookie",
          "headers.authorization",
          'headers["x-internal-token"]',
          "password",
          "newPassword",
          "*.password",
          "*.newPassword",
        ],
        censor: "[redacted]",
      },
    },
    options.destination
  );
}

export type HttpLoggerOptions = {
  /**
   * Rewrites the logged path, for example to hide a token carried in a path segment. Query strings are never logged:
   * OAuth codes, reset tokens and search terms live there.
   */
  redactPath?: (path: string) => string;
  /** Requests that should not be logged at all. Defaults to health checks. */
  ignore?: (path: string) => boolean;
};

const pathOf = (url: string | undefined) => (url ?? "/").split("?", 1)[0] || "/";

/** Express rewrites `req.url` inside mounted routers; `originalUrl` keeps the path the client asked for. */
const requestPath = (req: { url?: string; originalUrl?: string }) => pathOf(req.originalUrl ?? req.url);

/**
 * `/healthz`, `/<anything>/healthz`, `/readyz` and Better Auth's `/api/auth/ok`: Docker and the gateway poll these
 * constantly (compose checks `/readyz` every 10 s).
 */
export const isHealthCheck = (path: string) =>
  path === "/healthz" || path.endsWith("/healthz") || path === "/readyz" || path === "/api/auth/ok";

const REQUEST_ID = /^[\w.-]{1,100}$/;

/**
 * Request logging middleware. It logs one line per finished request with method, path (no query string), status and
 * duration. Headers are not logged at all, so cookies and authorization never reach the logs. An incoming
 * `x-request-id` is reused when it looks sane; otherwise a UUID is generated. Either way it is echoed back.
 */
export function httpLogger(logger: Logger, options: HttpLoggerOptions = {}): HttpLogger {
  const redactPath = options.redactPath ?? ((path: string) => path);
  const ignore = options.ignore ?? isHealthCheck;

  return pinoHttp({
    logger,
    quietReqLogger: true,
    genReqId(req, res) {
      const incoming = req.headers["x-request-id"];
      const id = typeof incoming === "string" && REQUEST_ID.test(incoming) ? incoming : randomUUID();
      res.setHeader("x-request-id", id);
      return id;
    },
    autoLogging: { ignore: (req) => ignore(requestPath(req)) },
    customLogLevel(_req, res, error): Level {
      // 501 is a deliberate answer (a route that arrives in a later phase), not a fault.
      if (error || (res.statusCode >= 500 && res.statusCode !== 501)) return "error";
      return res.statusCode >= 400 ? "warn" : "info";
    },
    customSuccessMessage: (req, res, responseTime) =>
      `${req.method} ${redactPath(requestPath(req))} ${res.statusCode} ${Math.round(responseTime)}ms`,
    customErrorMessage: (req, res) => `${req.method} ${redactPath(requestPath(req))} ${res.statusCode} failed`,
    serializers: {
      req: (req: { id?: unknown; method?: string; url?: string }) => ({
        id: req.id,
        method: req.method,
        path: redactPath(pathOf(req.url)),
      }),
      res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
      // pino-http gives its child loggers (`req.log`, which errorHandler logs through) pino's standard err serializer
      // unless it is handed one, and that would bring back a DrizzleQueryError's params.
      err: serializeError,
    },
  });
}
