---
name: corabase-custom-functions
description: Guide for adding custom API endpoints to a Corabase backend using the file-based function discovery pattern. Use this skill when the user needs a custom endpoint, webhook handler, payment callback, PDF generator, or any server-side route beyond auto-generated CRUD.
---

# Custom API Functions

> **IMPORTANT FOR AGENTS**: Corabase supports **auto-discovered custom Hono routes**. **Do NOT** modify the main Hono `app` instance or create standalone Express/Fastify servers. Instead, drop a TypeScript file in `backend/functions/` and Corabase will auto-mount it.

## Overview

Custom functions let you add arbitrary HTTP endpoints to your Corabase backend. They follow the same **file-based discovery** pattern as collections and cron jobs:

1. Create a TypeScript file in your `backend/functions/` directory
2. Default-export a **Hono app** (or a factory function that returns one)
3. Corabase auto-mounts it at `/api/functions/{filename}`

> **🚨 IMPORT PATH — ALWAYS `@corabase/server/functions`, NEVER `@corabase/server`.**
> Inside `backend/functions/` use the `/functions` subpath. It is the portable
> authoring surface — it pulls in nothing that requires Node, so the function can
> run on any JavaScript runtime — and it carries typed context accessors
> (`getUser`, `getDriver`) so you never cast `c.get("user")`. The package root
> reaches the entire framework and is for a server entrypoint, not a route
> handler. Both work today; only one of them still works later.

## Setup

**Nothing to enable in a scaffolded project.** `cora dev`, `cora build` and the runtime discover `backend/functions/` on their own — the scaffold ships `backend/functions/hello.ts` — and the backend app's `functions` key in `corabase.json` moves the directory if you need to. There is no `backend/src/index.ts` to edit.

Only an **ejected** project, or a server you wire yourself, hands the functions
to the backend — as values, or as a directory:

```typescript
import path from "node:path";
import { initializeCorabaseBackend, loadFunctions } from "@corabase/server";
import { createPostgresAdapter, createPostgresDatabaseConnection } from "@corabase/server-postgres";
import sendInvoice from "../functions/send-invoice";

const { db, connectionString } = createPostgresDatabaseConnection(process.env.DATABASE_URL!);
const database = createPostgresAdapter({ connection: db, connectionString });

// Values (new in 0.25): the key is the URL segment — /api/functions/send-invoice.
await initializeCorabaseBackend({ app, server, database, functions: { "send-invoice": sendInvoice } });

// Or every file in a directory, read into that same { name: app } shape:
//     functions: await loadFunctions(path.resolve("backend/functions"))
// Or the directory itself, which works on every version:
//     functionsDir: path.resolve("backend/functions")
```

Values let you generate a function, wrap one, or pick which to serve.
`functions: await loadFunctions(dir)` serves exactly what `functionsDir: dir`
serves; give one or the other — passing both `functions` and `functionsDir` is
refused at boot. `loadFunctions(dir, { onSkip })` reports each file it skipped
(a module-scope throw, a missing default export, `send.ts` beside `send.js`).
`loadFunctionsFromDirectory` and `loadFunctionsWithDiagnostics` are deprecated:
they still work, warn once per process, and `loadFunctions` replaces both.

### Mounting the functions router yourself (0.25+)

With `createCorabaseBackend`, the functions router is a route group you mount
where you want it. It carries its own auth context, so `getUser(c)`,
`getDriver(c)` and the `require*` guards work inside it at any path:

```typescript
import { createCorabaseBackend, loadFunctions, type HonoEnv } from "@corabase/server";
import { createPostgresAdapter, createPostgresDatabaseConnection } from "@corabase/server-postgres";
import { Hono } from "hono";

const { db, connectionString } = createPostgresDatabaseConnection(process.env.DATABASE_URL!);
const backend = await createCorabaseBackend({
    database: createPostgresAdapter({ connection: db, connectionString }),
    auth: { jwtSecret: process.env.JWT_SECRET! },
    functions: await loadFunctions("backend/functions"),
    provision: false   // the schema is already there; change nothing
});

const app = new Hono<HonoEnv>();
app.route("/hooks", backend.routes.functions());   // /hooks/send-invoice
```

