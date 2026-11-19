import { createHash, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, httpLogger, internalAuth } from "../src/index.js";
import { mockNext, mockRequest, mockResponse } from "./helpers.js";

// Wrapped, not replaced: the comparison stays real, and the test can see what it was given.
vi.mock(import("node:crypto"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

// 40 characters, like the development fallback the services share.
const TOKEN = "dev-only-internal-token-0123456789abcdef";
const SAME_LENGTH = `${TOKEN.slice(0, -1)}0`;
const WRONG = [SAME_LENGTH, `${TOKEN}0`, TOKEN.slice(0, 12), "x"];

const UNAUTHORIZED = { error: { code: "internal_unauthorized", message: "Internal token missing or invalid." } };

/** Runs the guard on one request, with a request logger like httpLogger's. */
function run(token: string | undefined, sent?: string) {
  const warn = vi.fn();
  const headers: Record<string, string> = sent === undefined ? {} : { "x-internal-token": sent };
  const req = Object.assign(mockRequest({ method: "PUT", headers }), { log: { warn } }) as unknown as Request;
  const res = mockResponse();
  const next = mockNext();
  internalAuth({ token })(req, res, next);
  return { res, next, warn };
}

function expectRejected({ res, next }: ReturnType<typeof run>) {
  expect(next).not.toHaveBeenCalled();
  expect(res.statusCode).toBe(401);
  expect(res.body).toEqual(UNAUTHORIZED);
}

afterEach(() => {
  vi.mocked(timingSafeEqual).mockClear();
});

describe("internalAuth", () => {
  it("calls next() for the right token", () => {
    const { res, next, warn } = run(TOKEN, TOKEN);
    expect(next).toHaveBeenCalledExactlyOnceWith();
    expect(res.body).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("answers 401 internal_unauthorized to a missing header and logs why at warn, without the token", () => {
    for (const sent of [undefined, ""]) {
      const result = run(TOKEN, sent);
      expectRejected(result);
      expect(result.warn).toHaveBeenCalledExactlyOnceWith({ reason: "missing" }, "internal request rejected");
    }
  });

  it("answers 401 to a wrong token of the same length and to ones of other lengths, logging neither token", () => {
    for (const sent of WRONG) {
      const result = run(TOKEN, sent);
      expectRejected(result);
      expect(result.warn).toHaveBeenCalledExactlyOnceWith({ reason: "invalid" }, "internal request rejected");
      const logged = JSON.stringify(result.warn.mock.calls);
      // "x" would match plenty of innocent text; the other wrong tokens are long enough to look for.
      for (const secret of [TOKEN, sent].filter((value) => value.length > 1)) expect(logged).not.toContain(secret);
    }
  });

  it("compares the SHA-256 digests, 32 bytes each whatever was sent, with timingSafeEqual", () => {
    const expected = createHash("sha256").update(TOKEN).digest();
    for (const sent of [TOKEN, ...WRONG]) {
      vi.mocked(timingSafeEqual).mockClear();
      run(TOKEN, sent);
      expect(timingSafeEqual).toHaveBeenCalledOnce();
      const [received, configured] = vi.mocked(timingSafeEqual).mock.calls[0] as [Buffer, Buffer];
      expect(received).toEqual(createHash("sha256").update(sent).digest());
      expect(configured).toEqual(expected);
      expect([received.length, configured.length]).toEqual([32, 32]);
    }
  });

  it("fails closed: with no token configured, or one under 32 characters, every request gets 401", () => {
    const short = TOKEN.slice(0, 31);
    for (const token of [undefined, "", short]) {
      // Even a request that sends exactly the configured value.
      for (const sent of [undefined, "", short, TOKEN, "x"]) {
        const result = run(token, sent);
        expectRejected(result);
        expect(result.warn).toHaveBeenCalledExactlyOnceWith({ reason: "not_configured" }, "internal request rejected");
      }
    }
    // 32 characters is enough.
    const exactly32 = TOKEN.slice(0, 32);
    expect(run(exactly32, exactly32).next).toHaveBeenCalledOnce();
  });

  it("keeps both tokens out of every log line when mounted behind httpLogger", async () => {
    const lines: string[] = [];
    const logger = createLogger("catalog-service", { destination: { write: (line: string) => void lines.push(line) } });
    const app = express();
    app.use(httpLogger(logger));
    app.use("/internal", internalAuth({ token: TOKEN }), (_req, res) => {
      res.json({ reserved: true });
    });

    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/stock/reservations/1`;
      const put = (token?: string) =>
        fetch(url, { method: "PUT", headers: token === undefined ? {} : { "x-internal-token": token } });

      expect((await put(TOKEN)).status).toBe(200);
      const missing = await put();
      expect(missing.status).toBe(401);
      expect(await missing.json()).toEqual(UNAUTHORIZED);
      expect((await put(SAME_LENGTH)).status).toBe(401);
      await vi.waitFor(() => expect(lines.filter((line) => line.includes('"responseTime"'))).toHaveLength(3));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const entries = lines.map((line) => JSON.parse(line) as { level: string; msg: string; reason?: string });
    expect(entries.filter((entry) => entry.msg === "internal request rejected")).toEqual([
      expect.objectContaining({ level: "warn", reason: "missing" }),
      expect.objectContaining({ level: "warn", reason: "invalid" }),
    ]);
    for (const line of lines) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain(SAME_LENGTH);
    }
  });
});
