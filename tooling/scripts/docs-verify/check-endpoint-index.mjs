/**
 * The endpoint index names every route the server mounts.
 *
 * `backend/api.md` documents the *data* API — the CRUD routes a collection
 * generates — and the OpenAPI document describes the same set, because it is
 * generated from the collections. Everything else the backend mounts was
 * documented in prose, on the page that happened to be about it, or nowhere:
 * the whole `/api/admin/*` surface (api keys, backups, the RLS audit, the log
 * stream, the schema editor, the captured dev mail) had no index at all. A
 * reader with a token and a question — *what can this key reach* — had the
 * source.
 *
 * So: one table, `backend/endpoints.md`, and this, which compares it to the
 * routes the source actually registers.
 *
 * ## How the inventory is built
 *
 * Statically, in two halves, because Hono's own route list needs a booted app
 * and a database.
 *
 *   1. {@link MOUNTS} maps each `new Hono()` **receiver** to the prefix it is
 *      mounted at. It is hand-written — the mounts are conditional on
 *      `surfaces` and spread across three thousand lines — but it is *checked*:
 *      a `new Hono()` anywhere under `packages/server/src` that this map does
 *      not mention is a finding, so a new router cannot be added in silence.
 *   2. Inside each module, every `x.get("/path", …)` and friend on a mapped
 *      receiver is a route.
 *
 * The key is `<file>#<receiver>`, not the file, because the completeness rule
 * used to glob `**\/*route*.ts` — a filename test. `boot.ts`, `metrics/index.ts`,
 * `api/rest/api-generator.ts`, `functions/proxy.ts` and
 * `auth/reset-password-admin.ts` are all routers that are not called one, so the
 * gate printed "63/63" while `GET /livez` — the value of
 * `RUNTIME_LIVENESS_PATH`, and what five deploy guides tell an operator to probe
 * — was mounted and in no table. `init.ts` alone builds fourteen routers at
 * eleven different prefixes, which a file-keyed map cannot express at all.
 *
 * Route families whose paths come from data rather than from source — a
 * collection's CRUD, a project's custom functions — are one row each, marked as
 * such. Enumerating them would mean enumerating somebody's collections.
 */
import { readFileSync, globSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "..", "..", "..");
const PAGE = "website/src/content/docs/docs/backend/endpoints.md";
// The parser reads its reserved names from the one set `@corabase/common`
// shares with the SDK, which sends a filter on a column so named inside `?where=`.
const QUERY_PARSER = "packages/common/src/data/filter-dialect.ts";

/**
 * Every page that could declare a data-API query parameter, all six locales.
 *
 * A stale translation of a parameter table is the same lie in another language,
 * and the table this half of the guard exists for lived in five of them.
 */
const PARAM_DOC_GLOBS = [
    "website/src/content/docs/docs/**/*.md",
    "website/src/content/docs/docs/**/*.mdx",
    "website/src/content/docs/de/docs/**/*.md",
    "website/src/content/docs/es/docs/**/*.md",
    "website/src/content/docs/fr/docs/**/*.md",
    "website/src/content/docs/it/docs/**/*.md",
    "website/src/content/docs/pt/docs/**/*.md",
    "tooling/corabase-agent-skills/**/*.md"
];

/**
 * A table row that *declares* a query parameter: the first cell is a backticked
 * identifier and a later cell writes `?<that same identifier>=`.
 *
 * Narrow on purpose. `GET /api/data/products?price=gt.100` is a **column**
 * filter and correct — the parser falls through to a field filter for any key it
 * does not reserve (`query-parser.ts`), so the operator tables in `backend/filtering.md`
 * (`| `gt` | Greater than | `?price=gt.100` |`) must not be flagged. What is
 * never correct is a row saying "the parameter is called `filter`" when the
 * parser reserves no such key: `?filter=` was read as a filter on a column named
 * `filter`, matched nothing, and returned 200.
 */
const PARAM_ROW = /^\|\s*`([A-Za-z_$][\w$]*)`\s*\|/;

const GREEN = "[0;32m";
const RED = "[0;31m";
const DIM = "[2m";
const NC = "[0m";