Inside a function this backend serves, `corabase` (imported or from the
`defineFunction` context) is this backend, even with several backends in one
process (0.25+). Outside its requests, `corabase` is the process default: call
`setDefaultBackend(backend)` if code outside requests imports it.

## Creating a Function

Use `defineFunction` — it gives you a pre-typed Hono app plus the `corabase`
singleton, and returns exactly the app a hand-written `new Hono<HonoEnv>()`
would:

```typescript
// backend/functions/send-invoice.ts
import { defineFunction, requireAuth } from "@corabase/server/functions";

export default defineFunction((app, { corabase }) => {
    app.post("/", requireAuth, async (c) => {
        const { orderId, email } = await c.req.json();

        await corabase.email.send({
            to: email,
            subject: `Invoice for order ${orderId}`,
            html: "<p>Thanks for your order.</p>"
        });

        return c.json({ success: true, message: `Invoice sent to ${email}` });
    });

    app.get("/status/:id", requireAuth, (c) => {
        return c.json({ invoiceId: c.req.param("id"), status: "sent" });
    });
});
```

This auto-mounts as:
- `POST /api/functions/send-invoice`
- `GET /api/functions/send-invoice/status/:id`

The **filename** (without extension) becomes the route prefix.

## Factory Pattern

You can also export a factory function:

```typescript
// backend/functions/webhooks.ts
import { Hono } from "hono";
import type { HonoEnv } from "@corabase/server/functions";

export default function () {
    const app = new Hono<HonoEnv>();

    app.post("/stripe", async (c) => {
        const body = await c.req.text();
        // Verify Stripe signature, process event
        return c.json({ received: true });
    });

    app.post("/github", async (c) => {
        const payload = await c.req.json();
        // Process GitHub webhook
        return c.json({ received: true });
    });

    return app;
}
```

## Guarding Routes

> **🚨 CRITICAL FOR AGENTS: functions are PUBLIC by default.** The router parses
> the caller's token and puts the result in the context, but does not reject
> anonymous requests — webhook receivers have no token to send. Reading
> `getUser(c)` is **not** a check: an anonymous caller gets `undefined` and the
> handler runs anyway. Every route needs a deliberate decision.

```typescript
// backend/functions/admin-export.ts
import {
    defineFunction, requireAuth, requireAdmin, requireRole, requireDriver
} from "@corabase/server/functions";

export default defineFunction((app) => {
    // 401 for anonymous callers.
    app.get("/mine", requireAuth, async (c) => {
        // The request-scoped driver runs as the CALLER: RLS applies to them.
        // fetchCollection takes ONE object; the table goes in `path`. It returns
        // the rows GET /api/data/products returns: a relation only via `include`.
        const rows = await requireDriver(c).fetchCollection({
            path: "products",
            limit: 1000
        });
        return c.json({ data: rows });
    });

    // 401 anonymous, then 403 without the admin role. Order matters.
    app.get("/", requireAuth, requireAdmin, async (c) => {
        return c.json({ data: await requireDriver(c).fetchCollection({ path: "products" }) });
    });

    // Any one of the named roles.
    app.post("/publish", requireAuth, requireRole("editor", "admin"), (c) => c.json({ ok: true }));
});
```

### Scopes: `requireScope`, `hasScope`, `getScopes`

`requireAdmin` admits only the built-in `admin` role. When a narrower role or an
**API key** should reach a route, guard it with a **scope** instead — a built-in
one (`cron:write`, `users:read`, …) or an **app scope** the project declares under
`auth.scopes` on the users collection
(`"project:deploy": { label: "Deploy projects", target: "project" }`):

