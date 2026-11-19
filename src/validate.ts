import type { Request, RequestHandler } from "express";
import type * as z from "zod";
import { errorBody } from "./errors.js";

export type ValidationSchemas = {
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
};

export type ValidationIssue = {
  /**
   * `validate()` itself only reports params, query and body. `"headers"` is for handlers that check a header themselves
   * (`Idempotency-Key`) and report it in the same shape through AppError details.
   */
  location: keyof ValidationSchemas | "headers";
  /** Dotted path inside that location, such as `items.0.qty`. Empty for the location itself. */
  path: string;
  message: string;
  code: string;
};

const LOCATIONS = ["params", "query", "body"] as const;

/**
 * Validates `req.params`, `req.query` and `req.body` with zod 4 schemas. On success the parsed values (with defaults
 * and coercions applied) replace the raw ones; on failure it answers 400 with every issue:
 *
 * `{ error: { code: "validation_failed", message, issues: [{ location, path, message, code }] } }`
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req, res, next) => {
    const issues: ValidationIssue[] = [];
    const parsed: Partial<Record<keyof ValidationSchemas, unknown>> = {};

    for (const location of LOCATIONS) {
      const schema = schemas[location];
      if (!schema) continue;
      const result = schema.safeParse(req[location]);
      if (result.success) {
        parsed[location] = result.data;
      } else {
        for (const issue of result.error.issues) {
          issues.push({ location, path: issue.path.map(String).join("."), message: issue.message, code: issue.code });
        }
      }
    }

    if (issues.length > 0) {
      res.status(400).json(errorBody("validation_failed", "Some fields are missing or invalid.", { issues }));
      return;
    }

    if ("params" in parsed) req.params = parsed.params as Request["params"];
    // Express 5 defines `req.query` as a getter, so plain assignment throws; shadow it on the instance instead.
    if ("query" in parsed) {
      Object.defineProperty(req, "query", { value: parsed.query, writable: true, enumerable: true, configurable: true });
    }
    if ("body" in parsed) req.body = parsed.body;
    next();
  };
}
