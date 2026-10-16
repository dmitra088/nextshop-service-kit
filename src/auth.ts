import type { Request as ExpressRequest, RequestHandler } from "express";
import type { Logger } from "pino";
import { errorBody } from "./errors.js";
import { hasAdminRole } from "./roles.js";

/** The user part of Better Auth's `get-session` response (dates arrive as ISO strings). */
export type SessionUser = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  role?: string | null;
  banned?: boolean | null;
  createdAt: string;
  updatedAt?: string;
};

export type SessionInfo = {
  id: string;
  userId: string;
  expiresAt: string;
  [key: string]: unknown;
};

export type AuthSession = { user: SessionUser; session: SessionInfo };

declare global {
  // Augments Express's own namespace so `res.locals.user` is typed in every handler behind a guard.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      user?: SessionUser;
      session?: SessionInfo;
    }
  }
}

export type AuthGuardOptions = {
  /** auth-service on the internal network: `http://localhost:4000` locally, `http://auth-service:4000` in compose. */
  authInternalUrl: string;
  /** Answer 503 if auth-service hasn't replied within this many milliseconds. Default 3000. */
  timeoutMs?: number;
  /** Injected in tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
};

export type SessionLookup =
  | { status: "signed-in"; session: AuthSession }
  | { status: "signed-out" }
  | { status: "unavailable"; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function isAuthSession(value: unknown): value is AuthSession {
  if (!isRecord(value) || !isRecord(value.user) || !isRecord(value.session)) return false;
  return typeof value.user.id === "string" && typeof value.user.email === "string" && typeof value.session.id === "string";
}

/**
 * Asks auth-service who the caller is, forwarding their `Cookie` and `X-Forwarded-For` (so rate limits apply per
 * shopper, not per service). `disableRefresh=true` keeps it read-only: a refreshed cookie here would reach nobody.
 * Timeouts, network errors, 429 and 5xx are "unavailable", never "signed out".
 */
export async function lookupSession(req: ExpressRequest, options: AuthGuardOptions): Promise<SessionLookup> {
  const cookie = req.headers.cookie;
  if (!cookie || !cookie.includes("session_token")) return { status: "signed-out" };

  const headers = new Headers({ accept: "application/json", cookie });
  const forwardedFor = req.headers["x-forwarded-for"];
  if (typeof forwardedFor === "string") headers.set("x-forwarded-for", forwardedFor);

  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(new URL("/api/auth/get-session?disableRefresh=true", options.authInternalUrl), {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? 3000),
    });
  } catch (error) {
    return { status: "unavailable", reason: error instanceof Error ? error.message : "request failed" };
  }

  if (response.status === 429 || response.status >= 500) {
    return { status: "unavailable", reason: `auth-service responded ${response.status}` };
  }
  if (!response.ok) return { status: "signed-out" };

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { status: "unavailable", reason: "auth-service sent a response that is not JSON" };
  }
  return isAuthSession(data) ? { status: "signed-in", session: data } : { status: "signed-out" };
}

const requestLogger = (req: ExpressRequest) => (req as { log?: Pick<Logger, "warn"> }).log;

function guard(options: AuthGuardOptions, requireAdmin: boolean): RequestHandler {
  return async (req, res, next) => {
    const lookup = await lookupSession(req, options);

    if (lookup.status === "unavailable") {
      requestLogger(req)?.warn({ reason: lookup.reason }, "auth-service unavailable");
      res
        .status(503)
        .set("Retry-After", "5")
        .json(errorBody("auth_unavailable", "Sign-in is temporarily unavailable. Please try again in a moment."));
      return;
    }
    if (lookup.status === "signed-out") {
      res.status(401).json(errorBody("unauthorized", "Sign in to continue."));
      return;
    }
    if (requireAdmin && !hasAdminRole(lookup.session.user.role)) {
      res.status(403).json(errorBody("forbidden", "This needs an admin account."));
      return;
    }

    res.locals.user = lookup.session.user;
    res.locals.session = lookup.session.session;
    next();
  };
}

/** 401 without a valid session, 503 when auth-service can't answer. Sets `res.locals.user` and `res.locals.session`. */
export const requireUser = (options: AuthGuardOptions): RequestHandler => guard(options, false);

/** Like {@link requireUser}, plus 403 unless the user has an admin role (see `hasAdminRole`). */
export const requireAdmin = (options: AuthGuardOptions): RequestHandler => guard(options, true);
