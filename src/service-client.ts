/**
 * Another service couldn't answer: a network error, a timeout, a 5xx, or a 2xx whose body isn't JSON. It means what
 * web-kit 0.2.0's error of the same name means; `name` is set too, so checks by name work as well as `instanceof`.
 */
export class ServiceUnavailableError extends Error {
  /** The status, when the service did answer: a 5xx, or a 2xx whose body isn't JSON. Never a 4xx, which resolves. */
  readonly status: number | undefined;
  /** The error envelope's code when a 5xx carried one, such as `db_busy`. */
  readonly code: string | undefined;

  constructor(message: string, options: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "ServiceUnavailableError";
    this.status = options.status;
    this.code = options.code;
  }
}

export type ServiceClientOptions = {
  /** The other service on the internal network, such as `CATALOG_INTERNAL_URL` (`http://catalog-service:4000`). */
  baseUrl: string;
  /** `INTERNAL_API_TOKEN`, sent as `X-Internal-Token` on calls to `/internal/*` paths and on no others. */
  internalToken?: string;
  /** Give up on a call after this many milliseconds, unless the call sets its own. Default 3000. */
  timeoutMs?: number;
  /** Injected in tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
};

export type ServiceRequest = {
  /** Default `GET`. */
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Added to the path's query string, encoded. */
  query?: Record<string, string>;
  /** Sent as the body, as JSON with `Content-Type: application/json`. */
  json?: unknown;
  /**
   * The id of the request being served (`String(req.id)`, which `httpLogger` sets), forwarded as `X-Request-Id` so the
   * other service logs the call under the same id. Work that isn't a request, such as a background job, makes its own.
   */
  requestId?: string;
  /** This call's timeout in milliseconds, instead of the client's. */
  timeoutMs?: number;
};

/**
 * A 2xx, 3xx or 4xx answer. `body` is the parsed JSON, or `undefined` when there is none (a 204, say) or when a 3xx or
 * 4xx carries something else, such as a proxy's HTML error page.
 */
export type ServiceResponse = { status: number; body: unknown };

export type ServiceClient = {
  /**
   * Calls `path` on the base URL. Resolves with the status and body of any 2xx to 4xx answer, so the caller decides
   * what a 404 or a 409 means. Throws {@link ServiceUnavailableError} on a network error, a timeout, a 5xx, or a 2xx
   * whose body isn't JSON, and a `TypeError` for a path that would leave the base URL's origin.
   */
  request(path: string, init?: ServiceRequest): Promise<ServiceResponse>;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The `error.code` of service-kit's error envelope, if `text` is one. */
function envelopeCode(text: string): string | undefined {
  try {
    const body: unknown = JSON.parse(text);
    const code = isRecord(body) && isRecord(body.error) ? body.error.code : undefined;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * JSON calls from one service to another. Each call has a timeout, never follows a redirect (`redirect: "manual"`),
 * forwards the caller's request id as `X-Request-Id`, and sends no `Cookie`, so a shopper's session never travels on
 * to another service. `X-Internal-Token` goes only to `/internal/*` paths: the public routes don't need it, and a
 * token that travels less can leak less.
 */
export function serviceClient({
  baseUrl,
  internalToken,
  timeoutMs = 3000,
  fetch: doFetch,
}: ServiceClientOptions): ServiceClient {
  const base = new URL(baseUrl);

  return {
    async request(path, init = {}) {
      const method = init.method ?? "GET";
      const url = new URL(path, base);
      // "//other-host/internal/…" or a full URL would take the token, and the caller's request, somewhere else.
      if (url.origin !== base.origin) throw new TypeError(`serviceClient: ${path} is not a path on ${base.origin}`);
      for (const [name, value] of Object.entries(init.query ?? {})) url.searchParams.append(name, value);

      // Everything up to the try below is the caller's to get right (a body that can't be JSON, a header value or a
      // timeout that isn't valid), so those fail as the bugs they are, not as an unavailable service.
      const headers = new Headers({ accept: "application/json" });
      const body = init.json === undefined ? undefined : JSON.stringify(init.json);
      if (body !== undefined) headers.set("content-type", "application/json");
      if (init.requestId) headers.set("x-request-id", init.requestId);
      // The resolved path, so "/api/../internal/x" counts as internal and "/internal/../api/x" doesn't.
      if (internalToken && url.pathname.startsWith("/internal/")) headers.set("x-internal-token", internalToken);

      const ms = init.timeoutMs ?? timeoutMs;
      // It also covers reading the body, so a service that sends its headers and then stalls times out too.
      const signal = AbortSignal.timeout(ms);
      // Without the query string: it stays out of messages as it stays out of the logs.
      const call = `${method} ${url.origin}${url.pathname}`;

      let response: Response;
      let text: string;
      try {
        response = await (doFetch ?? fetch)(url, { method, headers, body, redirect: "manual", signal });
        text = await response.text();
      } catch (error) {
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        throw new ServiceUnavailableError(timedOut ? `${call} timed out after ${ms} ms` : `${call} failed`, {
          cause: error,
        });
      }

      const { status } = response;
      if (status >= 500) {
        throw new ServiceUnavailableError(`${call} answered ${status}`, { status, code: envelopeCode(text) });
      }
      if (text === "") return { status, body: undefined };
      try {
        return { status, body: JSON.parse(text) as unknown };
      } catch (error) {
        // A 3xx or 4xx is a definite answer whatever its body, and its status says what it means. A 2xx promised a
        // result and sent none the caller can read, as a body that fails its schema: the service couldn't answer.
        if (status >= 300) return { status, body: undefined };
        throw new ServiceUnavailableError(`${call} answered ${status} with a body that isn't JSON`, {
          status,
          cause: error,
        });
      }
    },
  };
}
