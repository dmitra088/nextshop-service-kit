import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Express } from "express";
import { pino } from "pino";
import { describe, expect, it, vi } from "vitest";
import { createLogger, errorHandler, httpLogger, isHealthCheck, toAppError } from "../src/index.js";
import {
  DrizzleQueryError,
  EMAIL,
  PARAMS,
  PG_ERRORS,
  PHONE,
  SQL,
  expectNoneOf,
  failedQuery,
  pgError,
  secretsOf,
} from "./db-errors.js";

type Entry = { msg?: string; err?: Record<string, unknown>; [key: string]: unknown };

/** A logger whose JSON lines are kept in memory, through the `destination` option. */
function captured(level = "info") {
  const lines: string[] = [];
  const logger = createLogger("catalog-service", {
    level,
    destination: {
      write: (line: string) => {
        lines.push(line);
      },
    },
  });
  return { logger, lines, entries: () => lines.map((line) => JSON.parse(line) as Entry) };
}

/** Serves `app` on a free port while `run` runs. */
async function serving(app: Express, run: (base: string) => Promise<void>) {
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("createLogger's err serializer", () => {
  it("logs a DrizzleQueryError as its type, Failed query: <sql>, SQLSTATE and constraint, never its params", () => {
    const { logger, lines, entries } = captured();
    logger.error({ err: failedQuery("23505") }, "insert failed");

    expect(entries()[0]?.err).toEqual({
      type: "DrizzleQueryError",
      message: `Failed query: ${SQL}`,
      code: "23505",
      constraint: "addresses_dedupe_unique",
    });
    expectNoneOf(lines[0]!, secretsOf("23505"));
  });

  it("keeps the params out of msg when the call passes no message", () => {
    const { logger, lines, entries } = captured();
    logger.error(failedQuery("23505"));
    logger.error({ err: failedQuery("23505") });

    expect(entries()).toHaveLength(2);
    for (const entry of entries()) {
      expect(entry.msg).toBe(`Failed query: ${SQL}`);
      expect(entry.err).toMatchObject({ type: "DrizzleQueryError", code: "23505" });
    }
    for (const line of lines) expectNoneOf(line, secretsOf("23505"));
  });

  it("does the same for a DrizzleQueryError nested as a cause", () => {
    const { logger, lines, entries } = captured();
    logger.error({ err: toAppError(failedQuery("40P01")) }, "database busy");
    logger.error({ err: new Error("placing the order failed", { cause: failedQuery("23514") }) }, "order failed");
    logger.error({ err: new AggregateError([failedQuery("23505")], "batch failed") }, "batch failed");

    const [busy, wrapped, aggregate] = entries();
    expect(busy?.err).toMatchObject({
      type: "AppError",
      message: "The database is busy. Please try again in a moment.",
      status: 503,
      code: "db_busy",
      cause: { type: "DrizzleQueryError", message: `Failed query: ${SQL}`, code: "40P01" },
    });
    expect(wrapped?.err).toMatchObject({
      type: "Error",
      message: "placing the order failed",
      cause: {
        type: "DrizzleQueryError",
        message: `Failed query: ${SQL}`,
        code: "23514",
        constraint: "addresses_phone_check",
      },
    });
    expect(aggregate?.err?.aggregateErrors).toEqual([
      {
        type: "DrizzleQueryError",
        message: `Failed query: ${SQL}`,
        code: "23505",
        constraint: "addresses_dedupe_unique",
      },
    ]);
    expectNoneOf(lines[0]!, secretsOf("40P01"));
    expectNoneOf(lines[1]!, secretsOf("23514"));
    expectNoneOf(lines[2]!, secretsOf("23505"));
  });

  it("keeps the reason a query never reached Postgres", () => {
    const { logger, lines, entries } = captured();
    const timedOut = new DrizzleQueryError(SQL, PARAMS, new Error("timeout exceeded when trying to connect"));
    logger.error({ err: timedOut }, "query failed");

    const { err } = entries()[0]!;
    expect(err).toMatchObject({
      type: "DrizzleQueryError",
      message: `Failed query: ${SQL}`,
      cause: { type: "Error", message: "timeout exceeded when trying to connect" },
    });
    expect(err).not.toHaveProperty("code");
    expectNoneOf(lines[0]!, [EMAIL, PHONE, "params:"]);
  });

  it("drops a bare pg error's detail and hint", () => {
    const { logger, lines, entries } = captured();
    logger.error({ err: pgError("40P01") }, "lock failed");
    logger.error({ err: pgError("23505") }, "insert failed");

    const [deadlock, duplicate] = entries();
    expect(deadlock?.err).toMatchObject({ type: "DatabaseError", message: "deadlock detected", code: "40P01" });
    expect(duplicate?.err).toMatchObject({ code: "23505", constraint: "addresses_dedupe_unique" });
    for (const entry of [deadlock, duplicate]) {
      expect(entry?.err).not.toHaveProperty("detail");
      expect(entry?.err).not.toHaveProperty("hint");
    }
    expectNoneOf(lines.join("\n"), [EMAIL, PHONE, PG_ERRORS["40P01"].detail!, PG_ERRORS["40P01"].hint!]);
  });

  it("keeps pino's standard serializer for every other error", () => {
    const { logger, entries } = captured();
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4001"), { code: "ECONNREFUSED" });
    const error = new Error("fetch failed", { cause: refused });
    logger.error({ err: error }, "catalog-service call failed");

    expect(entries()[0]?.err).toEqual(JSON.parse(JSON.stringify(pino.stdSerializers.err(error))));
    expect(entries()[0]?.err?.message).toBe("fetch failed: connect ECONNREFUSED 127.0.0.1:4001");
  });
});

describe("createLogger's redaction", () => {
  it("logs an x-internal-token header as [redacted]", () => {
    const token = "dev-only-internal-token-0123456789abcdef";
    const { logger, lines, entries } = captured();
    const req = { method: "PUT", headers: { "x-internal-token": token, accept: "application/json" } };
    logger.info({ req }, "reserving stock");
    logger.info({ headers: { "x-internal-token": token } }, "calling catalog-service");

    const [request, call] = entries() as [
      { req: { headers: Record<string, string> } },
      { headers: Record<string, string> },
    ];
    expect(request.req.headers).toEqual({ "x-internal-token": "[redacted]", accept: "application/json" });
    expect(call.headers).toEqual({ "x-internal-token": "[redacted]" });
    for (const line of lines) expect(line).not.toContain(token);
  });
});

describe("createLogger's options", () => {
  it("writes to the given destination at the given level, with service, ISO time and a string level", () => {
    const { logger, entries } = captured("warn");
    logger.info("not written");
    logger.warn("written");
    expect(entries()).toEqual([
      {
        level: "warn",
        time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) as string,
        service: "catalog-service",
        msg: "written",
      },
    ]);
  });
});