/**
 * Where each `new Hono()` receiver is mounted, with `basePath` at `/api`.
 *
 * Keyed `<file>#<receiver>`: `create-backend.ts` builds fourteen routers at eleven
 * prefixes and `boot.ts` two at the root, so a file-keyed map cannot say where
 * any of them live. A module whose only router is a plain `const router = new
 * Hono()` still reads as one line.
 *
 * A `null` prefix means the receiver mounts nothing this index should carry —
 * a factory, a proxy, a stub whose only route is a catch-all error, or a family
 * whose paths come from a project's own data.
 */
const MOUNTS = new Map([
    ["packages/server/src/auth/routes.ts#router", "/api/auth"],
    ["packages/server/src/auth/api-keys/api-key-routes.ts#router", "/api/admin/api-keys"],
    ["packages/server/src/auth/jwks-routes.ts#router", "/.well-known"],
    ["packages/server/src/storage/routes.ts#router", "/api/storage"],
    ["packages/server/src/push/push-routes.ts#router", "/api/push"],
    ["packages/server/src/history/history-routes.ts#router", "/api/data"],
    ["packages/server/src/cron/cron-routes.ts#router", "/api/admin/cron"],
    ["packages/server/src/backup/backup-routes.ts#router", "/api/admin/backups"],
    ["packages/server/src/storage/maintenance-routes.ts#router", "/api/admin/storage"],
    ["packages/server/src/api/schema-editor-routes.ts#router", "/api/admin/schema-editor"],
    ["packages/server/src/api/live-schema-routes.ts#router", "/api/admin/schema"],
    ["packages/server/src/ui-config/ui-config-routes.ts#router", "/api/admin/ui-config"],
    ["packages/server/src/api/logs-routes.ts#app", "/api/admin/logs"],
    ["packages/server/src/api/contract-routes.ts#router", "/api/meta"],
    // `GET /api/schema/tables` — the table descriptors, redacted per caller.
    // Mounted beside `/api/meta` under the same `surfaces.meta` switch.
    ["packages/server/src/api/schema-tables-routes.ts#router", "/api/schema"],
    ["packages/server/src/api/sql-export-routes.ts#router", "/api/admin/sql"],
    ["packages/server/src/api/sql-snippet-routes.ts#router", "/api/admin/sql/snippets"],
    ["packages/server/src/auth/rls-simulator-routes.ts#router", "/api/admin/rls-simulator"],
    ["packages/server/src/api/branch-routes.ts#router", "/api/admin/branches"],
    // These four build no router of their own: `createAuthRoutes` passes them
    // its own, so they register on the caller's `router` and share its prefix.
    ["packages/server/src/auth/mfa-routes.ts#router", "/api/auth"],
    ["packages/server/src/auth/session-routes.ts#router", "/api/auth"],
    ["packages/server/src/auth/magic-link-routes.ts#router", "/api/auth"],
    ["packages/server/src/auth/otp-routes.ts#router", "/api/auth"],
    ["packages/server/src/auth/device-login-routes.ts#router", "/api/auth"],
    // The built-in adapter's admin half, mounted by `createAdminRoutes`.
    ["packages/server/src/auth/admin-users-route.ts#router", "/api/admin"],
    ["packages/server/src/auth/admin-roles-route.ts#router", "/api/admin"],
    // Named for what it does rather than for being a router. The old glob was
    // `**/*route*.ts`, so this file — which mounts a real admin route — was
    // invisible to the completeness rule that was supposed to catch it.
    ["packages/server/src/auth/reset-password-admin.ts#router", "/api/admin"],
    // `GET /auth/scopes`: the scope catalogue and what the caller holds.
    ["packages/server/src/auth/scope-routes.ts#router", "/api/auth/scopes"],

    // ── The root app ──────────────────────────────────────────────────────
    // `boot.ts` builds the runtime's own Hono app twice: once for a backend
    // bundle and once for a static-app bundle. Both mount `/livez` and
    // `/health` at the root, outside `basePath`, because that is where an
    // orchestrator probes. `RUNTIME_LIVENESS_PATH` is `/livez`, and five deploy
    // guides tell operators to use it.
    ["packages/server/src/boot/boot.ts#app", ""],
    ["packages/server/src/metrics/index.ts#router", "/metrics"],

    // ── The MCP surface (opt-in, CORABASE_MCP_ENABLED) ──────────────────────
    // Three routers, two prefixes. The well-known metadata mounts at the ROOT
    // rather than under `basePath` because RFC 8414 and RFC 9728 define those
    // paths relative to the origin — the same reason `jwks.json` sits there —
    // and a client fetches them before it holds any token.
    ["packages/server/src/mcp/mcp-routes.ts#wellKnown", ""],
    ["packages/server/src/mcp/mcp-routes.ts#router", "/mcp"],
    ["packages/server/src/mcp/oauth-routes.ts#router", "/api/oauth"],

    // Zero-code BaaS admin surfaces (`packages/server/src/baas/*`).
    ["packages/server/src/baas/db-admin-routes.ts#router", "/api/admin/db"],
    // `mountTableRoutes` adds the per-table routes to the db admin router itself.
    ["packages/server/src/baas/db-table-routes.ts#router", "/api/admin/db"],
    ["packages/server/src/baas/db-insights-routes.ts#router", "/api/admin/db/insights"],
    ["packages/server/src/baas/db-catalog-routes.ts#router", "/api/admin/db/catalog"],
    ["packages/server/src/baas/roles-and-crons-store.ts#rolesRouter", "/api/admin/roles"],
    ["packages/server/src/baas/roles-and-crons-store.ts#cronJobsRouter", "/api/admin/cron/jobs"],
    ["packages/server/src/baas/storage-policies-store.ts#router", "/api/admin/storage/policies"],
    ["packages/server/src/baas/webhooks-store.ts#router", "/api/admin/webhooks"],

    // ── backend/create-backend.ts, one line per router ────────────────────
    // `createCorabaseBackend` builds them; `mount()` puts them where
    // `initializeCorabaseBackend` always did, which is the layout this index
    // documents. The personal-key router is assigned to a `let` declared
    // earlier, so the scan does not see it build one: its routes are listed in
    // EXTRA_ROUTES — see there.
    ["packages/server/src/backend/create-backend.ts#schemaEditorRouter", "/api/admin/schema-editor"],
    ["packages/server/src/backend/create-backend.ts#liveSchemaRouter", "/api/admin/schema"],
    ["packages/server/src/backend/create-backend.ts#uiConfigRouter", "/api/admin/ui-config"],
    ["packages/server/src/backend/create-backend.ts#storageRouter", "/api/storage"],
    ["packages/server/src/backend/create-backend.ts#dataRouter", "/api/data"],
    ["packages/server/src/backend/create-backend.ts#dataSurface", null],
    ["packages/server/src/backend/create-backend.ts#reloadRouter", "/api/admin/schema/reload"],
    ["packages/server/src/backend/create-backend.ts#dbRouter", "/api/admin/db"],
    ["packages/server/src/backend/create-backend.ts#rRouter", "/api/admin/roles"],
    ["packages/server/src/backend/create-backend.ts#spRouter", "/api/admin/storage/policies"],
    ["packages/server/src/backend/create-backend.ts#whRouter", "/api/admin/webhooks"],
    ["packages/server/src/backend/create-backend.ts#functionsRouter", "/api/functions"],
    ["packages/server/src/backend/create-backend.ts#cronRouter", "/api/admin/cron"],
    ["packages/server/src/backend/create-backend.ts#backupRouter", "/api/admin/backups"],
    ["packages/server/src/backend/create-backend.ts#maintenanceRouter", "/api/admin/storage"],
    ["packages/server/src/backend/create-backend.ts#rlsAuditRouter", "/api/admin/rls-audit"],
    ["packages/server/src/backend/create-backend.ts#rlsSimulatorRouter", "/api/admin/rls-simulator"],
    ["packages/server/src/backend/create-backend.ts#sqlExportRouter", "/api/admin/sql"],
    ["packages/server/src/backend/create-backend.ts#sqlSnippetsRouter", "/api/admin/sql/snippets"],
    ["packages/server/src/backend/create-backend.ts#branchRouter", "/api/admin/branches"],
    ["packages/server/src/backend/create-backend.ts#devMailRouter", "/api/admin/dev/emails"],
    ["packages/server/src/backend/create-backend.ts#logsRouter", "/api/admin/logs"],
    ["packages/server/src/backend/create-backend.ts#contractRouter", "/api/meta"],
    // `group()` composes every route group: a router (`composed`) that only
    // `use`s the backend's services and `route`s the group's handlers. The one
    // literal route a group registers itself is the auth group's `GET /config`.
    ["packages/server/src/backend/create-backend.ts#composed", null],
    ["packages/server/src/backend/create-backend.ts#authGroup", "/api/auth"],
    // Stubs: one `all("/*")` that answers with the reason the surface is off.
    // A 501 explaining itself is not an endpoint anyone looks up.
    ["packages/server/src/backend/create-backend.ts#unconfigured", null],
    ["packages/server/src/backend/create-backend.ts#storageStub", null],
    ["packages/server/src/backend/create-backend.ts#emptyDataStub", null],

    // ── Families and machinery ────────────────────────────────────────────
    // Every route's path is a collection slug or a function name, so it comes
    // from a project's data rather than from this source. The index carries one
    // row for each family instead; enumerating them would mean enumerating
    // somebody's collections.
    ["packages/server/src/functions/function-routes.ts#router", null],
    // `POST /api/rpc/<name>`: one route per `defineRpc` the project declares.
    ["packages/server/src/rpc/rpc-routes.ts#router", null],
    ["packages/server/src/api/rest/api-generator.ts#this.router", null],
    // Live schema editing's stand-in for the data group: it re-mounts the
    // regenerated per-table routes above, so it has no path of its own.
    ["packages/server/src/backend/replaceable-routes.ts#router", null],
    // The router a *project's* own `defineFunction` returns, and the proxy that
    // forwards to a functions process. Neither has a path of its own.
    ["packages/server/src/functions/define-function.ts#app", null],
    // The same, wrapped to declare the function's own `timeoutMs`.
    ["packages/server/src/functions/define-function.ts#declared", null],
    ["packages/server/src/functions/proxy.ts#router", null],
    // `deprecatedAlias`'s forwarder, and the adapter's optional extra
    // router: both re-serve routes that are already counted where they are
    // defined.
    ["packages/server/src/api/mount.ts#alias", null],
    ["packages/server/src/auth/builtin-auth-adapter.ts#router", null]
]);

