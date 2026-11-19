import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceUnavailableError, serviceClient, type ServiceClient } from "../src/index.js";

const TOKEN = "dev-only-internal-token-0123456789abcdef";
const ORDER_ID = "3f9d2c4e-1b7a-4e8f-9c2d-5a6b7c8d9e0f";
const LINES = [{ productId: "15", qty: 1, unitPriceCents: 1800 }];

type Call = { method: string; path: string; query: URLSearchParams; headers: IncomingHttpHeaders; body: string };

const calls: Call[] = [];
let server: Server;
let base = "";

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** catalog-service as order-service calls it, plus each way an answer can go wrong. */
function answer(call: Call, res: ServerResponse) {
  switch (call.path) {
    case "/api/catalog/products/batch":
      return json(res, 200, { items: [], missing: call.query.get("ids")?.split(",") ?? [] });
    case `/internal/stock/reservations/${ORDER_ID}`:
      return json(res, 200, { orderId: ORDER_ID, status: "reserved", lines: [{ productId: "15", qty: 1 }] });
    case `/internal/stock/reservations/${ORDER_ID}/release`:
      return json(res, 200, { orderId: ORDER_ID, status: "released", restocked: true });
    case "/out-of-stock":
      return json(res, 409, {
        error: {
          code: "out_of_stock",
          message: "Some items don't have enough stock.",
          lines: [{ productId: "15", available: 0 }],
        },
      });
    case "/no-content":
      return res.writeHead(204).end();
    case "/redirect":
      return res.writeHead(302, { location: "/api/catalog/products/batch" }).end();
    case "/bad-gateway":
      return res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway");
    case "/db-busy":
      return json(res, 503, {
        error: { code: "db_busy", message: "The database is busy. Please try again in a moment." },
      });
    case "/html":
      return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><p>Not the API</p>");
    case "/html-404":
      // A proxy's error page, say: a definite answer, just not in the envelope.
      return res.writeHead(404, { "content-type": "text/html" }).end("<!doctype html><p>Not found</p>");
    case "/text-400":
      return res.writeHead(400, { "content-type": "text/plain" }).end("Bad Request");
    case "/html-redirect":
      return res.writeHead(301, { location: "/elsewhere", "content-type": "text/html" }).end("<p>Moved</p>");
    case "/hang":
      return; // never answers
    case "/stall":
      // The headers and a first chunk, then nothing.
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"items":');
      return;
    default:
      return json(res, 404, { error: { code: "not_found", message: "Not found." } });
  }
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://stub");
      const call = {
        method: req.method ?? "",
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        body,
      };
      calls.push(call);
      answer(call, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  // The hanging answers would otherwise hold close() open.
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  calls.length = 0;
});

/** The rejection `promise` ends with, and how long it took to come. */
async function failure(promise: Promise<unknown>): Promise<{ error: unknown; elapsed: number }> {
  const started = performance.now();
  try {
    await promise;
  } catch (error) {
    return { error, elapsed: performance.now() - started };
  }
  throw new Error("expected the call to fail");
}

/** A local port nothing listens on: take an ephemeral one, then let it go. */
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const catalog = (): ServiceClient => serviceClient({ baseUrl: base, internalToken: TOKEN });

