import { describe, expect, expectTypeOf, it } from "vitest";
import * as z from "zod";
import { pageQuery, paginate, validate, type Page } from "../src/index.js";
import { mockNext, mockRequest, mockResponse } from "./helpers.js";

describe("pageQuery", () => {
  it("defaults to page 1 of 12, and coerces the query strings", () => {
    const query = z.strictObject(pageQuery(48));
    expect(query.parse({})).toEqual({ page: 1, pageSize: 12 });
    expect(query.parse({ page: "3", pageSize: "48" })).toEqual({ page: 3, pageSize: 48 });
  });

  it("caps pageSize at maxPageSize: 49 fails pageQuery(48), 200 passes pageQuery(200)", () => {
    expect(z.strictObject(pageQuery(48)).safeParse({ pageSize: "49" }).success).toBe(false);
    expect(z.strictObject(pageQuery(200)).parse({ pageSize: "200" })).toEqual({ page: 1, pageSize: 200 });
    expect(z.strictObject(pageQuery(200)).safeParse({ pageSize: "201" }).success).toBe(false);
  });

  it("refuses anything that isn't a positive integer", () => {
    const query = z.strictObject(pageQuery(48));
    for (const value of ["0", "-1", "1.5", "abc", "", ["1", "2"]]) {
      expect(query.safeParse({ page: value }).success, `page ${JSON.stringify(value)}`).toBe(false);
      expect(query.safeParse({ pageSize: value }).success, `pageSize ${JSON.stringify(value)}`).toBe(false);
    }
  });

  it("is a 400 validation_failed through validate(), next to the route's own fields", () => {
    const schemas = { query: z.strictObject({ ...pageQuery(48), q: z.string().max(100).optional() }) };

    const req = mockRequest({ query: { q: "lamp", page: "2" } });
    const next = mockNext();
    validate(schemas)(req, mockResponse(), next);
    expect(next).toHaveBeenCalledOnce();
    expect(req.query).toEqual({ q: "lamp", page: 2, pageSize: 12 });

    const res = mockResponse();
    validate(schemas)(mockRequest({ query: { pageSize: "49" } }), res, mockNext());
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({
      error: { code: "validation_failed", issues: [{ location: "query", path: "pageSize", code: "too_big" }] },
    });
  });
});

describe("paginate", () => {
  it("gives the page's OFFSET and LIMIT", () => {
    expect(paginate({ total: 100, page: 2, pageSize: 12 })).toEqual({ page: 2, pageCount: 9, offset: 12, limit: 12 });
    expect(paginate({ total: 24, page: 1, pageSize: 12 })).toEqual({ page: 1, pageCount: 2, offset: 0, limit: 12 });
  });

  it("clamps a page past the end to the last one: page 99 of 3 is page 3", () => {
    expect(paginate({ total: 25, page: 99, pageSize: 12 })).toEqual({ page: 3, pageCount: 3, offset: 24, limit: 12 });
  });

  it("gives zero rows one empty page", () => {
    expect(paginate({ total: 0, page: 1, pageSize: 12 })).toEqual({ page: 1, pageCount: 1, offset: 0, limit: 12 });
    expect(paginate({ total: 0, page: 7, pageSize: 48 })).toEqual({ page: 1, pageCount: 1, offset: 0, limit: 48 });
  });

  it("types a page as { items, total, page, pageCount }", () => {
    expectTypeOf<Page<{ id: string }>>().toEqualTypeOf<{
      items: { id: string }[];
      total: number;
      page: number;
      pageCount: number;
    }>();
    const { page, pageCount } = paginate({ total: 0, page: 1, pageSize: 12 });
    const empty: Page<string> = { items: [], total: 0, page, pageCount };
    expect(empty).toEqual({ items: [], total: 0, page: 1, pageCount: 1 });
  });
});