/**
 * A `new Hono()` and the name it is assigned to.
 *
 * `const router = new Hono<HonoEnv>()`, `this.router = new Hono()`. An
 * unassigned `new Hono()` — `root-error-handler.ts` builds one only to read its
 * default error handler off it — has no receiver and registers nothing.
 */
const ROUTER = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new Hono|(this\.[A-Za-z_$][\w$]*)\s*=\s*new Hono/g;

/**
 * A route registration: `router.get("/path", …)`.
 *
 * The receiver is captured and filtered, because Hono's *context* has a `get`
 * with the same shape — `c.get("user")` reads a context variable and is not a
 * route. Left in, it produced twenty phantom endpoints with names like
 * `/api/authuser`, which is the sort of finding that gets a gate ignored.
 */
const METHOD = /\b((?:this\.)?[A-Za-z_$][\w$]*)\.(get|post|put|patch|delete|options|head|all)\(\s*["'`](\/[^"'`]*)["'`]/g;

/** Receivers that are a Hono context, not a router. */
const NOT_A_ROUTER = new Set(["c", "ctx", "context"]);

/**
 * Routes registered on an app that was handed in, at an interpolated prefix.
 *
 * `init/docs.ts` does `app.get(\`${basePath}/docs\`, …)` on the caller's app,
 * and `init.ts` once did the same for `/auth/config` (the auth group now
 * registers it, and the scan sees it there too): there is no `new Hono()` to key a
 * MOUNTS entry on and no literal path for {@link METHOD} to find, so the scan
 * cannot see them. They are real routes a docs table may name, so they are
 * listed rather than left to be reported as fiction.
 */
const EXTRA_ROUTES = [
    { method: "GET", path: "/api/docs" },
    { method: "GET", path: "/api/swagger" },
    { method: "GET", path: "/api/auth/config" },
    // A person's own API keys. `createPersonalKeyRoutes` builds its router in
    // `api-key-routes.ts` under the same receiver name as the service-key
    // routes, so MOUNTS — keyed by file and receiver — reads its paths under
    // `/api/admin/api-keys`; the auth group mounts it at `/auth/keys`.
    { method: "GET", path: "/api/auth/keys" },
    { method: "POST", path: "/api/auth/keys" },
    { method: "DELETE", path: "/api/auth/keys/:id" },
    // The admin panel's MCP endpoint (`mcp/admin-apps-mcp.ts`, experimental).
    // `createAdminAppsMcpRoutes` builds it with `createMcpRoutes`, whose
    // router MOUNTS reads under `/mcp`; `create-backend.ts` mounts it at
    // `${basePath}${ADMIN_APPS_MCP_PATH}`.
    { method: "POST", path: "/api/admin/apps/mcp" }
];

/**
 * The data API's routes whose *tail* is static even though their prefix is not.
 *
 * `api-generator.ts` registers everything on `` `${basePath}/…` ``, where
 * `basePath` is a collection's slug. {@link MOUNTS} therefore maps it to `null`
 * — no prefix this source can know — and {@link METHOD} cannot see the paths
 * anyway, because it requires a literal `/` right after the quote and these
 * start with `${`.
 *
 * Between them those two facts meant the data API contributed **no routes at
 * all** to the completeness check, and six of them were missing from the index
 * for it to catch: `/count`, `/aggregate`, the deprecated `PUT /:id`, and the
 * whole bulk-write surface (`POST` and `PATCH /bulk`, `POST /bulk/delete`) —
 * three routes that write, in a table whose first line calls itself every route
 * the server mounts.
 *
 * The prefix is unknowable; the tail is not. Each one is checked as
 * `/api/data/:slug<tail>`, which is how the index writes the family.
 */
const DATA_FAMILY = {
    file: "packages/server/src/api/rest/api-generator.ts",
    prefix: "/api/data/:slug",
    /** `` this.router.get(`${basePath}/count`, … ``, capturing method and tail. */
    pattern: /this\.router\.(get|post|put|patch|delete)\(\s*`\$\{basePath\}([^`]*)`/g
};

/**
 * Prefixes whose paths come from a project's data, not from this source.
 *
 * A collection's CRUD and a project's custom functions are registered from
 * whatever the project declares, so no static scan can enumerate them and a
 * documented `/api/data/:slug` row cannot be resolved against a route table.
 * The data API is checked against the source by the OpenAPI parity gate
 * instead; this one only has to stop treating those rows as fiction.
 */
const DATA_DRIVEN_PREFIXES = ["/api/data", "/api/functions", "/api/rpc"];

/**
 * A docs table row that names an endpoint: `| \`GET\` | \`/api/…\` | … |`.
 *
 * Backticks optional on both cells, because five locales' translators do not
 * agree about them. A row whose path cell is not a path is not a finding — it
 * is a table about something else that happens to start with a method-shaped
 * word.
 */
const ENDPOINT_ROW =
    /^\|\s*`?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)`?\s*\|\s*`?(\/[^|`\s]*)`?\s*\|/;

/** Every docs page, in every locale, that could carry an endpoint table. */
const ENDPOINT_DOC_GLOBS = [
    "website/src/content/docs/docs/**/*.md",
    "website/src/content/docs/docs/**/*.mdx",
    "website/src/content/docs/de/docs/**/*.md",
    "website/src/content/docs/es/docs/**/*.md",
    "website/src/content/docs/fr/docs/**/*.md",
    "website/src/content/docs/it/docs/**/*.md",
    "website/src/content/docs/pt/docs/**/*.md"
];

/** A path segment that stands for anything: `:id`, `*`, `{id}`, `<key>`. */
const isWildcardSegment = (segment) =>
    segment === "*" || /^[:{<]/.test(segment);

/**
 * Does a documented path resolve to a mounted one?
 *
 * Segment by segment, with either side's parameter matching the other's
 * anything — the docs write `:path` where the router writes `*`, and `:slug`
 * where it writes `:collection`. A trailing `*` on the mounted side swallows
 * the rest, which is how `/api/storage/file/*` serves `products/a.jpg`.
 */
function pathResolves(documented, mounted) {
    const want = documented.split("/").filter(Boolean);
    const have = mounted.split("/").filter(Boolean);
    for (let i = 0; i < have.length; i++) {
        if (have[i] === "*") return want.length >= i;
        if (i >= want.length) return false;
        if (have[i] === want[i]) continue;
        if (isWildcardSegment(have[i]) || isWildcardSegment(want[i])) continue;
        return false;
    }
    return want.length === have.length;
}

/**
 * Hono answers HEAD by dispatching the GET handler (`hono-base.js`), so a table
 * documenting `HEAD /api/storage/tus/:id` — which is what the TUS protocol
 * calls it — is describing the registered GET route, not a missing one.
 */
const methodMatches = (documented, mounted) =>
    mounted === "ALL" || mounted === documented || (documented === "HEAD" && mounted === "GET");

export function checkEndpointIndex(root = DEFAULT_ROOT) {
    const findings = [];

    // ── the map covers every router in the server ─────────────────────────
    // Every `.ts`, not `**/*route*.ts`: the old glob was a filename test, and
    // `boot.ts`, `metrics/index.ts` and `api-generator.ts` are routers that are
    // not called one.
    const modules = globSync("packages/server/src/**/*.ts", { cwd: root })
        .filter(f => !/\.test\.ts$|(^|\/)test\//.test(f))
        .sort();
    /** @type {Map<string, string[]>} receivers declared per file */
    const receivers = new Map();
    for (const file of modules) {
        const source = readFileSync(path.join(root, file), "utf8");
        if (!source.includes("new Hono")) continue;
        const names = [...new Set(
            [...source.matchAll(ROUTER)].map(m => m[1] || m[2])
        )];
        if (names.length === 0) continue;   // an unassigned `new Hono()`
        receivers.set(file, names);
        for (const name of names) {
            if (MOUNTS.has(`${file}#${name}`)) continue;
            findings.push({
                kind: "unmapped",
                message:
                    `${file} builds a router \`${name}\` and MOUNTS does not say where it is ` +
                    "mounted — add `" + `${file}#${name}` + "` (or `null` if it mounts nothing), " +
                    "so the index cannot miss a surface."
            });
        }
    }

    // ── the routes each mapped receiver registers ─────────────────────────
    /** @type {Set<string>} */
    const routes = new Set();
    /** @type {{method: string, path: string}[]} every route with its method */
    const routeSpecs = [];
    for (const [key, prefix] of MOUNTS) {
        const [file, receiver] = key.split("#");
        let source;
        try {
            source = readFileSync(path.join(root, file), "utf8");
        } catch {
            findings.push({
                kind: "gone",
                message: `MOUNTS names ${file}, which does not exist — delete the entry or fix the path.`
            });
            continue;
        }
        // A receiver is either built here or handed in: `createAuthRoutes`
        // passes its own router to `mfa-routes.ts` and friends, which register
        // on it and return nothing. Both are real; a name that is neither is a
        // stale entry.
        const built = (receivers.get(file) || []).includes(receiver);
        const escaped = receiver.replace(/\./g, "\\.");
        const registersOn = new RegExp(
            `\\b${escaped}\\.(get|post|put|patch|delete|all|use|route)\\(`
        ).test(source);
        if (!built && !registersOn) {
            findings.push({
                kind: "gone",
                message:
                    `MOUNTS names ${key}, and ${file} neither builds a router by that name nor ` +
                    "registers anything on one — delete the entry or fix the receiver."
            });
            continue;
        }
        if (prefix === null) continue;
        for (const m of source.matchAll(METHOD)) {
            if (NOT_A_ROUTER.has(m[1])) continue;
            if (m[1] !== receiver) continue;
            // An interpolated segment is a family — the OAuth provider routes
            // are registered in a loop over the configured providers — so it
            // becomes a parameter, which is how the index writes it.
            const sub = m[3].replace(/\$\{[^}]*\}/g, ":provider");
            // `all("/*")` is a fallback, not an endpoint: every admin surface
            // that can be switched off mounts one so a disabled feature answers
            // 501 with its reason instead of a 404 that reads as a broken
            // deploy. There is nothing for a reader to look up.
            if (m[2] === "all" && sub === "/*") continue;
            const full = (prefix + (sub === "/" ? "" : sub)) || "/";
            routes.add(full);
            routeSpecs.push({ method: m[2].toUpperCase(), path: full });
        }
    }
    // The data API's static tails, which no MOUNTS prefix can reach.
    const dataSource = readFileSync(path.join(root, DATA_FAMILY.file), "utf8");
    let dataTails = 0;
    for (const m of dataSource.matchAll(DATA_FAMILY.pattern)) {
        const full = DATA_FAMILY.prefix + m[2];
        dataTails += 1;
        routes.add(full);
        routeSpecs.push({ method: m[1].toUpperCase(), path: full });
    }
    // The generator is the data API. If it ever stops matching, this check goes
    // back to being blind to the surface it was blind to before, silently.
    if (!dataTails) {
        findings.push({
            kind: "gone",
            message:
                `${DATA_FAMILY.file} registered no \`\${basePath}\` routes — the data API is ` +
                "no longer being read, so nothing is checking it."
        });
    }

    for (const extra of EXTRA_ROUTES) {
        routes.add(extra.path);
        routeSpecs.push(extra);
    }

    if (routes.size === 0) {
        throw new Error("Extracted no routes at all — the guard is checking nothing.");
    }

    // ── every one of them is in the table, under its own method ───────────
    //
    // Keyed `METHOD path`, and read from the table's rows. This used to collect
    // every backticked path anywhere on the page and compare paths only, so a
    // route was "in the index" as soon as another method on the same path was:
    // `DELETE /api/admin/dev/emails` and `OPTIONS /api/storage/tus` were
    // undocumented with the gate green. The routes in EXTRA_ROUTES — which the
    // scan cannot see, and which are listed precisely because they are real —
    // were never checked for completeness at all, and `GET /api/auth/config`
    // was in no table.
    const page = readFileSync(path.join(root, PAGE), "utf8");
    const documentedRows = new Set();
    for (const line of page.split("\n")) {
        const row = line.match(ENDPOINT_ROW);
        if (!row) continue;
        documentedRows.add(`${row[1]} ${row[2].split("?")[0].replace(/\/$/, "") || "/"}`);
    }

    const specs = new Map();
    for (const spec of routeSpecs) specs.set(`${spec.method} ${spec.path}`, spec);
    for (const [key, spec] of [...specs].sort(([a], [b]) => a.localeCompare(b))) {
        // An `all(…)` route answers every method; one row for its path is enough.
        const documented = spec.method === "ALL"
            ? [...documentedRows].some(row => row.slice(row.indexOf(" ") + 1) === spec.path)
            : documentedRows.has(key);
        if (documented) continue;
        findings.push({ kind: "missing", message: `${key} is mounted and not in the index` });
    }

    // ── and every documented endpoint row resolves to a mounted route ─────
    //
    // The other direction, and the one that was missing: `backend/storage.md`
    // told readers to `GET /api/storage/files/:path` for three releases. The
    // route is `/api/storage/file/*` — singular — so every reader who followed
    // the table got a `404 text/plain` from a server that was working fine, in
    // six languages. Nothing compared the table to the router.
    let endpointRows = 0;
    const endpointFiles = [...new Set(ENDPOINT_DOC_GLOBS.flatMap(g => globSync(g, { cwd: root })))].sort();
    for (const file of endpointFiles) {
        const lines = readFileSync(path.join(root, file), "utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
            const row = lines[i].match(ENDPOINT_ROW);
            if (!row) continue;
            const method = row[1];
            // A query string is not part of the route: the table documents
            // `?storageId=<key>` on the same path as the plain form.
            const documentedPath = row[2].split("?")[0].replace(/\/$/, "") || "/";
            if (!documentedPath.startsWith("/")) continue;
            endpointRows += 1;
            if (DATA_DRIVEN_PREFIXES.some(p => documentedPath === p || documentedPath.startsWith(`${p}/`))) continue;
            const resolved = routeSpecs.some(
                spec => methodMatches(method, spec.method) && pathResolves(documentedPath, spec.path)
            );
            if (resolved) continue;
            const samePath = routeSpecs.filter(spec => pathResolves(documentedPath, spec.path));
            findings.push({
                kind: "route",
                message:
                    `${file}:${i + 1} documents \`${method} ${row[2]}\`, which the server does not mount. ` +
                    (samePath.length
                        ? `That path answers ${[...new Set(samePath.map(s => s.method))].sort().join(", ")}.`
                        : "No mounted route has that path — a reader following this row gets a 404.")
            });
        }
    }
    if (endpointRows === 0) {
        throw new Error("Found no documented endpoint rows at all — the guard is checking nothing.");
    }

    // ── every declared query parameter is one the parser reserves ─────────
    const parser = readFileSync(path.join(root, QUERY_PARSER), "utf8");
    const reservedLine = parser.match(/const RESERVED_QUERY_KEYS: ReadonlySet<string> = new Set\(\[([^\]]*)\]/);
    if (!reservedLine) {
        throw new Error(`Could not read RESERVED_QUERY_KEYS out of ${QUERY_PARSER} — the guard is checking nothing.`);
    }
    const reserved = new Set([...reservedLine[1].matchAll(/"([^"]+)"/g)].map(m => m[1]));
    if (reserved.size === 0) {
        throw new Error(`RESERVED_QUERY_KEYS parsed empty in ${QUERY_PARSER} — the guard is checking nothing.`);
    }

    let paramRows = 0;
    const paramFiles = [...new Set(PARAM_DOC_GLOBS.flatMap(g => globSync(g, { cwd: root })))].sort();
    for (const file of paramFiles) {
        if (/CHANGELOG\.md$/.test(file)) continue;
        const lines = readFileSync(path.join(root, file), "utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
            const row = lines[i].match(PARAM_ROW);
            if (!row) continue;
            const name = row[1];
            if (!lines[i].includes(`?${name}=`)) continue;
            paramRows += 1;
            if (reserved.has(name)) continue;
            findings.push({
                kind: "param",
                message:
                    `${file}:${i + 1} declares a query parameter \`${name}\`, which ` +
                    `RESERVED_QUERY_KEYS does not contain. The parser reads an unreserved key as a ` +
                    `filter on the column of that name, so \`?${name}=\` returns 200 and matches ` +
                    "nothing. Reserved: " + [...reserved].join(", ") + "."
            });
        }
    }

    return { findings, routes: routes.size, modules: receivers.size, paramRows, reserved: reserved.size, endpointRows };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    let result;
    try {
        result = checkEndpointIndex();
    } catch (error) {
        console.error(`${RED}✗ ${error.message}${NC}`);
        process.exit(2);
    }
    if (!result.findings.length) {
        console.log(
            `${GREEN}\u2713 All ${result.routes} mounted route(s) are in the endpoint index, all ` +
            `${result.endpointRows} documented endpoint row(s) resolve to one of them, and all ` +
            `${result.paramRows} declared query parameter(s) are among the ${result.reserved} the parser reserves.${NC}`
        );
        process.exit(0);
    }
    console.error(`${RED}✗ ${result.findings.length} finding(s):${NC}`);
    for (const f of result.findings) console.error(`  ${RED}${f.kind}${NC} ${DIM}${f.message}${NC}`);
    process.exit(1);
}
