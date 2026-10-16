import { describe, expect, it } from "vitest";
import * as z from "zod";
import { validate, type ValidationSchemas } from "../src/index.js";
import { mockNext, mockRequest, mockResponse, type MockRequestInit } from "./helpers.js";

const schemas = {
  params: z.object({ id: z.string().regex(/^\d+$/) }),
  query: z.object({ page: z.coerce.number().int().min(1).default(1) }),
  body: z.object({ qty: z.number().int().min(1).max(10), colour: z.string().optional() }),
};

function run(init: MockRequestInit, custom: ValidationSchemas = schemas) {
  const req = mockRequest(init);
  const res = mockResponse();
  const next = mockNext();
  validate(custom)(req, res, next);
  return { req, res, next };
}

describe("validate", () => {
  it("replaces params, query and body with the parsed values", () => {
    const { req, next, res } = run({ params: { id: "42" }, query: { page: "3" }, body: { qty: 2 } });
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(200);
    expect(req.params).toEqual({ id: "42" });
    expect(req.query).toEqual({ page: 3 });
    expect(req.body).toEqual({ qty: 2 });
  });

  it("applies defaults", () => {
    const { req } = run({ params: { id: "1" }, query: {}, body: { qty: 1 } });
    expect(req.query).toEqual({ page: 1 });
  });

  it("strips unknown body keys (zod objects are not passthrough)", () => {
    const { req } = run({ params: { id: "1" }, body: { qty: 1, role: "admin" } });
    expect(req.body).toEqual({ qty: 1 });
  });

  it("works when Express makes req.query a getter", () => {
    const req = mockRequest({ params: { id: "1" }, body: { qty: 1 } });
    Object.defineProperty(req, "query", { get: () => ({ page: "5" }), configurable: true });
    validate(schemas)(req, mockResponse(), mockNext());
    expect(req.query).toEqual({ page: 5 });
  });

  it("answers 400 with every issue from every location", () => {
    const { res, next } = run({ params: { id: "abc" }, query: { page: "0" }, body: { qty: 11, colour: 3 } });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    const body = res.body as { error: { code: string; message: string; issues: { location: string; path: string }[] } };
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.message).toEqual(expect.any(String));
    expect(body.error.issues.map(({ location, path }) => `${location}:${path}`)).toEqual([
      "params:id",
      "query:page",
      "body:qty",
      "body:colour",
    ]);
  });

  it("reports a missing body at the location itself", () => {
    const { res } = run({ params: { id: "1" }, body: undefined });
    const body = res.body as { error: { issues: { location: string; path: string; message: string; code: string }[] } };
    expect(res.statusCode).toBe(400);
    expect(body.error.issues).toEqual([
      { location: "body", path: "", message: expect.any(String) as string, code: "invalid_type" },
    ]);
  });

  it("leaves locations without a schema alone", () => {
    const { req, next } = run({ body: { anything: true }, query: { q: "x" } }, { params: z.object({}) });
    expect(next).toHaveBeenCalledOnce();
    expect(req.body).toEqual({ anything: true });
    expect(req.query).toEqual({ q: "x" });
  });
});
