/**
 * What PGlite can and cannot do as a development database, measured rather
 * than assumed.
 *
 * Everything in this directory is shaped by four facts, each established by
 * running it against `@electric-sql/pglite` 0.5.6 and
 * `@electric-sql/pglite-socket` 0.2.9 rather than by reading their docs. They
 * are recorded here because two of them are silent failures — the kind that
 * make a developer lose an evening to a feature that reports success and does
 * nothing.
 *
 * 1. **It is really PostgreSQL 18.3.** `select version()` over the socket
 *    returns `PostgreSQL 18.3 (PGlite 0.5.6) on wasm32`, which is the same
 *    major as the `postgres:18-alpine` the eject template ships. So a dev
 *    database here and a compose database there are the same Postgres, and
 *    schema behaviour does not diverge between them.
 *
 * 2. **`pg_trgm` and `unaccent` are available**, which is what search
 *    collections need. They are not installed by a bare `CREATE EXTENSION`,
 *    though — PGlite ships them as separate bundles that must be passed to the
 *    constructor, and without that `CREATE EXTENSION pg_trgm` fails with
 *    `extension "pg_trgm" is not available`. {@link PGLITE_EXTENSIONS} is that
 *    list, and it has to stay in step with what the schema generator emits.
 *
 * 3. **RLS is enforced exactly as it is on a real server.** With
 *    `SET LOCAL ROLE "cora_user"` inside a transaction — which is how
 *    `PostgresBackendDriver` isolates every request — `current_user` becomes
 *    the restricted role, `session_user` stays the owner, and a policy using
 *    `current_setting('app.tenant')` filters rows correctly, including under
 *    `FORCE ROW LEVEL SECURITY`. Measured: an owner saw 3 rows and the
 *    role-switched transaction saw 2, with the cross-tenant probe returning 0.
 *    This is the one that mattered most: a dev database that quietly failed to
 *    apply RLS would give false confidence about the product's central claim.
 *
 * 4. **Concurrency is the real limit, and it fails badly.** PGlite is a single
 *    session, and `PGLiteSocketServer` multiplexes connections onto it. Two
 *    pooled clients that hold *overlapping transactions* deadlock — not error,
 *    hang — which is precisely what a request-per-transaction server does under
 *    any concurrent load. {@link MANAGED_POOL_MAX} is the answer: one client
 *    connection, so requests queue in the pool instead of deadlocking in the
 *    multiplexer. Measured: with a pool of 1, four concurrent queries and a
 *    role-switched RLS transaction all pass; with a pool of 5 the same script
 *    hangs indefinitely.
 *
 * 5. **LISTEN/NOTIFY needed repairing, and now works.** A notification is an
 *    asynchronous message with no request to answer, and the multiplexer hands
 *    it to whichever socket is reading rather than to the one that issued
 *    `LISTEN` — so a dedicated listener connection, which is exactly how the
 *    realtime engine works, received nothing while the *writer* received
 *    notifications it never asked for. `notification-proxy.ts` corrects that by
 *    copying every `NotificationResponse` frame to every client, which for a
 *    single-session database is simply the truth. Realtime therefore works
 *    against the managed database, with no change to the server: it does
 *    ordinary `LISTEN` over ordinary libpq.
 */

/** One extension bundle, and where to import it from. */
export interface PgliteExtension {
    /** The name `CREATE EXTENSION` uses, and the key PGlite is handed. */
    name: string;
    /** Module the bundle is imported from. */
    module: string;
    /** The named export carrying the bundle. */
    export: string;
}

/**
 * Extensions to hand PGlite's constructor.
 *
 * `CREATE EXTENSION` alone cannot install these — PGlite resolves them from
 * bundles supplied at construction time, so anything missing here is missing
 * from the database no matter what the migration says.
 *
 * The module is spelled out per extension rather than derived from the name,
 * because they do not all live in the same place: the two contrib ones are
 * subpaths of PGlite itself, and pgvector is a package of its own. Deriving the
 * path is what left `vector` off this list — `@electric-sql/pglite/contrib/vector`
 * does not exist, so a project declaring a `{ type: "vector" }` property could
 * not use the managed dev database at all.
 */
export const PGLITE_EXTENSIONS: readonly PgliteExtension[] = [
    { name: "pg_trgm", module: "@electric-sql/pglite/contrib/pg_trgm", export: "pg_trgm" },
    { name: "unaccent", module: "@electric-sql/pglite/contrib/unaccent", export: "unaccent" },
    { name: "vector", module: "@electric-sql/pglite-pgvector", export: "vector" }
];

