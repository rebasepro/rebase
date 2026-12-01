# The `corabase` singleton

Once `initializeCorabaseBackend()` has completed — and inside every request, cron
run and job a backend serves — a server-side singleton is available. Which
backend it is depends on where it is read (0.25+): inside a request, cron run or
job, the backend serving it; anywhere else, the **process default**, which
`initializeCorabaseBackend` sets to its backend and `setDefaultBackend(backend)`
sets to one built with `createCorabaseBackend` (which sets nothing itself):

```typescript
import { corabase } from "@corabase/server";
```

> **WARNING FOR AGENTS:** The singleton is a **lazy proxy** — accessing it at module import time (top-level) will throw. Only use it inside request handlers, cron jobs, hooks, or functions that run after the server has started.

### How It Works

The singleton is a JavaScript `Proxy` object. Any property access on `corabase.*` is intercepted:
- Inside a request, cron run or job a backend serves, the access is forwarded to that backend's in-process client — the object it exposes as `backend.corabase`. `ctx.corabase` in a function or cron is the same object. Two backends in one process each see themselves (0.25+).
- Anywhere else it is forwarded to the process default's client (`setDefaultBackend`, or `initializeCorabaseBackend`).
- If there is neither, a descriptive error is thrown: `"corabase.<prop>: server not initialized yet"`. A script that built a backend with `createCorabaseBackend` either calls `setDefaultBackend(backend)` or uses `backend.corabase` directly.
- The proxy is **read-only** — attempting to assign `corabase.anything = value` throws.

The singleton has **two planes**, and they do not work the same way:

- **Data** (`corabase.dataAsAdmin`) is backed by the native DataDriver — no JSON
  serialization, no HTTP dispatch, no middleware. It is scoped once, at boot, as
  `{ uid: "service", roles: ["admin"] }`: **admin-scoped, not RLS-bypassing**.
- **Control plane** (`corabase.auth`, `corabase.admin`, `corabase.cron`,
  `corabase.functions`) reaches the backend's own routes in-process — no network
  hop, and wherever (or whether) the application mounted them — with an internal
  per-boot service key. Middleware your application added to its own Hono app
  does not run on these calls (0.25+; in 0.24 they went through the
  application's app). `corabase.storage` and `corabase.email` call their
  controllers directly.

`corabase.sql()` is the one unconditional bypass: owner connection, no policies.

### What It Exposes

The `corabase` singleton implements `CorabaseServerClient` — `CorabaseClient` narrowed
to the guarantees that always hold on a server, and with `data` **gone** so the
privileged plane has exactly one name. It is not there at runtime either:
`corabase.data` is `undefined`, in TypeScript and in plain JavaScript alike.

| Property | Type | Description |
|----------|------|-------------|
| `corabase.dataAsAdmin` | `CorabaseData` | Admin-level data access — scoped as `{ uid: "service", roles: ["admin"] }`, so RLS is **evaluated against that identity, not bypassed**. Use `corabase.dataAsAdmin.<slug>.find()`, `.findById(id)`, `.create()`, `.update()`, `.delete()` |
| `corabase.auth` | `AuthClient` | Authentication operations |
| `corabase.storage` | `StorageSource \| undefined` | File storage operations (the default source) |
| `corabase.bucket(source)` | `StorageSource` | The storage source a bucket handle (or key) names. **Always present** — with no storage configured it refuses with a message naming what to set |
| `corabase.email` | `EmailService` | Send emails. **Always present** — without SMTP, `send()` throws a message naming what to set, so ask `corabase.email.isConfigured()` rather than testing for the property |
| `corabase.admin` | `AdminAPI \| undefined` | User management API |
| `corabase.sql` | `(query, options?) => Promise<Record[]>` | Raw SQL. Always present server-side on SQL engines. Pass values via `options.params` and reference them as `$1`, `$2`, … Runs on the owner connection — this, not `dataAsAdmin`, is the unconditional RLS bypass |
| `corabase.baseUrl` | `string \| undefined` | The base HTTP URL of the backend |

### Usage Examples

```typescript
import { corabase } from "@corabase/server";

// In a cron job, custom function, or hook:

// Data operations (admin-level: RLS applies, evaluated as the `admin` role)
const { data: posts } = await corabase.dataAsAdmin.table("posts").find({ limit: 10 });
await corabase.dataAsAdmin.table("orders").create({ status: "pending", total: 99.99 });

// Send an email
await corabase.email.send({
    to: "admin@company.com",
    subject: "Daily Report",
    html: "<p>Today's summary...</p>",
});

// Execute raw SQL
if (corabase.sql) {
    const rows = await corabase.sql("SELECT count(*) FROM orders WHERE status = 'pending'");
}
```

### Testing

```typescript no-verify
import { _setCorabaseMock, _resetCorabaseMock } from "@corabase/server";

// Only works when NODE_ENV=test
beforeEach(() => {
    _setCorabaseMock({
        dataAsAdmin: mockDataLayer,   // the server singleton has no `data` key
        email: mockEmailService,
    });
});
afterEach(() => _resetCorabaseMock());
```

> **IMPORTANT FOR AGENTS:** `_setCorabaseMock()` and `_resetCorabaseMock()` throw if `NODE_ENV !== "test"`. This prevents accidental use in production.
