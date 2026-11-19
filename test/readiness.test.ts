import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import express, { type Router } from "express";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPool, notFoundHandler, readinessRouter } from "../src/index.js";
import { mockNext, mockRequest, mockResponse } from "./helpers.js";

const SERVICE = "catalog-service";
const SHA = "abc1234";

type Outcome = "answers" | "fails" | "hangs";

/**
 * A pg PoolClient stand-in whose `SELECT 1` answers, fails or hangs. Like pg's, a client destroyed with
 * `release(true)` ends the query it is running, which then fails with "Connection terminated". Like pg-pool's, it has
 * no 'error' listener while checked out, and gets the pool's own back when it is released.
 */
function fakeClient(outcome: Outcome) {
  const events = new EventEmitter();
  const poolListener = vi.fn<(error: Error) => void>();
  let terminate: ((error: Error) => void) | undefined;
  return Object.assign(events, {
    query: vi.fn((_text: string) => {
      if (outcome === "answers") return Promise.resolve({ rows: [{ "?column?": 1 }] });
      if (outcome === "fails") return Promise.reject(new Error("the database system is shutting down"));
      return new Promise((_resolve, reject) => {
        terminate = reject;
      });
    }),
    release: vi.fn((destroy?: Error | boolean) => {
      events.on("error", poolListener);
      if (destroy) terminate?.(new Error("Connection terminated"));
    }),
    /** The 'error' listener pg-pool puts back on a released client. */
    poolListener,
    /**
     * The connection dropping mid-query (Postgres killed, a reset socket), as pg reports it: the running query fails on
     * the next tick, and the client emits 'error' at once, which throws when nobody listens.
     */
    drop(error: Error) {
      const reject = terminate;
      terminate = undefined;
      process.nextTick(() => reject?.(error));
      events.emit("error", error);
    },
  });
}

type FakeClient = ReturnType<typeof fakeClient>;

/** A pool that hands out `client`, or whatever `connect` decides. */
function fakePool(connect: () => Promise<FakeClient>) {
  const pool = { connect: vi.fn(connect) };
  return { pool, asPool: pool as unknown as Pool };
}