```typescript
// backend/functions/deploy.ts
import { defineFunction, requireAuth, requireScope, hasScope, getScopes } from "@corabase/server/functions";

export default defineFunction((app) => {
    // 403 SCOPE_MISSING (details.requiredScope) unless the caller holds
    // project:deploy, or project:deploy:<this project>.
    app.post("/:project", requireAuth, requireScope("project:deploy", c => c.req.param("project")), (c) => {
        return c.json({ deploying: c.req.param("project") });
    });

    app.get("/whoami", requireAuth, (c) => c.json({
        scopes: getScopes(c),                       // everything the caller holds
        canDeployP1: hasScope(c, "project:deploy", "p1")
    }));
});
```

- **Every signed-in person holds every app scope** (and the whole data plane), so
  for a person `requireScope("project:deploy")` authorizes nothing — still decide
  in the handler whether *this* person may deploy *this* project. The scope exists
  to **narrow API keys**: a key holding `project:deploy:p1` passes for `p1` only.
- An API key must also hold `functions:invoke` (or `functions:invoke:<name>`) or
  the functions router refuses it before your guard runs. People pass that check.
- A role may list app scopes and admin-plane scopes, never data-plane ones.
- These read the identity the router resolved. On a route registered on your own
  Hono app *outside* the Corabase routers, use `requireAuth` + `requireScope` from
  `@corabase/server` (the root), where `requireAuth` verifies the JWT itself.

Put guards in the **route's own middleware slot**, as above — not
`app.use("/*", requireAuth)`. `use()` covers only routes declared *below* it, so
a route appended later at the bottom of the file is silently unprotected.

## Reading the caller

Use the typed accessors, never a cast:

```typescript
import { defineFunction, getUser, getUserId, getRoles, isAdmin } from "@corabase/server/functions";

export default defineFunction((app) => {
    app.get("/me", (c) => {
        const user = getUser(c);            // { uid, roles, ...claims } | undefined
        if (!user) return c.json({ error: "Unauthorized" }, 401);
        return c.json({ uid: getUserId(c), roles: getRoles(c), admin: isAdmin(c) });
    });
});
```

`getUser` narrows whatever the middleware resolved: `uid` is a string, `roles` is
always an array. `getDriver(c)` / `requireDriver(c)` return the caller-scoped
driver; `getApiKey(c)` and `getRequestId(c)` are there too, and `getSignal(c)`, aborted when the request times out — pass it to `fetch`.

## SQL as the caller — `getSql(c)`

When the SDK cannot express a query or a write cleanly (a conditional upsert, a
compare-and-swap `UPDATE … WHERE rev = $3 RETURNING`, `count(*) FILTER (…)`, a
CTE), write the SQL — **as the caller**, never as the owner:

```typescript
import { defineFunction, getSql } from "@corabase/server/functions";

export default defineFunction((app) => {
    app.get("/stats", async (c) => {
        const sql = getSql(c);
        const rows = await sql(
            "SELECT lower(artist) AS artist, count(*) FILTER (WHERE liked) AS likes FROM songs WHERE lang = $1 GROUP BY 1",
            { params: [c.req.query("lang") ?? "en"] }
        );
        return c.json(rows);
    });
});
```

- It runs in the caller's transaction as `cora_user`, so the tables' policies
  decide every row — the same row-level security as `getDriver(c)`. A query
  that asks for every row gets the caller's.
- Read-only unless `{ write: true }`; a write still passes the insert/update
  policies.
- **The query text is yours; every value goes in `params`** (`$1`, `$2`, …).
  Never interpolate into the string. Identity lives in session settings, so a
  statement that could change them — `SET`, `RESET ROLE`, `set_config`,
  `pg_settings`, a second statement — is refused with `400 SQL_NOT_ALLOWED`.
- Held for it as for the SDK: a materialized view's `roles` (its rows live
  behind a gate in Postgres), tenant immutability (a trigger refuses the move,
  `TENANT_IMMUTABLE`, unless the caller has a `bypassRoles` role), and the
  server's functions (`cora.record_history`, `cora.enqueue_job` →
  `SQL_NOT_ALLOWED`). A column the caller may not read (`excludeFromApi`,
  `access.read`) is dropped from the result when the query names it plainly
  (`SELECT *`, an alias); a value computed from it is not caught — don't.
