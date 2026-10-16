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

/**
 * Mount last. Known errors keep their status and message; anything unexpected becomes a generic 500 so stack traces,
 * SQL and internal messages never reach the client. Unexpected errors are logged with the request id.
 */
export const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof AppError) {
    // A deliberate 5xx (say, a dependency is down) is worth a log line with its cause; 501 is a planned answer.
    if (error.status >= 500 && error.status !== 501) requestLogger(req)?.error({ err: error }, error.message);
    res.status(error.status).json(errorBody(error.code, error.message, error.details));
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