/** Serves an app with the readiness router and the JSON 404, as a service mounts them, while `run` runs. */
async function serving(router: Router, run: (base: string) => Promise<void>) {
  const app = express();
  app.use(router);
  app.use(notFoundHandler);
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Runs one request through the router itself, so fake timers decide when the check gives up. */
function callRouter(router: Router) {
  const req = Object.assign(mockRequest({ method: "GET" }), { url: "/readyz" });
  const res = mockResponse();
  router(req, res, mockNext());
  return res;
}

/** Lets pending promise callbacks run, without moving the fake clock. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A Postgres wire message: the type byte, then the length (which counts itself) and the payload. */
function pgMessage(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "latin1");
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

/**
 * Just enough of a Postgres server for pg to connect (it lets everyone in), which cuts the connection as soon as the
 * first query arrives: with a FIN, as the socket of a Postgres that was killed closes, or with a reset.
 */
async function postgresThatDrops(cut: "end" | "reset") {
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let startingUp = true;
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (startingUp) {
        // The startup message has no type byte: its length, the protocol version, then the parameters.
        if (received.length < 4 || received.length < received.readInt32BE(0)) return;
        received = received.subarray(received.readInt32BE(0));
        startingUp = false;
        // AuthenticationOk, then ReadyForQuery (idle).
        socket.write(Buffer.concat([pgMessage("R", Buffer.alloc(4)), pgMessage("Z", Buffer.from("I"))]));
      }
      if (!startingUp && received.length > 0) {
        if (cut === "reset") socket.resetAndDestroy();
        else socket.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `postgres://readiness:unused@127.0.0.1:${(server.address() as AddressInfo).port}/readiness?sslmode=disable`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Runs `run`, and returns what was thrown and never caught meanwhile: in a service, each of those is a crash. */
async function uncaughtDuring(run: () => Promise<void>): Promise<unknown[]> {
  const uncaught: unknown[] = [];
  const record = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", record);
  try {
    await run();
  } finally {
    process.off("uncaughtException", record);
  }
  return uncaught;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("readinessRouter", () => {
  it("answers 200 with ok, service and sha and Cache-Control: no-store once SELECT 1 answers", async () => {
    const client = fakeClient("answers");
    const { pool, asPool } = fakePool(() => Promise.resolve(client));

    await serving(readinessRouter({ service: SERVICE, sha: SHA, pool: asPool }), async (base) => {
      const response = await fetch(`${base}/readyz`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("retry-after")).toBeNull();
      expect(await response.json()).toEqual({ ok: true, service: SERVICE, sha: SHA });
    });

    expect(pool.connect).toHaveBeenCalledOnce();
    expect(client.query).toHaveBeenCalledExactlyOnceWith("SELECT 1");
    // A healthy connection goes back to the pool, without the check's own 'error' listener: a pooled client would
    // collect one more of those with every poll.
    expect(client.release).toHaveBeenCalledExactlyOnceWith();
    expect(client.listeners("error")).toEqual([client.poolListener]);
  });

  it("answers 503 with ok false when the query rejects, and destroys that client", async () => {
    const client = fakeClient("fails");
    const { asPool } = fakePool(() => Promise.resolve(client));

    await serving(readinessRouter({ service: SERVICE, sha: SHA, pool: asPool }), async (base) => {
      const response = await fetch(`${base}/readyz`);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("retry-after")).toBe("5");
      expect(await response.json()).toEqual({ ok: false, service: SERVICE, sha: SHA });
    });

    expect(client.release).toHaveBeenCalledOnce();
    expect(client.release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it("answers 503 when the connection drops during the check, without leaving pg's 'error' event unheard", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = fakeClient("hangs");
    const { asPool } = fakePool(() => Promise.resolve(client));

    const res = callRouter(readinessRouter({ service: SERVICE, sha: SHA, pool: asPool }));
    await settle();
    expect(client.query).toHaveBeenCalledExactlyOnceWith("SELECT 1");

    // The client is checked out, so pg-pool's listener is off it: unheard, this 'error' would crash the service.
    const dropped = new Error("Connection terminated unexpectedly");
    expect(() => client.drop(dropped)).not.toThrow();
    await settle();

    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ ok: false, service: SERVICE, sha: SHA });
    expect(res.headerValues).toEqual({ "cache-control": "no-store", "retry-after": "5" });
    // Destroyed with the connection's error, and only once: the query's rejection comes after, and finds it answered.
    expect(client.release).toHaveBeenCalledExactlyOnceWith(dropped);
    expect(client.poolListener).not.toHaveBeenCalled();
    // The check's timer is cleared: past its deadline nothing is released again. (Not vi.getTimerCount(): that also
    // counts timers other code starts meanwhile, such as fetch's keep-alive from an earlier test, which flakes on Linux.)
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("leaves an 'error' from a connection it already destroyed to the pool", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = fakeClient("hangs");
    const { asPool } = fakePool(() => Promise.resolve(client));

    const res = callRouter(readinessRouter({ service: SERVICE, sha: SHA, pool: asPool }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(res.statusCode).toBe(503);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);

    // The timed-out check destroyed the client; a late socket error is the pool's to hear, and no second release.
    const late = new Error("read ECONNRESET");
    client.drop(late);
    await settle();
    expect(client.poolListener).toHaveBeenCalledExactlyOnceWith(late);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("answers 503 when no connection can be had", async () => {
    const { asPool } = fakePool(() => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")));

    await serving(readinessRouter({ service: SERVICE, sha: SHA, pool: asPool }), async (base) => {
      const response = await fetch(`${base}/readyz`);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ ok: false, service: SERVICE, sha: SHA });
    });
  });

  it("answers 503 when SELECT 1 takes longer than 2 s, and cuts the late query off", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = fakeClient("hangs");
    const { asPool } = fakePool(() => Promise.resolve(client));

    const res = callRouter(readinessRouter({ service: SERVICE, sha: SHA, pool: asPool }));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(client.query).toHaveBeenCalledExactlyOnceWith("SELECT 1");
    expect(res.body).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ ok: false, service: SERVICE, sha: SHA });
    expect(res.headerValues).toEqual({ "cache-control": "no-store", "retry-after": "5" });
    // Destroyed, which ends the query, so the hung check holds no pooled connection.
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);

    // The ended query fails late: handled (vitest fails the run on an unhandled rejection), and not released twice,
    // however long the clock runs on.
    await settle();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("returns a connection that arrives after the deadline to the pool, without querying on it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = fakeClient("answers");
    const { asPool } = fakePool(() => new Promise((resolve) => setTimeout(() => resolve(client), 2_500)));

    const res = callRouter(readinessRouter({ service: SERVICE, sha: SHA, pool: asPool, timeoutMs: 2_000 }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(res.statusCode).toBe(503);
    expect(client.release).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(client.query).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledExactlyOnceWith();
  });

  it("clears its timer when the database answers in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = fakeClient("answers");
    const { asPool } = fakePool(() => Promise.resolve(client));

    const res = callRouter(readinessRouter({ service: SERVICE, sha: SHA, pool: asPool, timeoutMs: 500 }));
    await settle();
    expect(res.body).toEqual({ ok: true, service: SERVICE, sha: SHA });
    // A timer still armed would destroy the pooled client at 500 ms (release(true)); it stays released once, plainly.
    await vi.advanceTimersByTimeAsync(500);
    expect(client.release).toHaveBeenCalledExactlyOnceWith();
  });

  it("answers GET /readyz only", async () => {
    const { pool, asPool } = fakePool(() => Promise.resolve(fakeClient("answers")));

    await serving(readinessRouter({ service: SERVICE, sha: SHA, pool: asPool }), async (base) => {
      expect((await fetch(`${base}/readyz`)).status).toBe(200);
      for (const path of ["/api/catalog/readyz", "/healthz", "/readyz/deep", "/"]) {
        const response = await fetch(`${base}${path}`);
        expect(response.status, path).toBe(404);
        expect(await response.json()).toEqual({ error: { code: "not_found", message: "Not found." } });
      }
      expect((await fetch(`${base}/readyz`, { method: "POST" })).status).toBe(404);
    });

    expect(pool.connect).toHaveBeenCalledOnce();
  });
});

describe("readinessRouter on a real pg pool", () => {
  it.each(["end", "reset"] as const)(
    "answers 503 when Postgres cuts the connection mid-check (%s), and nothing goes uncaught",
    async (cut) => {
      const postgres = await postgresThatDrops(cut);
      const pool = createPool(postgres.url, { logger: { error: vi.fn() } });
      try {
        const uncaught = await uncaughtDuring(() =>
          serving(readinessRouter({ service: SERVICE, sha: SHA, pool }), async (base) => {
            const response = await fetch(`${base}/readyz`);
            expect(response.status).toBe(503);
            expect(response.headers.get("retry-after")).toBe("5");
            expect(await response.json()).toEqual({ ok: false, service: SERVICE, sha: SHA });
          })
        );
        expect(uncaught).toEqual([]);
        // The broken connection was destroyed, not pooled.
        expect(pool.totalCount).toBe(0);
      } finally {
        await pool.end();
        await postgres.close();
      }
    }
  );
});