- Skipped, because it lives in Node: `beforeQuery`/`afterRead`, validation,
  save hooks, history.
- `corabase.sql()` is the other door: owner connection, **no** policies. Server
  work that needs every row only — crons, sweeps, migrations.

From a script, `openCorabase(...).withAuth(user)` returns `{ data, sql }` with
the same `sql`.

## Configuration — never at module scope

> **🚨 CRITICAL FOR AGENTS: never write `process.env.X` at the top of a function
> file.** It is evaluated when the file is *imported*. If the variable is unset,
> the import throws and the loader reports the whole file as a **skipped
> function** — the route 404s with the reason buried in a boot log. Read
> configuration inside the handler.

```typescript
import { defineFunction, requireEnv, lazyResource } from "@corabase/server/functions";

// Built once, on first use — not at import time.
const apiKey = lazyResource((env) => env.PRICING_API_KEY ?? "");

export default defineFunction((app) => {
    app.get("/price", async (c) => {
        const endpoint = requireEnv(c, "PRICING_API_URL");   // throws naming the variable
        const response = await fetch(endpoint, {
            headers: { authorization: `Bearer ${apiKey(c)}` }
        });
        return c.json(await response.json());
    });
});
```

`getEnv(c)` returns the whole bag; `env(c, "NAME")` one value (trimmed, blank =
unset). `cora doctor` reports module-scope reads.

## Work that outlives the response

> **🚨 CRITICAL FOR AGENTS: do not leave a floating promise.** Use
> `waitUntil(c, promise)`. A floating promise is dropped when the process shuts
> down mid-deploy; `waitUntil` is what a graceful shutdown waits for, and what an
> isolate-based host needs to keep the isolate alive past the response.

```typescript
import { defineFunction, requireAuth, waitUntil } from "@corabase/server/functions";

export default defineFunction((app, { corabase }) => {
    app.post("/orders", requireAuth, async (c) => {
        const order = await c.req.json();
        waitUntil(c, corabase.email.send({
            to: "warehouse@example.com",
            subject: `Order ${order.id}`,
            html: "<p>Pick and pack</p>"
        }));
        return c.json({ received: true });   // caller does not wait
    });
});
```

With no request to hand it (a module-level initialiser, a helper that routes
and crons share), call `waitUntil(promise)` with the work alone (0.29+). It is
still tracked for shutdown; only an isolate host's keep-alive needs `c`. In a
cron, job or queue handler, `await` the work instead. Work that takes minutes
belongs in a cron job or a job: shutdown waits for `waitUntil` work at most 5
seconds.

## Rate limits — `rateLimit` / `checkRateLimit`

> **IMPORTANT FOR AGENTS:** do not count calls in a module-scope `Map`. It only
> ever counts per process, so every replica (and every role in a split
> deployment) hands out its own allowance. Use the helpers, which count in the
> backend's own store.

```typescript
import { defineFunction, rateLimit, checkRateLimit } from "@corabase/server/functions";

export default defineFunction((app) => {
    // Middleware: answers 429 with Retry-After once the caller is over.
    app.post("/invite", rateLimit({ name: "invite", limit: 40, windowMs: 3_600_000 }), (c) => c.json({ ok: true }));

    // Inline: decide yourself, keyed by anything.
    app.post("/speak", async (c) => {
        const { allowed } = await checkRateLimit(c, { name: "speak", limit: 200, windowMs: 86_400_000, key: c.req.query("room") });
        return allowed ? c.json({ ok: true }) : c.json({ error: "limit reached" }, 429);
    });
});
```

Counts are per process by default and shared across replicas and roles with
`CORABASE_RATE_LIMIT_STORE=sql`. The default key is `clientAddress(c)`, the
caller's address by the `TRUSTED_PROXY_HOPS` rule the auth limiters use, never
a header the caller wrote; pass `key` to count per user, room or anything else (a function of `c` for the middleware, a string for `checkRateLimit`). `name` namespaces the count, so two limits on the same caller never share one.

### Use the `corabase` singleton for platform services — not raw SDKs

