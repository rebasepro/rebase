# @corabase/server

Backend core of [Corabase](https://corabase.dev), the open-source Postgres BaaS: REST, auth, row-level security, realtime, storage, functions and cron over your Postgres.

## Installation

```bash
pnpm add @corabase/server
```

ESM-only: `"type": "module"` with no CommonJS build, so it is loaded with
`import`. It needs Node `>=22.22.0` (its `engines` floor), where `require()`
of it resolves too: Node has supported `require(esm)` since 22.12.

## What This Package Does

This is the central orchestrator for any Corabase backend. It provides the framework-level plumbing — HTTP routing (Hono), authentication middleware, storage, email, cron jobs, custom functions, and the REST API generator — without being coupled to any specific database. The database is plugged in through the driver contract, implemented by `@corabase/server-postgres`.

## Key Exports

| Export | Description |
|--------|-------------|
| `initializeCorabaseBackend(config)` | The one-call boot: `createCorabaseBackend`, then `mount`, `attachRealtime` and `start`. Returns the backend, already serving. |
| `createCorabaseBackend(options)` | Builds the backend (drivers, auth, storage, route groups, the in-process client) and mounts, starts and listens to nothing. `provision` (`true`, `false` or `{ collections, realtime }`) decides what it may change in the database. The tables come from `tables` + `defaultRls`, or `schemaDir`; `hooks` are the global table hooks. New in 0.25. |
| `CorabaseBackend` | What both return: `routes.auth/data/storage/functions/admin/cron/meta/schema()` (each a mountable Hono sub-app), `mount(app, { basePath })`, `attachRealtime(server, { path })`, `start()`, `shutdown()`, `fetch(request)`, `rebase`, `setTableHooks(slug, hooks)`, `getTableDescriptors()`, and the services (`driver`, `cronScheduler`, `jobQueue`, …). |
| `rebase` | Server-side singleton — a `CorabaseServerClient` (from `@corabase/types`): the client without `data`, plus `dataAsAdmin`. Available after init. Admin-scoped access to data (RLS is evaluated as the service identity, not skipped), auth, email, and storage. |
| `loadEnv()` | Validates `process.env` against the Corabase env schema (Zod). Auto-generates dev secrets. Supports `extend` for custom vars. |
| `serveSPA(app, config)` | Mounts SPA static-file serving + index.html fallback on a Hono app. |
| `CorabaseBackendConfig` | Config type for `initializeCorabaseBackend`. |
| `CorabaseAuthConfig` | Auth config type (JWT, OAuth providers, hooks, service key). |
| `CorabaseBackendInstance` | `initializeCorabaseBackend`'s return type, the same as `CorabaseBackend`. |
| `loadFunctions(dir)` / `loadCrons(dir)` | Read a directory of function or cron files into the `functions` / `crons` option values (`{ [name]: app }`, `{ [id]: definition }`). `declareCrons(crons)` records crons in the resource graph. New in 0.25; `loadFunctionsFromDirectory`, `loadFunctionsWithDiagnostics`, `loadCronJobsFromDirectory` and `loadCronJobsWithDiagnostics` are deprecated. |
| `loadBackendSchema(dir)` | Reads a `backend/schema` directory the way boot does: the tables and views its `index.ts` exports, and its `defaultRls`. New in 0.31. |
| `createCallContext(partial)` | Builds the `context` a table hook receives, to call one from a test. New in 0.25. |
| `CorabaseEnv` | Zod-inferred type of validated environment variables. |
| `z` | The runtime's own Zod instance. Build `loadEnv({ extend })` schemas with this one — a schema from a second copy of zod is silently ignored. |
| `_setCorabaseMock` / `_resetCorabaseMock` | Test helpers to mock the `corabase` singleton (NODE_ENV=test only). |

Also exports `HonoEnv`, the auth, email, storage, history and cron modules, custom functions, logging utilities, and the driver registry. The abstract driver interfaces (`DatabaseAdapter`, `AuthAdapter`, `DataDriver`, …) are not re-exported: import them from `@corabase/types`.

`@corabase/server/schema` holds the table builders — `defineTable`, `defineAuthTable`, `defineView`, `col`, `rel`, `json`, `policy` — and their types, and loads nothing of the server, so a frontend can `import type` a table from `backend/schema`. `@corabase/server/functions` is the portable surface a function file imports — `defineFunction`, the `requireAuth`/`requireAdmin`/`requireScope` guards, `getUser`, `getScopes`, `hasScope`, `rebase` and the rest. The package also ships the `corabase-server` binary (still installed as `rebase-server` too), which runs a built project bundle (`corabase-server ./dist-bundle`); it is what the `rebasepro/server` image executes.

## Quick Start

```typescript
import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import path from "node:path";
import { initializeCorabaseBackend, loadEnv, serveSPA, type HonoEnv } from "@corabase/server";
import { createPostgresAdapter } from "@corabase/server-postgres";

// 1. Load and validate environment
const env = loadEnv();

// 2. Create Hono app + HTTP server
const app = new Hono<HonoEnv>();
const server = createServer(getRequestListener(app.fetch));

// 3. Initialize Corabase
const backend = await initializeCorabaseBackend({
  app,
  server,
  database: createPostgresAdapter({ connection: db, schema: { tables, enums, relations } }),
  // The tables backend/schema/index.ts exports; users live in its defineAuthTable.
  schemaDir: path.resolve("./schema"),
  auth: {
    jwtSecret: env.JWT_SECRET,
    allowRegistration: env.ALLOW_REGISTRATION,
    serviceKey: env.CORABASE_SERVICE_KEY,
    google: env.GOOGLE_CLIENT_ID ? { clientId: env.GOOGLE_CLIENT_ID } : undefined,
  },
  storage: {
    type: "s3",
    bucket: env.S3_BUCKET!,
    accessKeyId: env.S3_ACCESS_KEY_ID!,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
  },
  // Storage is not under row-level security. In production the server refuses
  // to boot storage without an access model: this hook (or `storagePolicies`),
  // or `storagePublicRead: true` for a bucket that really is public.
  storageAuthorize: async ({ key, user, operation }) => {
    if (!user) return false;
    const [ownerId] = key.split("/");
    return ownerId === user.uid || operation === "read";
  },
  functionsDir: "./functions",
  cronsDir: "./crons",
});

// 4. Optionally serve a frontend SPA
serveSPA(app, { frontendPath: "./frontend/dist" });

server.listen(env.PORT);
```

`initializeCorabaseBackend` is a shortcut. One step under it, each part is a call
you make, so you can mount only some route groups, at paths of your own, or
leave the timers to another process (0.25+):

```typescript
import { createCorabaseBackend } from "@corabase/server";
import { createPostgresAdapter } from "@corabase/server-postgres";

const backend = await createCorabaseBackend({
  database: createPostgresAdapter({ connection: db, schema: { tables, enums, relations } }),
  tables: [posts, users],   // defineTable / defineAuthTable results
  auth: { jwtSecret: env.JWT_SECRET },
  provision: true
});
app.route("/api/data", backend.routes.data());   // or backend.mount(app, { basePath: "/api" })
await backend.attachRealtime(server);
backend.start();                                 // cron, job workers, sweeps
```

See [Custom Server Integration](https://corabase.dev/docs/backend/custom-server).

## Related Packages

| Package | Role |
|---------|------|
| `@corabase/server-postgres` | PostgreSQL database driver (Drizzle ORM) |
| `@corabase/types` | Shared type definitions and the table builders (`DataDriver`, `TableDescriptor`, `defineTable`, …) |
| `@corabase/client` | Client SDK used internally by the `corabase` singleton |
| `@corabase/common` | Shared utilities and the schema compiler (`compileTables`) |
