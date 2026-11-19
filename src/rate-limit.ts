import type { Request, RequestHandler } from "express";
import { errorBody } from "./errors.js";

export type RateLimiterOptions = {
  /** Hits allowed per key in one window. */
  limit: number;
  /** The window's length. Each key's window starts at its first hit; the next hit after it ends starts a new one. */
  windowMs: number;
  /** The most keys held at once. A new key arriving when the map is full evicts the oldest. Default 10 000. */
  maxKeys?: number;
};

/** `retryAfterSeconds` is the whole seconds left in the key's window when it's limited, and 0 when it isn't. */
export type RateLimitResult = { limited: boolean; retryAfterSeconds: number };

export type RateLimiter = {
  /** Counts a hit for `key`. Limited once the window has seen more than `limit` hits, this one included. */
  hit(key: string): RateLimitResult;
  /**
   * Whether a hit now would be limited (the window already holds `limit` hits), without counting one. For limits that
   * count only some requests: check first, and `hit` only when the request turns out to count, such as a failure.
   */
  isLimited(key: string): RateLimitResult;
  /** Forgets `key`'s window. */
  reset(key: string): void;
  /** Stops the sweep timer. Expired windows are still ignored when their key comes back. */
  close(): void;
};

const SWEEP_INTERVAL_MS = 60_000;

/** The default message of a 429 `rate_limited`. */
const RATE_LIMITED_MESSAGE = "Too many attempts. Please try again later.";

type Window = { hits: number; endsAt: number };

/**
 * An in-memory, fixed-window limiter for one process: a `Map` from key to its current window. The map is capped at
 * `maxKeys`, evicting the oldest key when full (keys are kept in the order their windows started, so that is also the
 * window that ends first), and an unref'd timer sweeps out expired windows every 60 s, so neither a flood of distinct
 * keys nor a long quiet spell grows it without bound.
 */
export function createRateLimiter({ limit, windowMs, maxKeys = 10_000 }: RateLimiterOptions): RateLimiter {
  const windows = new Map<string, Window>();

  /** `key`'s window, unless it has ended; an ended one is dropped. */
  const current = (key: string, now: number): Window | undefined => {
    const window = windows.get(key);
    if (window && window.endsAt <= now) {
      windows.delete(key);
      return undefined;
    }
    return window;
  };

  const result = (limited: boolean, window: Window | undefined, now: number): RateLimitResult => ({
    limited,
    // At least 1: a limited caller is never told to retry right away.
    retryAfterSeconds: limited && window ? Math.max(1, Math.ceil((window.endsAt - now) / 1000)) : 0,
  });

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, window] of windows) if (window.endsAt <= now) windows.delete(key);
  }, SWEEP_INTERVAL_MS);
  // The limiter must never be what keeps a process alive (tests, or a service shutting down).
  sweep.unref();

  return {
    hit(key) {
      const now = Date.now();
      let window = current(key, now);
      if (!window) {
        // Insertion order is age order: the first key is the oldest.
        if (windows.size >= maxKeys) {
          const oldest = windows.keys().next();
          if (!oldest.done) windows.delete(oldest.value);
        }
        window = { hits: 0, endsAt: now + windowMs };
        windows.set(key, window);
      }
      window.hits += 1;
      return result(window.hits > limit, window, now);
    },
    isLimited(key) {
      const now = Date.now();
      const window = current(key, now);
      return result(window !== undefined && window.hits >= limit, window, now);
    },
    reset(key) {
      windows.delete(key);
    },
    close() {
      clearInterval(sweep);
    },
  };
}

/**
 * Express adapter for a limit on every request: counts a hit for `keyOf(req)` (say `req.ip`, with `trust proxy` set)
 * and, once the key is over its limit, answers 429 `rate_limited` with `Retry-After` and `retryAfterSeconds`, the
 * seconds left in its window.
 */
export function rateLimit(limiter: Pick<RateLimiter, "hit">, keyOf: (req: Request) => string): RequestHandler {
  return (req, res, next) => {
    const { limited, retryAfterSeconds } = limiter.hit(keyOf(req));
    if (!limited) {
      next();
      return;
    }
    res
      .status(429)
      .set("Retry-After", String(retryAfterSeconds))
      .json(errorBody("rate_limited", RATE_LIMITED_MESSAGE, { retryAfterSeconds }));
  };
}
