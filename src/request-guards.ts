import type { Request, RequestHandler } from "express";
import { errorBody } from "./errors.js";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const isWriteMethod = (method: string) => WRITE_METHODS.has(method.toUpperCase());

const hasBody = (req: Request) => {
  const length = req.headers["content-length"];
  return req.headers["transfer-encoding"] !== undefined || (length !== undefined && length.trim() !== "0");
};

const isJsonType = (contentType: string) => {
  const type = (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
  return type === "application/json" || (type.startsWith("application/") && type.endsWith("+json"));
};

/**
 * The services speak JSON only. A POST/PUT/PATCH/DELETE whose body (or declared Content-Type) is anything else gets 415.
 * This also shuts out HTML form posts, which browsers send cross-site without a CORS preflight. A write with no body
 * and no Content-Type passes.
 */
export const requireJson: RequestHandler = (req, res, next) => {
  if (!isWriteMethod(req.method)) {
    next();
    return;
  }
  const contentType = req.headers["content-type"];
  const acceptable = contentType === undefined ? !hasBody(req) : isJsonType(contentType);
  if (acceptable) {
    next();
    return;
  }
  res
    .status(415)
    .json(errorBody("unsupported_media_type", "Send the request body as JSON (Content-Type: application/json)."));
};

/** The origin of an Origin or Referer header value; "null" for opaque origins; undefined if it can't be parsed. */
function originOf(value: string): string | undefined {
  if (value.trim() === "null") return "null";
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

/**
 * CSRF guard for writes. A POST/PUT/PATCH/DELETE must come from the gateway origin:
 *
 * - If the request has an `Origin` header (or, failing that, a `Referer`), its origin must equal
 *   `new URL(publicUrl).origin`. Anything else, including `Origin: null`, gets 403.
 * - With neither header, a request that carries a `Cookie` gets 403: browsers always say where a credentialed write
 *   comes from, so a missing origin plus ambient credentials is treated as forged. A request with no cookie and no
 *   origin (a server-to-server call) passes; it has no credentials to abuse, and `requireUser` still applies.
 */
export function requireSameOrigin(publicUrl: string): RequestHandler {
  const expected = new URL(publicUrl).origin;

  return (req, res, next) => {
    if (!isWriteMethod(req.method)) {
      next();
      return;
    }

    const origin = req.headers.origin;
    const referer = req.headers.referer;
    const claimed = origin !== undefined ? origin : referer;

    if (claimed === undefined) {
      if (req.headers.cookie === undefined) {
        next();
        return;
      }
    } else if (originOf(claimed) === expected) {
      next();
      return;
    }

    res.status(403).json(errorBody("bad_origin", "This request must come from the NextShop site."));
  };
}
