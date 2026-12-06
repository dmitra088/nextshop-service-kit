# @dmitra088/nextshop-service-kit

[![CI](https://github.com/dmitra088/nextshop-service-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/dmitra088/nextshop-service-kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> Part of **[NextShop](https://github.com/dmitra088/nextshop-infra)**: Next.js 16 multi-zone microfrontends with Express 5 + PostgreSQL
> services. [Live demo](https://140-245-254-0.sslip.io) · [Architecture](https://github.com/dmitra088/nextshop-infra/blob/main/docs/architecture.md) ·
> [All eleven repos](https://github.com/dmitra088/nextshop-infra#repos)

Shared Express 5 helpers for the NextShop services (auth, catalog, order): env validation, logging, errors and
Postgres error mapping, request validation, pagination, CSRF and content-type guards, rate limiting, a pg pool,
migrations at startup, health and readiness routes, session guards, internal-route auth, service-to-service calls and
graceful shutdown.

ESM only, compiled by `tsc` to `dist/`. Peer dependencies: `express` ^5.3, `pg` ^8.23, `zod` ^4.6.

## Install

The package lives on GitHub Packages. A consumer repo needs this `.npmrc`, plus `NODE_AUTH_TOKEN` set to a token with
`read:packages` (locally `gh auth token`; in Actions `secrets.GITHUB_TOKEN`, once the repo has been given Read access
under the package's **Manage Actions access**):

```ini
@dmitra088:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

```sh
npm install @dmitra088/nextshop-service-kit express pg zod
```

## Usage

```ts
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as runDrizzleMigrations } from "drizzle-orm/node-postgres/migrator";
import express from "express";
import * as z from "zod";
import {
  createLogger, createPool, createRateLimiter, errorHandler, healthRouter, httpLogger, internalAuth, loadEnv,
  migrateOrExit, notFoundHandler, onShutdown, pageQuery, paginate, rateLimit, readinessRouter, requireJson,
  requireSameOrigin, requireUser, validate, type Page,
} from "@dmitra088/nextshop-service-kit";

const env = loadEnv(z.object({
  PORT: z.coerce.number().default(4001),
  DATABASE_URL: z.string(),
  PUBLIC_URL: z.url(),
  AUTH_INTERNAL_URL: z.url(),
  INTERNAL_API_TOKEN: z.string().min(32),
  GIT_SHA: z.string().default("dev"),
}));
const logger = createLogger("catalog-service");
const pool = createPool(env.DATABASE_URL, { logger, applicationName: "catalog-service" });
const db = drizzle(pool);

// Before listening: one instance at a time migrates, and out-of-order migrations stop the start.
const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));
await migrateOrExit(() => runDrizzleMigrations(db, { migrationsFolder }), {
  pool,
  logger,
  migrationsFolder,
  lockName: "nextshop:catalog-service:migrations",
});

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", "uniquelocal"); // req.ip = the shopper's address from Caddy's X-Forwarded-For
app.use(httpLogger(logger));
app.use(healthRouter({ service: "catalog-service", sha: env.GIT_SHA, path: ["/healthz", "/api/catalog/healthz"] }));
app.use(readinessRouter({ service: "catalog-service", sha: env.GIT_SHA, pool })); // GET /readyz, at the app root
app.use(requireJson, requireSameOrigin(env.PUBLIC_URL), express.json({ limit: "100kb" }));
app.use("/internal", internalAuth({ token: env.INTERNAL_API_TOKEN }), internalRouter);

const listQuery = z.strictObject({ ...pageQuery(48), q: z.string().max(100).optional() });
app.get("/api/catalog/products", validate({ query: listQuery }), async (req, res) => {
  const { page, pageSize, q } = req.query as unknown as z.output<typeof listQuery>;
  const total = await countProducts(db, q);
  const at = paginate({ total, page, pageSize }); // a page past the end is the last page
  const items = await listProducts(db, q, { offset: at.offset, limit: at.limit });
  res.json({ items, total, page: at.page, pageCount: at.pageCount } satisfies Page<Product>);
});

const reviewsPerIp = createRateLimiter({ limit: 10, windowMs: 15 * 60_000 });
app.post(
  "/api/catalog/reviews",
  rateLimit(reviewsPerIp, (req) => req.ip ?? ""),
  requireUser({ authInternalUrl: env.AUTH_INTERNAL_URL }),
  validate({ body: z.strictObject({ productId: z.string(), stars: z.number().int().min(1).max(5) }) }),
  (req, res) => res.status(201).json({ by: res.locals.user?.id, ...req.body })
);
app.use(notFoundHandler);
app.use(errorHandler); // AppErrors as thrown, Postgres errors through toAppError, anything else a generic 500

const server = app.listen(env.PORT);
onShutdown(
  server,
  () => {
    reviewsPerIp.close();
    return pool.end();
  },
  { logger }
);
```

Calling another service, and answering a constraint a route names itself (order-service):

```ts
import {
  AppError, maskEmail, serviceClient, ServiceUnavailableError, toAppError,
} from "@dmitra088/nextshop-service-kit";

const catalog = serviceClient({ baseUrl: env.CATALOG_INTERNAL_URL, internalToken: env.INTERNAL_API_TOKEN });
const requestId = String(req.id); // set by httpLogger; a background job makes its own

// A GET with a query string, within the client's 3 s. No X-Internal-Token: the path isn't /internal/*.
const priced = await catalog.request("/api/catalog/products/batch", { query: { ids: ids.join(",") }, requestId });

// A PUT with a JSON body and its own 5 s timeout. X-Internal-Token goes along: the path is /internal/*.
try {
  const reserved = await catalog.request(`/internal/stock/reservations/${orderId}`, {
    method: "PUT",
    json: { lines },
    timeoutMs: 5_000,
    requestId,
  });
  if (reserved.status === 409) {
    // reserved.body is the catalog's error envelope: out_of_stock, price_changed, unavailable…
  }
} catch (error) {
  // A network error, a timeout, a 5xx or a 2xx body that isn't JSON: leave the order pending and answer 503 busy.
  if (!(error instanceof ServiceUnavailableError)) throw error;
  req.log.warn({ err: error, orderId }, "reservation pending");
}

// A named constraint gets its own answer, built here so it carries this request's details (already_returned's
// orderItemId); errorHandler maps the rest (23505 is 409 conflict, and so on).
try {
  await insertReturn(db, input);
} catch (error) {
  const alreadyReturned = new AppError(409, "already_returned", "A return is already open for this item.", {
    details: { orderItemId: input.orderItemId },
  });
  throw toAppError(error, { returns_one_open_per_item: alreadyReturned }) ?? error;
}
req.log.info({ email: maskEmail(user.email) }, "return requested");
```

## API

| Export | What it does |
|---|---|
| `loadEnv(schema, source?)` | Parses `process.env` with a zod schema. On failure prints one line per bad variable (never the value) and exits 1. `parseEnv` is the throwing variant (`EnvError`). |
| `createLogger(service, { level?, destination? })` | pino JSON logger with `service`, ISO time and string levels. Level from `LOG_LEVEL`, default `info`. Writes to stdout, or to `destination` (tests capture lines this way). Redacts cookies, authorization, `x-internal-token` and password fields. Its `err` serializer logs drizzle-orm's `DrizzleQueryError` as its type, `Failed query: <sql>`, SQLSTATE and constraint, never its bound values, and drops a pg error's `detail` and `hint`; other errors keep pino's standard serializer. |
| `httpLogger(logger, { redactPath?, ignore? })` | pino-http middleware. One line per request: method, path (query strings are never logged), status, duration. Headers are not logged. Health checks are skipped (`isHealthCheck`: `/healthz`, `/<anything>/healthz`, `/readyz`, `/api/auth/ok`). Reuses or generates `x-request-id`, which becomes `req.id`. `req.log` uses the same `err` serializer. |
| `AppError(status, code, message, { details?, cause? })` | Throw it for errors the client may see. |
| `notFoundHandler`, `errorHandler` | JSON 404 and error middleware. Every error body is `{ "error": { "code", "message", ... } }`. Errors that aren't AppErrors go through `toAppError`; body-parser errors become `invalid_json` / `payload_too_large`; anything else becomes a generic `internal_error` 500 and is logged. Every 503 sends `Retry-After: 5`, and a 429 sends its `retryAfterSeconds` detail as `Retry-After`. Internals never leak. |
| `toAppError(error, byConstraint?)`, `pgErrorOf(error)` | Map a Postgres error, bare or inside drizzle-orm's `DrizzleQueryError`, to an `AppError`: a constraint named in `byConstraint` gets that AppError; otherwise 23505 is 409 `conflict`, 23503 and 23514 are 422 `constraint_violation`, 40P01, 40001, 55P03 and 57014 are 503 `db_busy`, and anything else is `undefined`. The message is the API's own and the original error stays on `cause`, so Postgres' text never reaches a response. `pgErrorOf` gives `{ code, constraint }` (`PgErrorInfo`) or `undefined`. |
| `maskEmail(email)` | `priya@example.com` → `pr***@example.com`; `(none)` without one, `***` for anything that isn't an address. Every log line that carries an email uses it. |
| `validate({ body?, query?, params? })` | zod 4 middleware. Replaces the raw values with parsed ones, or answers 400 `validation_failed` with `issues: [{ location, path, message, code }]`. A handler that checks a header itself (`Idempotency-Key`) reports it in the same shape with `location: "headers"`. |
| `pageQuery(maxPageSize)`, `paginate({ total, page, pageSize })`, `Page<T>` | `pageQuery(48)` (admin lists: `pageQuery(200)`) gives the `page` (default 1) and `pageSize` (default 12, at most `maxPageSize`) fields to spread into a `z.strictObject` query schema; a value out of range is a 400. `paginate` gives `{ page, pageCount, offset, limit }`, with `pageCount = max(1, ceil(total / pageSize))` and `page` clamped to it. `Page<T>` is `{ items, total, page, pageCount }`. |
| `requireJson` | 415 for a POST/PUT/PATCH/DELETE whose body or Content-Type isn't JSON (this also blocks HTML form posts). |
| `requireSameOrigin(publicUrl)` | 403 `bad_origin` for a write unless `Origin` (or else `Referer`) has the origin of `publicUrl`. A write with a `Cookie` and neither header is rejected; a cookieless server-to-server write without them passes. |
| `createRateLimiter({ limit, windowMs, maxKeys = 10000 })`, `rateLimit(limiter, keyOf)` | In-memory fixed windows per key, starting at a key's first hit. The `Map` holds at most `maxKeys` keys (a new key evicts the oldest) and is swept every 60 s on an unref'd timer. `hit(key)` counts and gives `{ limited, retryAfterSeconds }`, limited once the window has seen more than `limit` hits; `isLimited(key)` says whether a hit now would be limited, without counting, for limits that count only failures; `reset(key)`; `close()` stops the sweep. `rateLimit` counts every request under `keyOf(req)` and answers 429 `rate_limited` with `Retry-After` and `retryAfterSeconds`. |
| `createPool(url, { max = 5, statementTimeoutMs = 10000, ... })` | pg `Pool` with a statement timeout and an idle-error listener. |
| `migrate(fn, { pool, logger, migrationsFolder, lockName, connectTimeoutMs?, lockTimeoutMs? })`, `migrateOrExit(fn, options)` | Migrates at startup, one instance at a time. Waits up to `connectTimeoutMs` (30 s) for Postgres; takes `pg_try_advisory_lock(hashtextextended(lockName, 0))` on a dedicated client, polled for up to `lockTimeoutMs` (60 s); refuses, naming them, journal entries older than the newest applied migration, which Drizzle would skip silently; calls `fn` (Drizzle's migrator, which runs on another pooled connection, so the pool needs at least 2); then unlocks and destroys the dedicated client. `migrateOrExit` logs `fatal` and exits 1 instead of throwing. |
| `healthRouter({ service, sha, path = "/healthz" })` | `GET` → `{"ok":true,"service","sha"}` with `Cache-Control: no-store`. `path` may be an array. |
| `readinessRouter({ service, sha, pool, timeoutMs = 2000 })` | `GET /readyz` → 200 `{"ok":true,"service","sha"}` when `SELECT 1` on the service's own `pool` answers within `timeoutMs`, otherwise 503 with `"ok":false` and `Retry-After: 5`; `Cache-Control: no-store` on both. A check that runs late has its connection destroyed, so a hung database can't tie up the pool, and a connection that drops during a check is a 503, never a crash. Mount it at the app root, never under `/api`. |
| `ADMIN_ROLES`, `hasAdminRole(role)` | `["admin"]`; checks a comma-separated Better Auth role string. |
| `requireUser({ authInternalUrl })`, `requireAdmin(...)` | Call `GET <auth>/api/auth/get-session?disableRefresh=true`, forwarding `Cookie` and `X-Forwarded-For`. 401 without a session, 403 if not an admin, 503 when auth-service answers 429/5xx or times out. Set `res.locals.user` and `res.locals.session` (typed). `lookupSession` is the underlying call. |
| `internalAuth({ token })` | Guards `/internal/*`: compares the SHA-256 digests of `X-Internal-Token` and `token` with `crypto.timingSafeEqual`. A missing or wrong token gets 401 `internal_unauthorized` and a warn line that never contains a token. It fails closed: with no token configured, or one shorter than 32 characters, every request gets 401. |
| `serviceClient({ baseUrl, internalToken?, timeoutMs = 3000, fetch? })`, `ServiceUnavailableError` | `request(path, { method?, query?, json?, requestId?, timeoutMs? })` resolves `{ status, body }` for any 2xx to 4xx answer. JSON in and out, a per-call timeout, `redirect: "manual"`, `requestId` sent as `X-Request-Id`, `X-Internal-Token` only on `/internal/*` paths, never a `Cookie`. A network error, a timeout, a 5xx or a 2xx whose body isn't JSON throws `ServiceUnavailableError` (`status` and the envelope's `code` when there was an answer); a 3xx or 4xx whose body isn't JSON resolves with `body: undefined`; a path off `baseUrl`'s origin throws a `TypeError`. |
| `onShutdown(server, cleanup?, { logger?, timeoutMs? })` | On SIGTERM/SIGINT: stop accepting connections, finish in-flight requests, run `cleanup`, exit 0 (exit 1 after `timeoutMs`). |

## Develop

From the NextShop workspace root (the root `node_modules` is shared):

```sh
npm run gateway:up                         # Postgres for the tests (the dev container)
npm run build -w packages/service-kit      # tsc -> dist/
npm run dev -w packages/service-kit        # tsc --watch
npm run lint -w packages/service-kit
npm run typecheck -w packages/service-kit
npm run test -w packages/service-kit
```

`test/migrate.test.ts` runs against a real Postgres: by default the dev container at
`postgres://postgres:postgres@127.0.0.1:55432/postgres`, or the superuser URL in `TEST_DATABASE_ADMIN_URL` (CI sets it
to the job's Postgres 17 service container). It creates its own `service_kit_test_<run id>_<n>` databases, drops them at
the end, and touches no other database. Without Postgres it fails and says how to start it; it never skips.

The services pick up local changes through the workspace symlink as long as this package's version satisfies their
range, so keep the version at the last published one until the release commit.

## Release

1. `npm version <x.y.z> --workspaces=false` in the release commit.
2. Push a tag `v<x.y.z>`. `release.yml` checks that the tag matches `package.json`, runs lint, typecheck, test and
   build, then publishes to GitHub Packages.

## License

[MIT](LICENSE) © 2026 Debjoy Mitra
