import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppError,
  createRateLimiter,
  errorHandler,
  rateLimit,
  type RateLimiter,
  type RateLimiterOptions,
} from "../src/index.js";
import { mockNext, mockRequest, mockResponse } from "./helpers.js";

const MINUTE = 60_000;
const RATE_LIMITED = "Too many attempts. Please try again later.";

const limiters: RateLimiter[] = [];

function limiter(options: RateLimiterOptions): RateLimiter {
  const created = createRateLimiter(options);
  limiters.push(created);
  return created;
}

/** Fake Date and the sweep's interval; the HTTP tests below keep real timers. */
const fakeClock = () => vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });

afterEach(() => {
  for (const created of limiters.splice(0)) created.close();
  // Spies first: one may wrap a fake timer function, which useRealTimers then replaces.
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("createRateLimiter", () => {
  it("limits the 11th hit of 10 per 15 minutes, with a positive retryAfterSeconds", () => {
    fakeClock();
    const perIp = limiter({ limit: 10, windowMs: 15 * MINUTE });

    for (let hit = 1; hit <= 10; hit += 1) {
      expect(perIp.hit("203.0.113.7"), `hit ${hit}`).toEqual({ limited: false, retryAfterSeconds: 0 });
    }
    expect(perIp.hit("203.0.113.7")).toEqual({ limited: true, retryAfterSeconds: 900 });
    vi.advanceTimersByTime(5 * MINUTE);
    expect(perIp.hit("203.0.113.7")).toEqual({ limited: true, retryAfterSeconds: 600 });
    vi.advanceTimersByTime(10 * MINUTE - 1);
    expect(perIp.hit("203.0.113.7")).toEqual({ limited: true, retryAfterSeconds: 1 });
    // Every key has its own window.
    expect(perIp.hit("198.51.100.4")).toEqual({ limited: false, retryAfterSeconds: 0 });
  });

  it("isLimited doesn't count: it says whether a hit now would be limited", () => {
    fakeClock();
    const perNumber = limiter({ limit: 5, windowMs: 15 * MINUTE });

    for (let check = 0; check < 100; check += 1) {
      expect(perNumber.isLimited("1002")).toEqual({ limited: false, retryAfterSeconds: 0 });
    }
    // A hundred checks later, all five hits still fit.
    for (let hit = 1; hit <= 5; hit += 1) expect(perNumber.hit("1002").limited, `hit ${hit}`).toBe(false);
    // Five counted: the next one would be over.
    expect(perNumber.isLimited("1002")).toEqual({ limited: true, retryAfterSeconds: 900 });
    expect(perNumber.isLimited("1003")).toEqual({ limited: false, retryAfterSeconds: 0 });
  });

  it("expires a key's window when it ends: fixed from the first hit, then a fresh one", () => {
    fakeClock();
    const twoPerMinute = limiter({ limit: 2, windowMs: MINUTE });
    // Off the sweep's beat (60 s, 120 s, …), so that only the window's own end can free the key.
    vi.advanceTimersByTime(10_000);

    twoPerMinute.hit("a"); // 10 s: the window ends at 70 s
    vi.advanceTimersByTime(50_000);
    twoPerMinute.hit("a");
    vi.advanceTimersByTime(5_000);
    // The window started at the first hit, so 5 s are left, not 55.
    expect(twoPerMinute.hit("a")).toEqual({ limited: true, retryAfterSeconds: 5 });

    vi.advanceTimersByTime(5_000); // 70 s; the next sweep is at 120 s
    expect(twoPerMinute.isLimited("a")).toEqual({ limited: false, retryAfterSeconds: 0 });
    expect(twoPerMinute.hit("a").limited).toBe(false);
    expect(twoPerMinute.hit("a").limited).toBe(false);
    expect(twoPerMinute.hit("a")).toEqual({ limited: true, retryAfterSeconds: 60 });
  });

  it("forgets a key on reset", () => {
    const once = limiter({ limit: 1, windowMs: MINUTE });
    once.hit("a");
    expect(once.hit("a").limited).toBe(true);
    once.reset("a");
    expect(once.isLimited("a").limited).toBe(false);
    expect(once.hit("a").limited).toBe(false);
  });

  it("never holds more than maxKeys keys (10 000 by default), evicting the oldest", () => {
    // With a limit of 1, a key the map still holds is limited: that is how the test sees what it holds.
    const byDefault = limiter({ limit: 1, windowMs: 15 * MINUTE });
    const keys = Array.from({ length: 10_050 }, (_, n) => `key-${n}`);
    for (const key of keys) byDefault.hit(key);
    const held = keys.filter((key) => byDefault.isLimited(key).limited);
    expect(held).toHaveLength(10_000);
    expect(held[0]).toBe("key-50");

    const three = limiter({ limit: 1, windowMs: 15 * MINUTE, maxKeys: 3 });
    for (const key of ["a", "b", "c"]) three.hit(key);
    // A key it already holds evicts nothing, and doesn't get any younger.
    three.hit("a");
    three.hit("d");
    expect(["a", "b", "c", "d"].filter((key) => three.isLimited(key).limited)).toEqual(["b", "c", "d"]);
  });

  it("sweeps expired windows every 60 s on an unref'd timer, until close()", () => {
    fakeClock();
    const scheduled = vi.spyOn(globalThis, "setInterval");
    const swept = limiter({ limit: 1, windowMs: 30_000 });
    expect(scheduled).toHaveBeenCalledOnce();
    expect(scheduled.mock.calls[0]?.[1]).toBe(60_000);
    expect((scheduled.mock.results[0]?.value as NodeJS.Timeout).hasRef()).toBe(false);

    swept.hit("early"); // ends at 30 s
    vi.advanceTimersByTime(40_000);
    swept.hit("late"); // ends at 70 s
    // The map is private; what it deletes shows what the sweep removed.
    const deleted = vi.spyOn(Map.prototype, "delete");
    const sweptKeys = () =>
      deleted.mock.calls.map(([key]) => key as unknown).filter((key) => key === "early" || key === "late");

    vi.advanceTimersByTime(20_000); // 60 s: the first sweep
    expect(sweptKeys()).toEqual(["early"]);
    vi.advanceTimersByTime(60_000); // 120 s
    expect(sweptKeys()).toEqual(["early", "late"]);

    expect(vi.getTimerCount()).toBe(1);
    swept.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("rateLimit", () => {
  it("answers 429 rate_limited with Retry-After and retryAfterSeconds once a key is over its limit", () => {
    fakeClock();
    const middleware = rateLimit(limiter({ limit: 2, windowMs: MINUTE }), (req) => req.ip ?? "");
    const from = (ip: string) => {
      const res = mockResponse();
      const next = mockNext();
      middleware(Object.assign(mockRequest({ method: "POST" }), { ip }), res, next);
      return { res, next };
    };

    for (let request = 1; request <= 2; request += 1) {
      const { res, next } = from("203.0.113.7");
      expect(next).toHaveBeenCalledExactlyOnceWith();
      expect(res.body).toBeUndefined();
    }
    const limited = from("203.0.113.7");
    expect(limited.next).not.toHaveBeenCalled();
    expect(limited.res.statusCode).toBe(429);
    expect(limited.res.headerValues).toEqual({ "retry-after": "60" });
    expect(limited.res.body).toEqual({ error: { code: "rate_limited", message: RATE_LIMITED, retryAfterSeconds: 60 } });

    expect(from("198.51.100.4").next).toHaveBeenCalledOnce();
  });

  it("covers POST /track's limits: every request per IP, and only failures per order number", async () => {
    const perIp = limiter({ limit: 10, windowMs: 15 * MINUTE });
    const perNumber = limiter({ limit: 5, windowMs: 15 * MINUTE });
    const app = express();
    // The test client is on loopback; X-Forwarded-For says which shopper it is, as Caddy's does.
    app.set("trust proxy", "loopback");
    app.post(
      "/api/orders/track",
      rateLimit(perIp, (req) => req.ip ?? ""),
      express.json(),
      (req, res) => {
        const { orderNumber, email } = req.body as { orderNumber: string; email: string };
        const blocked = perNumber.isLimited(orderNumber);
        if (blocked.limited) {
          throw new AppError(429, "rate_limited", RATE_LIMITED, {
            details: { retryAfterSeconds: blocked.retryAfterSeconds },
          });
        }
        if (orderNumber !== "1002" || email !== "priya@example.com") {
          perNumber.hit(orderNumber);
          throw new AppError(404, "not_found", "We couldn't find an order with that number and email.");
        }
        res.json({ orderNumber, status: "in-transit" });
      }
    );
    app.use(errorHandler);

    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/orders/track`;
      const track = (ip: string, body: string) =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": ip },
          body,
        });
      const lookup = (ip: string, orderNumber: string, email: string) =>
        track(ip, JSON.stringify({ orderNumber, email }));

      // A success isn't a failure: it counts toward the IP's limit only.
      expect((await lookup("198.51.100.1", "1002", "priya@example.com")).status).toBe(200);
      for (let miss = 1; miss <= 5; miss += 1) {
        expect((await lookup("198.51.100.1", "1002", "someone@example.com")).status, `miss ${miss}`).toBe(404);
      }
      // After 5 failures, even the right email gets 429 until the window ends.
      const blocked = await lookup("198.51.100.1", "1002", "priya@example.com");
      expect(blocked.status).toBe(429);
      const body = (await blocked.json()) as { error: { code: string; retryAfterSeconds: number } };
      expect(body.error.code).toBe("rate_limited");
      expect(body.error.retryAfterSeconds).toBeGreaterThan(0);
      expect(blocked.headers.get("retry-after")).toBe(String(body.error.retryAfterSeconds));
      // Another order number has its own count.
      expect((await lookup("198.51.100.2", "1003", "someone@example.com")).status).toBe(404);

      // The first IP has made 7 requests; the 11th is refused before its body is even parsed.
      for (let request = 8; request <= 10; request += 1) await lookup("198.51.100.1", "1004", "x@example.com");
      const eleventh = await track("198.51.100.1", "{not json");
      expect(eleventh.status).toBe(429);
      expect(Number(eleventh.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(await eleventh.json()).toMatchObject({ error: { code: "rate_limited", message: RATE_LIMITED } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