> **🚨 CRITICAL FOR AGENTS:** For data, storage, auth, and email inside a
> function/hook/job, use the configured platform services on the **`corabase`**
> singleton. **Never** import a cloud provider SDK directly to reimplement what
> the platform already provides.

```typescript
import { corabase } from "@corabase/server/functions";

await corabase.dataAsAdmin.table("orders").find({ where: { status: ["==", "paid"] } });
// `storage` is undefined when the deployment configured none — check it
// before you rely on it.
await corabase.storage?.putObject({ key, file });  // → storageUrl (gs://|s3://|local://)
await corabase.email.send({ to, subject, html: "<p>Thanks for your order.</p>" });
```

| Need | ✅ Use | ❌ Never import directly |
|------|--------|--------------------------|
| Object storage | `corabase.storage` (see **corabase-storage** skill) | `@aws-sdk/client-s3`, `@google-cloud/storage` |
| Database / collections | `corabase.dataAsAdmin` (or `requireDriver(c)`) | `pg`, `drizzle` clients by hand |
| Email | `corabase.email` | `nodemailer`, provider SDKs |
| Web Push to browsers | `corabase.push` | `web-push`, a hand-rolled VAPID signer |
| Auth / users | `corabase.auth` / `getUser(c)` | custom JWT parsing |

**Web Push (`corabase.push`).** Off until the backend has `push: true`
(`CORABASE_PUSH=true` on the managed runtime) and VAPID keys
(`CORABASE_VAPID_PUBLIC_KEY`, `CORABASE_VAPID_PRIVATE_KEY`, `CORABASE_VAPID_SUBJECT`;
outside production a pair is generated into `.corabase-dev-secrets.json`). Corabase
stores each browser's subscription in `cora.push_subscriptions` (a caller
reads and deletes only their own) and drops a browser its push service answers
404/410 for. The browser subscribes with `client.push.subscribe()` (see
**corabase-sdk**); the server sends:

```typescript
import { corabase } from "@corabase/server";

declare const userId: string, ids: string[];
const { sent, removed, failed } = await corabase.push.sendToUser(userId, { title: "Your order shipped", url: "/orders/42" }, { ttl: 3600, urgency: "high" });
// One message per browser, e.g. in its language:
await corabase.push.sendToUser(userId, (sub) => ({ title: sub.lang?.startsWith("es") ? "Enviado" : "Shipped" }));
// Exactly these browsers (ids from subscribe() / subscriptionsOf(userId)):
await corabase.push.sendToSubscriptions(ids, { title: "Time to play" });
```

The payload is whatever your service worker reads. `corabase.push.isConfigured()`
is `false` when push is off or has no keys; in production without keys every
send throws and `/api/push/*` answers `503 PUSH_NOT_CONFIGURED`. Keep your own
per-browser settings in a table keyed by the subscription id.

Importing a provider SDK hardcodes one backend, bypasses the app's config
(`STORAGE_TYPE`, `DATABASE_URL`, SMTP, …), and defeats the point of the platform.
The only code that touches provider SDKs is the adapters **inside**
`@corabase/server`.

### Reserved Identity Values in `c.get("user")`

The `user` object set by the auth middleware uses reserved values for system identities:

