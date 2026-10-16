import { randomUUID } from "node:crypto";
import { pino, type Level, type LevelWithSilent, type Logger } from "pino";
import { pinoHttp, type HttpLogger } from "pino-http";

export type { Logger } from "pino";

const LEVELS: readonly LevelWithSilent[] = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

const isLevel = (value: string | undefined): value is LevelWithSilent =>
  value !== undefined && (LEVELS as readonly string[]).includes(value);

export type CreateLoggerOptions = {
  /** Defaults to `LOG_LEVEL`, then `info`. */
  level?: string;
};

/**
 * JSON logger for one service. Every line carries `service`, an ISO timestamp and a string level. Cookies,
 * authorization headers and password fields are redacted wherever they show up.
 */
export function createLogger(service: string, options: CreateLoggerOptions = {}): Logger {
  const requested = options.level ?? process.env.LOG_LEVEL;
  return pino({
    level: isLevel(requested) ? requested : "info",
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: {
      paths: [
        "req.headers.cookie",
        "req.headers.authorization",
        'res.headers["set-cookie"]',
        "headers.cookie",
        "headers.authorization",
        "password",
        "newPassword",
        "*.password",
        "*.newPassword",
      ],
      censor: "[redacted]",
    },
  });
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

/** `/healthz`, `/<anything>/healthz` and Better Auth's `/api/auth/ok`: Docker and the gateway poll these constantly. */
export const isHealthCheck = (path: string) => path === "/healthz" || path.endsWith("/healthz") || path === "/api/auth/ok";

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
    },
  });
}
