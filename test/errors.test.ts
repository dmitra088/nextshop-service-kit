import type { Request } from "express";
import { describe, expect, it, vi } from "vitest";
import { AppError, errorHandler, notFoundHandler } from "../src/index.js";
import { failedQuery } from "./db-errors.js";
import { mockNext, mockRequest, mockResponse } from "./helpers.js";

function handle(error: unknown, req: Request = mockRequest()) {
  const res = mockResponse();
  const next = mockNext();
  errorHandler(error, req, res, next);
  return { res, next };
}

describe("errorHandler", () => {
  it("turns an AppError into its status and JSON body, details included", () => {
    const { res } = handle(new AppError(409, "out_of_stock", "That colour just sold out.", { details: { productId: "7" } }));
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: { code: "out_of_stock", message: "That colour just sold out.", productId: "7" } });
  });

  it("hides the internals of unexpected errors behind a generic 500 and logs them", () => {
    const log = { error: vi.fn() };
    const req = Object.assign(mockRequest(), { log }) as unknown as Request;
    const { res } = handle(new Error('relation "orders" does not exist at /srv/app/dist/db.js:12'), req);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: { code: "internal_error", message: expect.any(String) as string } });
    expect(JSON.stringify(res.body)).not.toContain("orders");
    expect(log.error).toHaveBeenCalledOnce();
  });

  it("logs a deliberate 503 with its cause, but not a planned 501", () => {
    const log = { error: vi.fn() };
    const req = Object.assign(mockRequest(), { log }) as unknown as Request;
    handle(new AppError(503, "catalog_unavailable", "Try again shortly.", { cause: new Error("ECONNREFUSED") }), req);
    expect(log.error).toHaveBeenCalledOnce();
    const { res } = handle(new AppError(501, "not_implemented", "Arrives in Phase 2."), req);
    expect(res.statusCode).toBe(501);
    expect(log.error).toHaveBeenCalledOnce();
  });

  it("does not leak thrown non-Error values either", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { res } = handle("SELECT * FROM secrets");
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("secrets");
    spy.mockRestore();
  });

  it("maps body-parser errors to friendly 4xx codes", () => {
    const parse = Object.assign(new SyntaxError("Unexpected token } in JSON at position 9"), {
      status: 400,
      type: "entity.parse.failed",
    });
    expect(handle(parse).res.body).toEqual({ error: { code: "invalid_json", message: expect.any(String) as string } });
    expect(handle(parse).res.statusCode).toBe(400);

    const tooLarge = Object.assign(new Error("request entity too large"), { status: 413, type: "entity.too.large" });
    expect(handle(tooLarge).res.statusCode).toBe(413);
    expect((handle(tooLarge).res.body as { error: { code: string } }).error.code).toBe("payload_too_large");
  });

  it("answers the Postgres errors the API names through toAppError, logging only the 5xx ones", () => {
    const log = { error: vi.fn() };
    const req = Object.assign(mockRequest(), { log }) as unknown as Request;

    const conflict = handle(failedQuery("23505"), req).res;
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toEqual({
      error: { code: "conflict", message: "That conflicts with something that already exists." },
    });
    const violation = handle(failedQuery("23514"), req).res;
    expect(violation.statusCode).toBe(422);
    expect(violation.body).toEqual({
      error: { code: "constraint_violation", message: "That change breaks a data rule." },
    });
    expect(log.error).not.toHaveBeenCalled();

    const deadlock = failedQuery("40P01");
    const busy = handle(deadlock, req).res;
    expect(busy.statusCode).toBe(503);
    expect(busy.body).toEqual({
      error: { code: "db_busy", message: "The database is busy. Please try again in a moment." },
    });
    expect(busy.headerValues["retry-after"]).toBe("5");
    expect(log.error).toHaveBeenCalledOnce();
    const [fields] = log.error.mock.calls[0] as [{ err: AppError }];
    expect(fields.err.code).toBe("db_busy");
    expect(fields.err.cause).toBe(deadlock);
  });

  it("keeps the generic 500 for a database error the API doesn't name", () => {
    const log = { error: vi.fn() };
    const req = Object.assign(mockRequest(), { log }) as unknown as Request;
    const { res } = handle(failedQuery("22P02"), req);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: { code: "internal_error", message: expect.any(String) as string } });
    expect(res.headerValues["retry-after"]).toBeUndefined();
    expect(log.error).toHaveBeenCalledOnce();
  });

  it("sends Retry-After: 5 with every 503, and with nothing else", () => {
    const busy = handle(new AppError(503, "busy", "We couldn't complete that just now. Please try again in a moment."));
    expect(busy.res.statusCode).toBe(503);
    expect(busy.res.headerValues["retry-after"]).toBe("5");
    expect(handle(failedQuery("57014")).res.headerValues["retry-after"]).toBe("5");

    expect(handle(new AppError(409, "out_of_stock", "That colour just sold out.")).res.headerValues).toEqual({});
    expect(handle(new AppError(501, "not_implemented", "Arrives in Phase 2.")).res.headerValues).toEqual({});
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(handle(new Error("boom")).res.headerValues).toEqual({});
    spy.mockRestore();
  });

  it("sends a 429's retryAfterSeconds as its Retry-After, as a route that throws its own limit needs", () => {
    const limited = handle(
      new AppError(429, "rate_limited", "Too many attempts. Please try again later.", {
        details: { retryAfterSeconds: 37 },
      })
    ).res;
    expect(limited.statusCode).toBe(429);
    expect(limited.headerValues).toEqual({ "retry-after": "37" });
    expect(limited.body).toEqual({
      error: { code: "rate_limited", message: "Too many attempts. Please try again later.", retryAfterSeconds: 37 },
    });

    // Without the seconds there is nothing to send.
    expect(handle(new AppError(429, "rate_limited", "Too many attempts.")).res.headerValues).toEqual({});
  });

  it("hands off to Express once headers are sent", () => {
    const res = mockResponse();
    res.headersSent = true;
    const next = mockNext();
    const error = new Error("late");
    errorHandler(error, mockRequest(), res, next);
    expect(next).toHaveBeenCalledWith(error);
  });
});

describe("notFoundHandler", () => {
  it("answers a JSON 404", () => {
    const res = mockResponse();
    notFoundHandler(mockRequest(), res, mockNext());
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: { code: "not_found", message: "Not found." } });
  });
});
