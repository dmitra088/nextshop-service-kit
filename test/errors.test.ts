import type { Request } from "express";
import { describe, expect, it, vi } from "vitest";
import { AppError, errorHandler, notFoundHandler } from "../src/index.js";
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