describe("serviceClient", () => {
  it("makes order-service's three calls: a GET with a query string, a PUT with JSON and a bodyless POST", async () => {
    const client = catalog();

    expect(await client.request("/api/catalog/products/batch", { query: { ids: "15,999,1" } })).toEqual({
      status: 200,
      body: { items: [], missing: ["15", "999", "1"] },
    });
    const reserve = `/internal/stock/reservations/${ORDER_ID}`;
    expect(await client.request(reserve, { method: "PUT", json: { lines: LINES }, timeoutMs: 5000 })).toEqual({
      status: 200,
      body: { orderId: ORDER_ID, status: "reserved", lines: [{ productId: "15", qty: 1 }] },
    });
    expect(await client.request(`${reserve}/release`, { method: "POST", timeoutMs: 5000 })).toEqual({
      status: 200,
      body: { orderId: ORDER_ID, status: "released", restocked: true },
    });

    const [batch, reserved, released] = calls;
    expect(batch).toMatchObject({ method: "GET", path: "/api/catalog/products/batch", body: "" });
    expect(batch?.query.get("ids")).toBe("15,999,1");
    expect(batch?.headers.accept).toBe("application/json");
    expect(reserved).toMatchObject({ method: "PUT", path: reserve });
    expect(reserved?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(reserved?.body ?? "")).toEqual({ lines: LINES });
    // No body and no Content-Type: requireJson lets a bodyless write through.
    expect(released).toMatchObject({ method: "POST", path: `${reserve}/release`, body: "" });
    expect(released?.headers["content-type"]).toBeUndefined();
  });

  it("sends X-Internal-Token to /internal/* paths only, judged on the path the URL resolves to", async () => {
    const client = catalog();
    const paths = [
      "/internal/stock/reservations/1",
      "/api/../internal/stock/reservations/2",
      "/api/catalog/products/batch",
      "/api/catalog/internal/stock",
      "/internalstock",
      "/internal",
      "/internal/../api/catalog/products/batch",
    ];
    for (const path of paths) await client.request(path);
    // Without a token configured, it has none to send.
    await serviceClient({ baseUrl: base }).request("/internal/stock/reservations/3");

    expect(calls.map((call) => [call.path, call.headers["x-internal-token"]])).toEqual([
      ["/internal/stock/reservations/1", TOKEN],
      ["/internal/stock/reservations/2", TOKEN],
      ["/api/catalog/products/batch", undefined],
      ["/api/catalog/internal/stock", undefined],
      ["/internalstock", undefined],
      ["/internal", undefined],
      ["/api/catalog/products/batch", undefined],
      ["/internal/stock/reservations/3", undefined],
    ]);
  });

  it("never sends a Cookie, nor an Origin that requireSameOrigin would refuse", async () => {
    const client = catalog();
    await client.request("/api/catalog/products/batch", { query: { ids: "1" }, requestId: "req-1" });
    await client.request(`/internal/stock/reservations/${ORDER_ID}`, { method: "PUT", json: { lines: LINES } });
    await client.request(`/internal/stock/reservations/${ORDER_ID}/release`, { method: "POST" });
    await client.request("/out-of-stock", { method: "PATCH", json: {} });
    await client.request("/no-content", { method: "DELETE" });

    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.headers.cookie).toBeUndefined();
      expect(call.headers.origin).toBeUndefined();
    }
  });

  it("forwards the caller's request id as X-Request-Id", async () => {
    const client = catalog();
    await client.request("/api/catalog/products/batch", { requestId: "7b0c1e2a-3d4f-4a5b-8c6d-7e8f9a0b1c2d" });
    await client.request(`/internal/stock/reservations/${ORDER_ID}/release`, { method: "POST", requestId: "req-42" });
    await client.request("/api/catalog/products/batch");

    expect(calls.map((call) => call.headers["x-request-id"])).toEqual([
      "7b0c1e2a-3d4f-4a5b-8c6d-7e8f9a0b1c2d",
      "req-42",
      undefined,
    ]);
  });

  it("resolves a 409 with its status and body, like any 2xx to 4xx answer, and follows no redirect", async () => {
    const client = catalog();
    expect(await client.request("/out-of-stock", { method: "PUT", json: { lines: LINES } })).toEqual({
      status: 409,
      body: {
        error: {
          code: "out_of_stock",
          message: "Some items don't have enough stock.",
          lines: [{ productId: "15", available: 0 }],
        },
      },
    });
    expect(await client.request("/nowhere")).toEqual({
      status: 404,
      body: { error: { code: "not_found", message: "Not found." } },
    });
    expect(await client.request("/no-content", { method: "DELETE" })).toEqual({ status: 204, body: undefined });

    calls.length = 0;
    expect(await client.request("/redirect")).toEqual({ status: 302, body: undefined });
    expect(calls.map((call) => call.path)).toEqual(["/redirect"]);
  });

  it("resolves a 3xx or 4xx whose body isn't JSON without a body: its status is the answer", async () => {
    const client = catalog();
    expect(await client.request("/html-404")).toEqual({ status: 404, body: undefined });
    expect(await client.request("/text-400", { method: "POST", json: {} })).toEqual({ status: 400, body: undefined });
    expect(await client.request("/html-redirect")).toEqual({ status: 301, body: undefined });
  });

  it("throws ServiceUnavailableError on a 502, and keeps a 5xx envelope's code", async () => {
    const client = catalog();

    const { error } = await failure(client.request("/bad-gateway", { query: { secret: "not-in-messages" } }));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(error).toMatchObject({
      name: "ServiceUnavailableError",
      message: `GET ${base}/bad-gateway answered 502`,
      status: 502,
      code: undefined,
    });

    const busy = await failure(client.request("/db-busy", { method: "POST" }));
    expect(busy.error).toMatchObject({ message: `POST ${base}/db-busy answered 503`, status: 503, code: "db_busy" });
  });

  it("throws ServiceUnavailableError on a hang past the call's timeout, or the client's", async () => {
    // The client's default is 3 s; this call allows 200 ms.
    const perCall = await failure(catalog().request("/hang", { timeoutMs: 200 }));
    expect(perCall.error).toBeInstanceOf(ServiceUnavailableError);
    expect(perCall.error).toMatchObject({ message: `GET ${base}/hang timed out after 200 ms`, status: undefined });
    expect((perCall.error as Error).cause).toMatchObject({ name: "TimeoutError" });
    expect(perCall.elapsed).toBeGreaterThanOrEqual(190);
    expect(perCall.elapsed).toBeLessThan(2_000);

    const perClient = await failure(serviceClient({ baseUrl: base, timeoutMs: 200 }).request("/hang"));
    expect(perClient.error).toMatchObject({ message: `GET ${base}/hang timed out after 200 ms` });
    expect(perClient.elapsed).toBeLessThan(2_000);

    // The headers arrived, the body never finished: the timeout covers reading it too.
    const stalled = await failure(catalog().request("/stall", { timeoutMs: 200 }));
    expect(stalled.error).toMatchObject({ message: `GET ${base}/stall timed out after 200 ms` });
    expect(stalled.elapsed).toBeLessThan(2_000);
  });

  it("gives up after 3 s by default", { timeout: 15_000 }, async () => {
    const { error, elapsed } = await failure(catalog().request("/hang"));
    expect(error).toMatchObject({ message: `GET ${base}/hang timed out after 3000 ms` });
    expect(elapsed).toBeGreaterThanOrEqual(2_900);
    expect(elapsed).toBeLessThan(3_000 + 5_000);
  });

  it("throws ServiceUnavailableError when the service is unreachable or its 2xx answer isn't JSON", async () => {
    const unreachable = serviceClient({ baseUrl: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 5_000 });
    const refused = await failure(unreachable.request("/api/catalog/products/batch"));
    expect(refused.error).toBeInstanceOf(ServiceUnavailableError);
    expect((refused.error as Error).message).toMatch(
      /^GET http:\/\/127\.0\.0\.1:\d+\/api\/catalog\/products\/batch failed$/
    );
    expect((refused.error as Error).cause).toBeInstanceOf(TypeError);

    const html = await failure(catalog().request("/html"));
    expect(html.error).toBeInstanceOf(ServiceUnavailableError);
    expect(html.error).toMatchObject({
      message: `GET ${base}/html answered 200 with a body that isn't JSON`,
      status: 200,
    });
  });

  it("calls the injected fetch, with redirect: manual and a timeout signal", async () => {
    const spy = vi.fn<typeof fetch>((input, init) => fetch(input, init));
    const client = serviceClient({ baseUrl: base, internalToken: TOKEN, fetch: spy });

    await client.request("/api/catalog/products/batch", { query: { ids: "1" } });

    expect(spy).toHaveBeenCalledOnce();
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBeInstanceOf(URL);
    expect((url as URL).href).toBe(`${base}/api/catalog/products/batch?ids=1`);
    expect(init).toMatchObject({ method: "GET", redirect: "manual", body: undefined });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("refuses a path that would leave the base URL's origin, before any request", async () => {
    const spy = vi.fn<typeof fetch>();
    const client = serviceClient({ baseUrl: base, internalToken: TOKEN, fetch: spy });
    const elsewhere = [
      "//evil.example/internal/stock/reservations/1",
      "http://evil.example/internal/x",
      `https:${base.slice(5)}/x`,
    ];

    for (const path of elsewhere) {
      await expect(client.request(path)).rejects.toThrow(TypeError);
    }
    expect(spy).not.toHaveBeenCalled();
  });
});
