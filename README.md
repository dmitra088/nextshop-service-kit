# @dmitra088/nextshop-service-kit

Shared Express 5 helpers for the NextShop services (auth, catalog, order): env validation, logging, errors, request
validation, CSRF and content-type guards, a pg pool, health routes, session guards and graceful shutdown.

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
import express from "express";
import * as z from "zod";
import {
  createLogger, createPool, errorHandler, healthRouter, httpLogger, loadEnv, notFoundHandler, onShutdown,
  requireJson, requireSameOrigin, requireUser, validate,
} from "@dmitra088/nextshop-service-kit";

const env = loadEnv(z.object({
  PORT: z.coerce.number().default(4001),
  DATABASE_URL: z.string(),
  PUBLIC_URL: z.url(),
  AUTH_INTERNAL_URL: z.url(),
  GIT_SHA: z.string().default("dev"),
}));
const logger = createLogger("catalog-service");
const pool = createPool(env.DATABASE_URL, { logger });

const app = express();
app.disable("x-powered-by");
app.use(httpLogger(logger));
app.use(healthRouter({ service: "catalog-service", sha: env.GIT_SHA, path: ["/healthz", "/api/catalog/healthz"] }));
app.use(requireJson, requireSameOrigin(env.PUBLIC_URL), express.json({ limit: "100kb" }));
app.post(
  "/api/catalog/reviews",
  requireUser({ authInternalUrl: env.AUTH_INTERNAL_URL }),
  validate({ body: z.object({ productId: z.string(), stars: z.number().int().min(1).max(5) }) }),
  (req, res) => res.status(201).json({ by: res.locals.user?.id, ...req.body })
);
app.use(notFoundHandler);
app.use(errorHandler);

const server = app.listen(env.PORT);
onShutdown(server, () => pool.end(), { logger });
```

## API

| Export | What it does |
|---|---|
| `loadEnv(schema, source?)` | Parses `process.env` with a zod schema. On failure prints one line per bad variable (never the value) and exits 1. `parseEnv` is the throwing variant (`EnvError`). |
| `createLogger(service, { level? })` | pino JSON logger with `service`, ISO time and string levels. Level from `LOG_LEVEL`, default `info`. Redacts cookies, authorization and password fields. |
| `httpLogger(logger, { redactPath?, ignore? })` | pino-http middleware. One line per request: method, path (query strings are never logged), status, duration. Headers are not logged. Health checks are skipped. Reuses or generates `x-request-id`. |
| `AppError(status, code, message, { details?, cause? })` | Throw it for errors the client may see. |
| `notFoundHandler`, `errorHandler` | JSON 404 and error middleware. Every error body is `{ "error": { "code", "message", ... } }`. body-parser errors become `invalid_json` / `payload_too_large`; anything unexpected becomes a generic `internal_error` 500 and is logged. Internals never leak. |
| `validate({ body?, query?, params? })` | zod 4 middleware. Replaces the raw values with parsed ones, or answers 400 `validation_failed` with `issues: [{ location, path, message, code }]`. |
| `requireJson` | 415 for a POST/PUT/PATCH/DELETE whose body or Content-Type isn't JSON (this also blocks HTML form posts). |
| `requireSameOrigin(publicUrl)` | 403 `bad_origin` for a write unless `Origin` (or else `Referer`) has the origin of `publicUrl`. A write with a `Cookie` and neither header is rejected; a cookieless server-to-server write without them passes. |
| `createPool(url, { max = 5, statementTimeoutMs = 10000, ... })` | pg `Pool` with a statement timeout and an idle-error listener. |
| `healthRouter({ service, sha, path = "/healthz" })` | `GET` → `{"ok":true,"service","sha"}` with `Cache-Control: no-store`. `path` may be an array. |
| `ADMIN_ROLES`, `hasAdminRole(role)` | `["admin"]`; checks a comma-separated Better Auth role string. |
| `requireUser({ authInternalUrl })`, `requireAdmin(...)` | Call `GET <auth>/api/auth/get-session?disableRefresh=true`, forwarding `Cookie` and `X-Forwarded-For`. 401 without a session, 403 if not an admin, 503 when auth-service answers 429/5xx or times out. Set `res.locals.user` and `res.locals.session` (typed). `lookupSession` is the underlying call. |
| `onShutdown(server, cleanup?, { logger?, timeoutMs? })` | On SIGTERM/SIGINT: stop accepting connections, finish in-flight requests, run `cleanup`, exit 0 (exit 1 after `timeoutMs`). |

## Develop

From the NextShop workspace root (the root `node_modules` is shared):

```sh
npm run build -w packages/service-kit      # tsc -> dist/
npm run dev -w packages/service-kit        # tsc --watch
npm run lint -w packages/service-kit
npm run typecheck -w packages/service-kit
npm run test -w packages/service-kit
```

The services pick up local changes through the workspace symlink as long as this package's version satisfies their
range, so keep the version at the last published one until the release commit.

## Release

1. `npm version <x.y.z> --workspaces=false` in the release commit.
2. Push a tag `v<x.y.z>`. `release.yml` checks that the tag matches `package.json`, runs lint, typecheck, test and
   build, then publishes to GitHub Packages.
