import type { NextFunction, Request, Response } from "express";
import { vi } from "vitest";

export type MockRequestInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  query?: unknown;
  params?: Record<string, string>;
};

/** Just enough of an Express request for middleware unit tests. Header names are lower-cased like Node does. */
export function mockRequest({ method = "GET", headers = {}, body, query = {}, params = {} }: MockRequestInit = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return { method, headers: lower, body, query, params } as unknown as Request;
}

export type MockResponse = Response & { body: unknown; headerValues: Record<string, string> };

export function mockResponse(): MockResponse {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headerValues: {} as Record<string, string>,
    locals: {} as Record<string, unknown>,
    headersSent: false,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      res.headersSent = true;
      return res;
    },
    set(name: string, value: string) {
      res.headerValues[name.toLowerCase()] = value;
      return res;
    },
  };
  return res as unknown as MockResponse;
}

/** A spy that type-checks as Express's overloaded NextFunction. */
export function mockNext() {
  const fn = vi.fn<(error?: unknown) => void>();
  return fn as typeof fn & NextFunction;
}