/**
 * Client connections the managed database tolerates: exactly one.
 *
 * Not a tuning choice. Two concurrent transactions over the socket
 * multiplexer deadlock, and a request-per-transaction server produces those
 * the moment two requests overlap. One connection converts that deadlock into
 * ordinary queueing, which is slower and correct.
 */
export const MANAGED_POOL_MAX = 1;

/**
 * `LISTEN` connections a running `cora dev` holds on the managed database, at
 * most: one per channel it follows, each its own connection outside the pool
 * (`PgNotifyListener`), open for as long as the server runs.
 *
 * - `cora_cdc`: realtime's change feed. PGlite has no WAL to stream, so
 *   capture is trigger-based and arrives as NOTIFY.
 * - `cora_schema_changed`: the live reload after a DDL.
 * - `cora_jobs`: the job worker's wake-up, in a project with a queue or topic.
 *
 * A listener also follows a channel's pre-rename name (`rebase_*`) on the
 * same connection, so that costs no connection of its own.
 *
 * Idle sessions with no transaction, so they cannot take part in the
 * multiplexer deadlock {@link MANAGED_POOL_MAX} prevents; they only take
 * connections. Measured on the blog template: three connections established
 * from the dev server (its pool's and the first two), not the two this budget
 * once assumed.
 */
export const MANAGED_DEV_SERVER_LISTENERS = 3;

/** Connections a running `cora dev` holds, at most: its pool and its listeners. */
export const MANAGED_DEV_SERVER_CONNECTIONS = MANAGED_POOL_MAX + MANAGED_DEV_SERVER_LISTENERS;

/**
 * Connections one command in another terminal opens beside a running
 * `cora dev`: two, which is what Atlas holds at once. `schema apply` (the
 * push's dry run and apply) takes its advisory lock on one connection and
 * plans on another; `migrate apply` and `migrate set` are kept to two
 * (`buildAtlasArgs` in `@corabase/server-postgres`). The driver's own
 * connection is let go while Atlas runs.
 */
export const MANAGED_COMMAND_CONNECTIONS = 2;

/**
 * Connections the socket server will accept: what a running `cora dev`
 * holds, and one command beside it.
 *
 * Not a tuning knob, and not what prevents the deadlock: that is
 * {@link MANAGED_POOL_MAX}, which keeps the dev server to one transactional
 * connection. This only stops a stampede, so it is sized to the documented
 * workflow — `cora db push` in another terminal while `cora dev` runs — and
 * a client past that is refused in words (`NO_FREE_CONNECTION`).
 *
 * It was 4, sized for a dev server holding two (its pool and one LISTEN).
 * Holding three, Atlas's second connection was refused whenever the pool's
 * connection was warm, so `db push` failed in its dry run beside a dev server
 * that had served a request in the last 30 seconds (the pool's idle timeout),
 * and passed only once it had gone quiet — on a fast machine, almost never.
 */
export const MANAGED_SERVER_MAX_CONNECTIONS = MANAGED_DEV_SERVER_CONNECTIONS + MANAGED_COMMAND_CONNECTIONS;

/**
 * How long the managed database's daemon stays up with nothing connected.
 *
 * It belongs to the project, not to the command that started it, so stopping
 * `cora dev` does not stop it: `cora db url`, `db push` and `console` in
 * another terminal keep reaching the same database. With nobody left to serve
 * it stops itself after this long, and the next command that needs it starts
 * it again.
 */
export const MANAGED_IDLE_TIMEOUT_MS = 30 * 60_000;

/** What a managed PGlite database cannot do, in the words the user needs. */
export interface ManagedLimitation {
    /** Stable id, so a warning can be suppressed or tested for. */
    id: string;
    /** One line, naming the feature rather than the mechanism. */
    summary: string;
    /** What to do instead. Always a concrete command. */
    remedy: string;
}

/**
 * Announced at startup, every time, rather than discovered.
 *
 * A developer who does not know realtime is off will read the silence as a bug
 * in their own code, which is a worse outcome than not offering the managed
 * database at all.
 */
export const MANAGED_LIMITATIONS: readonly ManagedLimitation[] = [
    {
        id: "concurrency",
        summary:
            "Requests are served one at a time. Behaviour is correct but serialized, so " +
            "lock contention and job-queue concurrency cannot be reproduced here.",
        remedy: "Reproduce concurrency against a real Postgres: cora dev --docker"
    }
] as const;
