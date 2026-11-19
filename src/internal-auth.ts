import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler } from "express";
import type { Logger } from "pino";
import { errorBody } from "./errors.js";

export type InternalAuthOptions = {
  /**
   * `INTERNAL_API_TOKEN`, shared by the services that call each other. Without one of at least 32 characters, every
   * request is rejected.
   */
  token: string | undefined;
};

const MIN_TOKEN_LENGTH = 32;

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest();

const requestLogger = (req: Request) => (req as { log?: Pick<Logger, "warn"> }).log;

/**
 * Guards the `/internal/*` routes that only other services call: the request's `X-Internal-Token` must equal `token`.
 * The SHA-256 digests of the two are compared with `timingSafeEqual`. Digests always have the same length, so neither
 * a short-circuit on the first differing byte nor a length check can tell a caller how close its guess was.
 *
 * A missing or wrong token gets 401 `internal_unauthorized` and a warn line that says which, never the token itself.
 * It fails closed: with no token configured, or one shorter than 32 characters, every request is rejected.
 */
export function internalAuth({ token }: InternalAuthOptions): RequestHandler {
  const expected = typeof token === "string" && token.length >= MIN_TOKEN_LENGTH ? sha256(token) : undefined;

  return (req, res, next) => {
    const received = req.headers["x-internal-token"];
    const sent = typeof received === "string" && received !== "";
    if (expected && sent && timingSafeEqual(sha256(received), expected)) {
      next();
      return;
    }

    const reason = !expected ? "not_configured" : sent ? "invalid" : "missing";
    requestLogger(req)?.warn({ reason }, "internal request rejected");
    res.status(401).json(errorBody("internal_unauthorized", "Internal token missing or invalid."));
  };
}
