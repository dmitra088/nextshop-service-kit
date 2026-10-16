import express, { type Router } from "express";

export type HealthRouterOptions = {
  /** Reported as `service`, e.g. "catalog-service". */
  service: string;
  /** The deployed git SHA (`GIT_SHA`). The deploy workflow asserts it after every release. */
  sha: string;
  /** One path or several. Default `/healthz`. */
  path?: string | string[];
};

/** `GET <path>` → `{"ok":true,"service":"<service>","sha":"<sha>"}` with `Cache-Control: no-store`. */
export function healthRouter({ service, sha, path = "/healthz" }: HealthRouterOptions): Router {
  const router = express.Router();
  const body = { ok: true, service, sha };
  router.get(path, (_req, res) => {
    res.set("Cache-Control", "no-store").json(body);
  });
  return router;
}
