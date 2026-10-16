import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { healthRouter } from "../src/index.js";

describe("healthRouter", () => {
  const app = express();
  app.use(healthRouter({ service: "catalog-service", sha: "abc1234", path: ["/healthz", "/api/catalog/healthz"] }));
  let server: ReturnType<typeof app.listen>;
  let base = "";

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("serves { ok, service, sha } on every path with no-store", async () => {
    for (const path of ["/healthz", "/api/catalog/healthz"]) {
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ ok: true, service: "catalog-service", sha: "abc1234" });
    }
  });
});
