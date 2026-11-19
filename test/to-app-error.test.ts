import type { Request } from "express";
import { describe, expect, it, vi } from "vitest";
import { AppError, errorHandler, pgErrorOf, toAppError } from "../src/index.js";
import {
  DrizzleQueryError,
  PARAMS,
  SQL,
  expectNoneOf,
  failedQuery,
  pgError,
  secretsOf,
  type Sqlstate,
} from "./db-errors.js";
import { mockNext, mockRequest, mockResponse } from "./helpers.js";

/** errorHandler's answer, with a request logger so a 5xx doesn't fall back to console.error. */
function respond(error: unknown) {
  const req = Object.assign(mockRequest(), { log: { error: vi.fn() } }) as unknown as Request;
  const res = mockResponse();
  errorHandler(error, req, res, mockNext());
  return res;
}

const MAPPED: [Sqlstate, number, string, string][] = [
  ["23505", 409, "conflict", "That conflicts with something that already exists."],
  ["23503", 422, "constraint_violation", "That change breaks a data rule."],
  ["23514", 422, "constraint_violation", "That change breaks a data rule."],
  ["40P01", 503, "db_busy", "The database is busy. Please try again in a moment."],
  ["40001", 503, "db_busy", "The database is busy. Please try again in a moment."],
  ["55P03", 503, "db_busy", "The database is busy. Please try again in a moment."],
  ["57014", 503, "db_busy", "The database is busy. Please try again in a moment."],
];

describe("pgErrorOf", () => {
  it("finds the SQLSTATE and constraint inside a DrizzleQueryError, and on a bare pg error", () => {
    expect(pgErrorOf(failedQuery("23505"))).toEqual({ code: "23505", constraint: "addresses_dedupe_unique" });
    expect(pgErrorOf(pgError("40P01"))).toEqual({ code: "40P01", constraint: undefined });
  });

  it("gives undefined for errors Postgres didn't raise", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
      code: "ECONNREFUSED",
      errno: -4078,
      syscall: "connect",
    });
    const brokenPipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -4047, syscall: "write" });
    const cases: unknown[] = [
      new Error("boom"),
      new AppError(409, "out_of_stock", "That colour just sold out."),
      brokenPipe,
      new DrizzleQueryError(SQL, PARAMS, refused),
      new DrizzleQueryError(SQL, PARAMS, new Error("timeout exceeded when trying to connect")),
      { code: "23505" },
      "23505",
      undefined,
    ];
    for (const error of cases) expect(pgErrorOf(error)).toBeUndefined();
  });
});

describe("toAppError", () => {
  it("maps a DrizzleQueryError whose cause.code is 23505 to 409 conflict, keeping it as the cause", () => {
    const error = failedQuery("23505");
    const mapped = toAppError(error);
    expect(mapped).toBeInstanceOf(AppError);
    expect(mapped).toMatchObject({ status: 409, code: "conflict" });
    expect(mapped?.cause).toBe(error);
  });

  it("maps foreign key (23503) and check (23514) violations to 422 constraint_violation", () => {
    expect(toAppError(failedQuery("23503"))).toMatchObject({ status: 422, code: "constraint_violation" });
    expect(toAppError(failedQuery("23514"))).toMatchObject({ status: 422, code: "constraint_violation" });
  });

  it.each(["40P01", "40001", "55P03", "57014"] as const)("maps %s to 503 db_busy", (code) => {
    expect(toAppError(failedQuery(code))).toMatchObject({ status: 503, code: "db_busy" });
  });

  it("lets a byConstraint entry win over the generic 409", () => {
    const error = failedQuery("23505", { constraint: "returns_one_open_per_item" });
    const alreadyReturned = new AppError(409, "already_returned", "A return is already open for this item.", {
      details: { orderItemId: "6f1c2a4e-0b7d-4c55-9a3e-2d8f1b6c7e90" },
    });
    const byConstraint = { returns_one_open_per_item: alreadyReturned };

    const mapped = toAppError(error, byConstraint);
    expect(mapped).toMatchObject({
      status: 409,
      code: "already_returned",
      message: "A return is already open for this item.",
      details: { orderItemId: "6f1c2a4e-0b7d-4c55-9a3e-2d8f1b6c7e90" },
    });
    expect(mapped?.cause).toBe(error);
    expect(alreadyReturned.cause).toBeUndefined();

    // Any other constraint, or one named like an Object.prototype member, still gets the generic answer.
    expect(toAppError(failedQuery("23505"), byConstraint)?.code).toBe("conflict");
    expect(toAppError(failedQuery("23505", { constraint: "constructor" }), byConstraint)?.code).toBe("conflict");
  });

  it("gives undefined for an unknown SQLSTATE, which errorHandler answers with a generic 500 internal_error", () => {
    const error = failedQuery("22P02");
    expect(toAppError(error)).toBeUndefined();

    const res = respond(error);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: { code: "internal_error", message: expect.any(String) as string } });
    expectNoneOf(JSON.stringify(res.body), [...secretsOf("22P02"), SQL, "Failed query"]);
  });

  it.each(MAPPED)("answers %s with %i %s and none of Postgres' text", (code, status, apiCode, message) => {
    const res = respond(failedQuery(code));
    expect(res.statusCode).toBe(status);
    expect(res.body).toEqual({ error: { code: apiCode, message } });
    expectNoneOf(JSON.stringify(res.body), [...secretsOf(code), SQL, "Failed query"]);
  });
});
