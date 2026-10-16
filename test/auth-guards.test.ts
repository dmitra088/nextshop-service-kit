import { describe, expect, it, vi } from "vitest";
import { requireAdmin, requireUser, type AuthSession } from "../src/index.js";
import { mockNext, mockRequest, mockResponse } from "./helpers.js";

const AUTH = "http://auth-service:4000";
const COOKIE = "better-auth.session_token=abc.def; cart=%5B%5D";

const session = (role: string | null): AuthSession => ({
  user: {
    id: "u1",
    name: "Priya Nair",
    email: "priya@example.com",
    emailVerified: true,
    role,
    createdAt: "2026-10-01T00:00:00.000Z",
  },
  session: { id: "s1", userId: "u1", expiresAt: "2026-10-23T00:00:00.000Z" },
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function run(
  guard: typeof requireUser,
  fetchImpl: typeof fetch,
  headers: Record<string, string> = { cookie: COOKIE }
) {
  const req = mockRequest({ headers });
  const res = mockResponse();
  const next = mockNext();
  await guard({ authInternalUrl: AUTH, fetch: fetchImpl })(req, res, next);
  return { res, next };
}

describe("requireUser", () => {
  it("asks get-session without refreshing, forwarding the cookie and X-Forwarded-For", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json(session("user")));
    const { next, res } = await run(requireUser, fetchImpl, { cookie: COOKIE, "x-forwarded-for": "203.0.113.7" });

    expect(next).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect((url as URL).href).toBe(`${AUTH}/api/auth/get-session?disableRefresh=true`);
    const headers = new Headers(init?.headers);
    expect(headers.get("cookie")).toBe(COOKIE);
    expect(headers.get("x-forwarded-for")).toBe("203.0.113.7");
    expect(res.locals.user?.email).toBe("priya@example.com");
    expect(res.locals.session?.id).toBe("s1");
  });

  it("answers 401 without calling auth-service when there is no session cookie", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const cases: Record<string, string>[] = [{}, { cookie: "cart=%5B%5D" }];
    for (const headers of cases) {
      const { res, next } = await run(requireUser, fetchImpl, headers);
      expect(res.statusCode).toBe(401);
      expect(next).not.toHaveBeenCalled();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("answers 401 when auth-service says there is no session", async () => {
    expect((await run(requireUser, vi.fn<typeof fetch>().mockResolvedValue(json(null)))).res.statusCode).toBe(401);
    expect((await run(requireUser, vi.fn<typeof fetch>().mockResolvedValue(json({}, 401)))).res.statusCode).toBe(401);
  });

  it("answers 503, never 401, when auth-service is rate-limiting, failing or unreachable", async () => {
    const cases: (typeof fetch)[] = [
      vi.fn<typeof fetch>().mockResolvedValue(json({ message: "Too many requests" }, 429)),
      vi.fn<typeof fetch>().mockResolvedValue(json({}, 500)),
      vi.fn<typeof fetch>().mockResolvedValue(json({}, 502)),
      vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed")),
      vi.fn<typeof fetch>().mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError")),
      vi.fn<typeof fetch>().mockResolvedValue(new Response("<html>gateway</html>", { status: 200 })),
    ];
    for (const fetchImpl of cases) {
      const { res, next } = await run(requireUser, fetchImpl);
      expect(res.statusCode).toBe(503);
      expect((res.body as { error: { code: string } }).error.code).toBe("auth_unavailable");
      expect(next).not.toHaveBeenCalled();
    }
  });
});

describe("requireAdmin", () => {
  it("lets admins through", async () => {
    const { next } = await run(requireAdmin, vi.fn<typeof fetch>().mockResolvedValue(json(session("user,admin"))));
    expect(next).toHaveBeenCalledOnce();
  });

  it("answers 403 for a signed-in customer", async () => {
    const { res, next } = await run(requireAdmin, vi.fn<typeof fetch>().mockResolvedValue(json(session("user"))));
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("answers 401 for nobody", async () => {
    const { res } = await run(requireAdmin, vi.fn<typeof fetch>(), {});
    expect(res.statusCode).toBe(401);
  });
});
