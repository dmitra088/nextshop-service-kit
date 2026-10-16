import { describe, expect, it } from "vitest";
import { requireJson, requireSameOrigin } from "../src/index.js";
import { mockNext, mockRequest, mockResponse, type MockRequestInit } from "./helpers.js";

const PUBLIC_URL = "https://d1234.cloudfront.net";

function runSameOrigin(init: MockRequestInit, publicUrl = PUBLIC_URL) {
  const res = mockResponse();
  const next = mockNext();
  requireSameOrigin(publicUrl)(mockRequest(init), res, next);
  return { res, next };
}

describe("requireSameOrigin", () => {
  it("lets reads through whatever their origin", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const { next } = runSameOrigin({ method, headers: { origin: "https://evil.example", cookie: "a=b" } });
      expect(next).toHaveBeenCalledOnce();
    }
  });

  it("accepts a write whose Origin is the public origin", () => {
    const { next, res } = runSameOrigin({ method: "POST", headers: { origin: PUBLIC_URL, cookie: "a=b" } });
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(200);
  });

  it("compares origins, not strings: case and a trailing path on PUBLIC_URL don't matter", () => {
    const { next } = runSameOrigin(
      { method: "PATCH", headers: { origin: "https://D1234.cloudfront.net" } },
      "https://d1234.cloudfront.net/"
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it("rejects a write from another origin with 403", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const { next, res } = runSameOrigin({ method, headers: { origin: "https://evil.example" } });
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({ error: { code: "bad_origin", message: expect.any(String) as string } });
    }
  });

  it("rejects a lookalike origin that only shares a prefix", () => {
    const { res } = runSameOrigin({ method: "POST", headers: { origin: "https://d1234.cloudfront.net.evil.example" } });
    expect(res.statusCode).toBe(403);
  });

  it("rejects the same host on another scheme or port", () => {
    expect(runSameOrigin({ method: "POST", headers: { origin: "http://d1234.cloudfront.net" } }).res.statusCode).toBe(403);
    expect(runSameOrigin({ method: "POST", headers: { origin: "https://d1234.cloudfront.net:8443" } }).res.statusCode).toBe(
      403
    );
  });

  it("rejects Origin: null", () => {
    const { res } = runSameOrigin({ method: "POST", headers: { origin: "null", cookie: "a=b" } });
    expect(res.statusCode).toBe(403);
  });

  it("falls back to the Referer's origin when there is no Origin", () => {
    expect(runSameOrigin({ method: "POST", headers: { referer: `${PUBLIC_URL}/checkout/review?step=2` } }).next).toHaveBeenCalledOnce();
    expect(runSameOrigin({ method: "POST", headers: { referer: "https://evil.example/page" } }).res.statusCode).toBe(403);
    expect(runSameOrigin({ method: "POST", headers: { referer: "not a url" } }).res.statusCode).toBe(403);
  });

  it("trusts Origin over Referer when both are present", () => {
    const { res } = runSameOrigin({
      method: "POST",
      headers: { origin: "https://evil.example", referer: `${PUBLIC_URL}/cart` },
    });
    expect(res.statusCode).toBe(403);
  });

  it("rejects a write that carries a Cookie but no Origin or Referer", () => {
    const { next, res } = runSameOrigin({ method: "DELETE", headers: { cookie: "better-auth.session_token=abc" } });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  it("lets a cookieless server-to-server write without Origin through", () => {
    const { next } = runSameOrigin({ method: "POST", headers: { "content-type": "application/json" } });
    expect(next).toHaveBeenCalledOnce();
  });
});

function runRequireJson(init: MockRequestInit) {
  const res = mockResponse();
  const next = mockNext();
  requireJson(mockRequest(init), res, next);
  return { res, next };
}

describe("requireJson", () => {
  it("accepts JSON writes, including +json types and charset parameters", () => {
    for (const type of ["application/json", "application/json; charset=utf-8", "application/merge-patch+json"]) {
      expect(runRequireJson({ method: "POST", headers: { "content-type": type, "content-length": "2" } }).next).toHaveBeenCalled();
    }
  });

  it("rejects form posts and plain text with 415", () => {
    for (const type of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain"]) {
      const { res, next } = runRequireJson({ method: "POST", headers: { "content-type": type, "content-length": "5" } });
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(415);
    }
  });

  it("rejects a non-JSON Content-Type even when the body is empty", () => {
    const { res } = runRequireJson({ method: "PUT", headers: { "content-type": "text/plain", "content-length": "0" } });
    expect(res.statusCode).toBe(415);
  });

  it("rejects a body sent without any Content-Type", () => {
    expect(runRequireJson({ method: "POST", headers: { "content-length": "10" } }).res.statusCode).toBe(415);
    expect(runRequireJson({ method: "POST", headers: { "transfer-encoding": "chunked" } }).res.statusCode).toBe(415);
  });

  it("lets a bodyless write through", () => {
    expect(runRequireJson({ method: "DELETE" }).next).toHaveBeenCalledOnce();
    expect(runRequireJson({ method: "POST", headers: { "content-length": "0" } }).next).toHaveBeenCalledOnce();
  });

  it("ignores reads", () => {
    expect(runRequireJson({ method: "GET", headers: { "content-type": "text/plain" } }).next).toHaveBeenCalledOnce();
  });
});