| Auth Method | `user.uid` | `user.roles` |
|---|---|---|
| JWT (end-user) | Real user ID | User's assigned roles |
| Service Key | `"service"` | `["admin"]` |
| Service API key | `"api-key:{id}"` | `["service", ...key.roles]` (e.g. `["service", "admin"]`) |
| Personal API key | the owner's uid | the owner's current roles |
| Anonymous | not set — `getUser(c)` is `undefined` | — (the request's driver is scoped as `{ uid: "anonymous", roles: ["anon"] }`) |

> **TIP:** Use these to differentiate internal vs. external callers in your custom functions:
> ```typescript
> app.get("/sensitive-data", requireAuth, (c) => {
>     const isInternal = getUserId(c) === "service" || isAdmin(c);
>     // Return full or masked data based on identity
>     return c.json({ full: isInternal });
> });
> ```

## Invoking Functions from the Frontend

> **CRITICAL FOR AGENTS**: When calling custom backend functions from the frontend, **ALWAYS** use `client.functions.invoke()`. **NEVER** use raw `fetch()`, manually construct URLs, or manually extract auth tokens from `localStorage`. The SDK handles all of this automatically.

The `@corabase/client` SDK provides a `functions` namespace that handles:
- **Automatic routing** — appends `/api/functions/{name}` to the client's configured `baseUrl`
- **Automatic authentication** — injects the current session's JWT into the `Authorization: Bearer` header
- **Standardized errors** — throws `CorabaseApiError` on non-2xx responses, matching the behavior of collection methods
- **401 retry** — automatically attempts token refresh on unauthorized responses

### Basic Usage

```typescript
// Invoke a function by name — auth token is injected automatically
const result = await client.functions.invoke<{ job: JobData }>('extract-job', {
    url: 'https://example.com/job-posting',
    html: htmlContent,
});
console.log(result.job.title);
```

### With Options

```typescript
// Custom HTTP method
const status = await client.functions.invoke<{ status: string }>('send-invoice', undefined, {
    method: 'GET',
    path: `status/${invoiceId}`,
});

// DELETE request
await client.functions.invoke('cleanup', { olderThan: '30d' }, {
    method: 'DELETE',
});
```

### TypeScript Generics

Use the generic type parameter to get full type safety on the response:

```typescript
interface ExtractResult {
    job: {
        title: string;
        company_name: string;
        description_md: string;
    };
}

const result = await client.functions.invoke<ExtractResult>('extract-job', { url });
// result.job.title is typed as string
```

### Error Handling

Errors follow the same pattern as collection methods:

```typescript
import { CorabaseApiError } from '@corabase/client';

try {
    const result = await client.functions.invoke('process-payment', { orderId });
} catch (err) {
    if (err instanceof CorabaseApiError) {
        console.error(`Status ${err.status}: ${err.message}`);
        // err.code and err.details are also available
    }
}
```

### ❌ Anti-Pattern — Do NOT Do This

```typescript
// WRONG: Manual fetch with manual URL and manual token extraction
const token = JSON.parse(localStorage.getItem('corabase_auth') || '{}').accessToken;
const res = await fetch(`${apiUrl}/api/functions/extract-job`, {
    method: 'POST',
    headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify({ url }),
});
```

### ✅ Correct Pattern

```typescript
// RIGHT: SDK handles URL, auth, Content-Type, and error handling
const result = await client.functions.invoke('extract-job', { url });
```

## Common Use Cases

- **Webhook handlers** — Stripe, GitHub, Slack, Twilio incoming webhooks
- **Payment processing** — Custom checkout or subscription logic
- **PDF/report generation** — Server-side document rendering
- **Third-party API integrations** — Proxy or aggregate external APIs
- **Custom auth flows** — Magic links, phone verification, SSO
- **Data export** — CSV/Excel downloads of collection data
- **Health checks** — Custom readiness/liveness probes

## Timeouts

A request to a function has 30 seconds, then answers `504 FUNCTION_TIMEOUT`
(the handler keeps running; pass `getSignal(c)` to `fetch` so outbound calls
stop). `functionsTimeoutMs` / `CORABASE_FUNCTIONS_TIMEOUT_MS` changes it for
every function, and `0` disables it. A function that waits on a slow service
declares its own, as the second argument of `defineFunction`:

```typescript no-verify
export default defineFunction((app) => {
    app.post("/", async (c) => c.json(await summarize(await c.req.json(), getSignal(c))));
}, { timeoutMs: 150_000 });
```

It replaces the server-wide timeout for that function only, longer or shorter,
and applies even where the server-wide one is `0`. The server caps it at
`CORABASE_FUNCTIONS_MAX_TIMEOUT_MS` (5 minutes by default); a function that asks
for more gets the cap.

## Logging

Import `logger` from `@corabase/server/functions`, not `console`:

```typescript no-verify
import { logger } from "@corabase/server/functions";

logger.info("charged", { orderId, amountCents });
```

It is the runtime's structured logger: one JSON line in production, carrying
the request's `requestId` and `uid` without passing them, and filtered by
`LOG_LEVEL`. `logger.child({ component: "billing" })` names a subsystem on
every line it writes. Methods: `debug`, `info`, `warn`, `error`.

## A SQL function is not a custom function — `defineRpc`

When the endpoint is one Postgres function, do not write a handler for it.
Declare it in `backend/schema/` and it is served at `POST /api/rpc/<name>`,
run as the caller under row-level security:

```typescript no-verify
// backend/schema/rpc.ts — exported from backend/schema/index.ts
import { defineRpc, json } from "@corabase/server/schema";

export const myTrips = defineRpc("my_trips", {
    access: "authenticated",                       // or "public": anyone, always rate-limited
    args: { limit: json.number().validate({ integer: true, max: 100 }) }
});

export const bookTrip = defineRpc("book_trip", {
    access: "authenticated",
    write: true,                                   // without it the call is read-only
    args: { trip_id: json.number().required() }
});
```

- The first argument is the function's name as Postgres stores it. `schema`
  defaults to `"public"`. The SQL function itself is yours to create, in a file
  under `backend/sql/` (see the **`corabase-backend-postgres`** skill).
- Only declared functions are callable; anything else answers `404 RPC_NOT_FOUND`.
  A declaration in `backend/schema/` that `index.ts` does not export stops the boot.
- `access` is required. `"authenticated"` is any caller with an identity (a
  session, a guest, an API key, the service key); an anonymous one gets `401`.
- The body is validated against `args` before the database sees it: an unknown
  key, a missing `.required()` argument or a wrong type is `400 VALIDATION_CONSTRAINT`.
- A function that writes without `write: true` fails with `500 RPC_READ_ONLY`.
- A `public` RPC is held to 120 calls a minute per caller unless it declares
  `rateLimit: { limit, windowMs }`.
- `RAISE EXCEPTION '…'` in the function answers `400 RPC_EXCEPTION` with that message.
- Call it with `corabase.rpc<T>("my_trips", { limit: 20 })`. Type the arguments
  with `RpcArgs<typeof myTrips>`, importing the declaration as a type only.

## File Discovery Rules

- Files must be `.ts` or `.js` (not `.d.ts`, not `.test.*`)
- `index.ts` / `index.js` are ignored
- **Top level only** — `functions/admin/users.ts` is compiled but never mounted. Flatten it (`admin-users.ts`)
- Each file's default export must be a Hono app or a factory returning one
- The loader uses duck-typing (`fetch()` + `routes` array) — any Hono-compatible instance works

## Runtime Portability

A function is a Hono app, and Hono runs everywhere. What pins a function to a
Node process is only what its own file imports and touches. None of this is a
restriction on what you may write — every deployment today is Node — but an
agent writing a new function should default to the portable choice, because it
costs nothing and cannot be retrofitted cheaply.

**Portable:** everything from `@corabase/server/functions`; `requireDriver(c)`
and `corabase.dataAsAdmin`; `corabase.auth`/`storage`/`email`; `fetch`, `URL`,
`crypto.subtle`, `TextEncoder`.

**Node-only:** `corabase.sql()` (owner TCP connection); a directly imported
`pg`/`drizzle-orm`/`mongodb` client; Node built-ins (`fs`, `path`, `node:crypto`,
`child_process`); packages built on them (`jsonwebtoken`, `nodemailer`, `sharp`,
`bcrypt`).

**Bugs on every runtime:** `process.env` at module scope; floating promises
instead of `waitUntil`; relying on a handler continuing after its request timed
out.

`runtimeKey()` / `isNodeRuntime()` let a function degrade rather than fail.
`cora build` records a per-function verdict in the bundle manifest and
`cora doctor` reports it without building.

## References

- **Documentation:** [corabase.dev/docs](https://corabase.dev/docs)
- **GitHub:** [github.com/corabase/corabase](https://github.com/corabase/corabase)
