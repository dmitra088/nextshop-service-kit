import express, { type Router } from "express";
import type { Pool, PoolClient } from "pg";

export type ReadinessRouterOptions = {
  /** Reported as `service`, e.g. "catalog-service". */
  service: string;
  /** The deployed git SHA (`GIT_SHA`). */
  sha: string;
  /** The service's own pool. Readiness asks this database and nothing else, so one service's outage stays its own. */
  pool: Pool;
  /** Answer 503 when `SELECT 1` hasn't answered within this many milliseconds. Default 2000. */
  timeoutMs?: number;
};

/**
 * Whether the database answers `SELECT 1` within `timeoutMs`, asked on a client of its own so that a late check can be
 * cut off. On timeout the client is destroyed, which also ends its query: otherwise a hung database would keep one more
 * pooled connection busy with every poll. The late query's failure is expected and handled, so it never surfaces as an
 * unhandled rejection, and the client is released exactly once (pg-pool throws on a second release). A connection that
 * drops during the check is a failed check too, never a crash.
 */
function databaseAnswers(pool: Pool, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let client: PoolClient | undefined;
    let answered = false;

    const answer = (ok: boolean) => {
      answered = true;
      clearTimeout(timer);
      resolve(ok);
    };

    const timer = setTimeout(() => {
      answer(false);
      client?.release(true);
    }, timeoutMs);

    pool.connect().then(
      (connected) => {
        // A connection that arrives after the deadline is healthy, just late: back to the pool with it.
        if (answered) {
          connected.release();
          return;
        }
        client = connected;
        // pg-pool takes its own 'error' listener off a client while it is checked out, and pg emits 'error' on the
        // client when the connection drops mid-query (Postgres killed, a reset socket). With nobody listening, that
        // event would crash the service instead of answering 503. pg emits it before it fails the query, so the
        // check gives up here, and the query's rejection then finds it answered.
        const onError = (error: Error) => {
          if (answered) return; // the timer already destroyed this client
          connected.release(error);
          answer(false);
        };
        connected.once("error", onError);
        connected.query("SELECT 1").then(
          () => {
            if (answered) return; // the timer already destroyed this client
            // Back in the pool it gets pg-pool's listener again; ours would pile up on it, one more every poll.
            connected.removeListener("error", onError);
            connected.release();
            answer(true);
          },
          (error: unknown) => {
            if (answered) return; // the query the timer ended, or the connection onError already gave up on
            connected.removeListener("error", onError);
            // A failed check leaves the connection in doubt: destroy it rather than pool it.
            connected.release(error instanceof Error ? error : true);
            answer(false);
          }
        );
      },
      () => {
        if (!answered) answer(false);
      }
    );
  });
}

/**
 * `GET /readyz`: 200 `{"ok":true,"service","sha"}` once the service's own database answers `SELECT 1` within
 * `timeoutMs`, otherwise 503 with `"ok":false`. Both with `Cache-Control: no-store`; the 503 also carries
 * `Retry-After: 5`, as every 503 does. Docker's healthcheck polls it on `127.0.0.1`, so mount it at the app root,
 * never under `/api`, where the gateway would route it.
 */
export function readinessRouter({ service, sha, pool, timeoutMs = 2000 }: ReadinessRouterOptions): Router {
  const router = express.Router();
  router.get("/readyz", async (_req, res) => {
    const ok = await databaseAnswers(pool, timeoutMs);
    res.set("Cache-Control", "no-store");
    if (!ok) res.set("Retry-After", "5");
    res.status(ok ? 200 : 503).json({ ok, service, sha });
  });
  return router;
}