describe("httpLogger", () => {
  it("logs errors through req.log without a DrizzleQueryError's params", async () => {
    const { logger, lines, entries } = captured();
    const app = express();
    app.use(httpLogger(logger));
    app.get("/api/catalog/busy", (_req, _res, next) => next(failedQuery("40P01")));
    app.get("/api/catalog/broken", (_req, _res, next) => next(failedQuery("22P02")));
    app.get("/api/catalog/quiet", (req, res) => {
      req.log.error({ err: failedQuery("23505") });
      res.status(204).end();
    });
    app.use(errorHandler);

    await serving(app, async (base) => {
      const busy = await fetch(`${base}/api/catalog/busy`);
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("5");
      expect((await fetch(`${base}/api/catalog/broken`)).status).toBe(500);
      expect((await fetch(`${base}/api/catalog/quiet`)).status).toBe(204);
      // One completion line per request, written once each response has finished.
      await vi.waitFor(() => expect(entries().filter((entry) => "responseTime" in entry)).toHaveLength(3));
    });

    const logged = entries();
    const busyLine = logged.find((entry) => entry.msg === "The database is busy. Please try again in a moment.");
    expect(busyLine?.err).toMatchObject({
      code: "db_busy",
      cause: { type: "DrizzleQueryError", message: `Failed query: ${SQL}`, code: "40P01" },
    });
    expect(logged.find((entry) => entry.msg === "unhandled error")?.err).toEqual({
      type: "DrizzleQueryError",
      message: `Failed query: ${SQL}`,
      code: "22P02",
    });
    expect(logged.find((entry) => entry.err?.code === "23505")?.msg).toBe(`Failed query: ${SQL}`);
    for (const line of lines) {
      expectNoneOf(line, [...secretsOf("40P01"), ...secretsOf("22P02"), ...secretsOf("23505")]);
    }
  });

  it("leaves /readyz out of the logs, like the health checks", async () => {
    expect(isHealthCheck("/readyz")).toBe(true);
    expect(isHealthCheck("/api/catalog/products")).toBe(false);

    const { logger, lines } = captured();
    const app = express();
    app.use(httpLogger(logger));
    app.get(["/readyz", "/healthz", "/api/catalog/healthz"], (_req, res) => {
      res.json({ ok: true });
    });
    app.get("/api/catalog/products", (_req, res) => {
      res.json([]);
    });

    await serving(app, async (base) => {
      for (const path of ["/readyz", "/healthz", "/api/catalog/healthz", "/api/catalog/products"]) {
        expect((await fetch(`${base}${path}`)).status).toBe(200);
      }
      await vi.waitFor(() => expect(lines.some((line) => line.includes("/api/catalog/products"))).toBe(true));
    });
    expect(lines).toHaveLength(1);
  });
});
