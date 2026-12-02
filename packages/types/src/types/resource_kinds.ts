/**
 * The kinds Corabase ships, and the constructors a project declares them with.
 *
 * Each kind is registered rather than hardcoded, so a fourth one arrives
 * without editing a manifest schema, a validator and a switch statement. That
 * cost is precisely why databases and buckets ended up declared in different
 * files with different rules — the cheapest thing to do was always to bolt the
 * new kind onto whichever home was nearest.
 *
 * A kind owns its engine list. `custom:<id>` is always accepted, so a build
 * that ships an engine this package has never heard of says so at the call site
 * instead of looking like a typo of one that exists.
 */
import {
    DEFAULT_RESOURCE_KEY,
    declareResource,
    declaredResources,
    amendResourceKind,
    registerResourceKind,
    type DeclareOptions,
    type ResourceDeclaration,
    type ResourceHandle
} from "./resources";
import { DEFAULT_DATA_SOURCE_KEY, type DataSourceDefinition } from "./data_source";
import { DEFAULT_STORAGE_SOURCE_KEY, type OrphanSweepOptions, type StorageSourceDefinition } from "./storage_source";

// ── database ─────────────────────────────────────────────────────────────────

registerResourceKind({
    // There is no single frozen literal for this kind, which is why it carries a
    // revision. 0.17.0 and 0.17.1 shipped `optionKeys: ["databaseId",
    // "migrations"]`; 0.17.2 added "extensions" to the literal itself, before the
    // rule against that existed. So two different objects are inlined in drivers
    // that are in the field, and no choice of literal can equal both: a runtime
    // that matched one threw `already registered with a different definition` at
    // the other and refused to boot. Two tenants crash-looped for six and a half
    // days on exactly that.
    //
    // `revision` is what resolves it. An older copy — whichever literal it
    // carries — is at revision 0, loses to this one, and warns instead of
    // throwing. Corrections still go in the amendment below; this number moves
    // only when the literal itself has to, and every published copy predating the
    // move is thereby handled.
    //
    // The same goes for `engines`. Only "postgres" has a server driver — MongoDB
    // support was removed after 0.30.1 — but "mongodb" stays in this list because
    // removing it is an edit to the literal every published copy compares. The
    // server refuses a `database()` declared with an engine it has no driver
    // for, naming the engine, so the stale entry cannot be booted.
    revision: 1,
    kind: "database",
    engines: ["postgres", "mongodb", "firestore", "sqlite"],
    defaultEngine: "postgres",
    envBases: ["DATABASE_URL", "CORABASE_DRIVER", "CORABASE_DB_POOL_MAX"],
    optionKeys: ["databaseId", "migrations", "extensions"],
    implicitDefault: true
});
// What a database actually binds from. The 0.17.3 list named two variables
// the resolver never read and omitted five it does (25f1a97e3).
amendResourceKind("database", {
    // `rls` added by amendment, never to the literal above: every published
    // copy compares that literal, and an edit to it is what took two tenants
    // down for six days (see the comment on `revision`).
    optionKeys: ["databaseId", "migrations", "extensions", "rls"],
    envBases: [
        "DATABASE_URL",
        "DATABASE_READ_URL",
        "DATABASE_DIRECT_URL",
        "DATABASE_POOLED",
        "ADMIN_CONNECTION_STRING",
        "CORABASE_DRIVER",
        "DB_POOL_MAX",
        "DB_POOL_IDLE_TIMEOUT",
        "DB_POOL_CONNECT_TIMEOUT"
    ]
});

/** Options a database accepts beyond the common ones. */
export interface DatabaseOptions extends DeclareOptions {
    /**
     * The physical database or schema within the engine, when it differs from
     * the engine's own default. Threaded to drivers as `databaseId`.
     */
    databaseId?: string;
    /** Directory of migration files, relative to the config directory. */
    migrations?: string;
    /**
     * Server extensions Corabase may install on this database.
     *
     * A permission, not a request: naming one grants leave to run
     * `CREATE EXTENSION IF NOT EXISTS <name>`, and Corabase issues it only when
     * something in the schema actually needs it. Naming an extension nothing
     * needs installs nothing.
     *
     * It has to be said out loud because installing an extension is a decision
     * with a deployment behind it — the image has to ship the library, the role
     * has to be allowed to install it, and a managed provider has to have it on
     * an allow-list. Corabase cannot see any of that from inside the connection,
     * so the answer comes from whoever chose the database.
     *
     * Today `vector` is the one that matters: a `{ type: "vector" }` property
     * compiles to a `VECTOR(n)` column, which does not exist until pgvector is
     * installed. Without this, Corabase creates the column and lets Postgres
     * refuse, naming the option.
     *
     * ```ts
     * export const main = database({ extensions: ["vector"] });
     * ```
     *
     * `pg_trgm` and `unaccent` are not on this list and need no permission: a
     * `search` block installs them unasked, because they are contrib modules
     * present in every Postgres distribution. pgvector is a separate build that
     * a stock `postgres:18` does not carry.
     */
    extensions?: string[];
    /**
     * How row-level security runs on this database — the request role and
     * everything around it. Every default is what Corabase did before the option
     * existed. Declared here rather than only on the driver because the policy
     * settings shape the SQL `cora db generate` writes, and the CLI reads
     * this declaration as the server does. The `CORABASE_RLS_*` variables win.
     *
     * ```ts
     * export const main = database({ rls: { requestRole: "acme_user" } });
     * ```
     *
     * See `PostgresRlsConfig` in `@corabase/server-postgres` for each setting,
     * and the forms only code can give (a function for the role or identity).
     */
    rls?: DatabaseRlsOptions;
}

/**
 * The data-only `rls` settings a database declaration takes. The driver's own
 * `rls` block (`PostgresRlsConfig`) accepts these and the function forms.
 */
export interface DatabaseRlsOptions {
    requestRole?: string | { anonymous: string; signedIn: string };
    provisionRole?: "auto" | "never";
    grants?: "schema" | "managed" | "none";
    policyTarget?: "public" | "requestRole";
    adminPolicies?: "adminRole" | "public";
    defaultPolicies?: boolean;
    /**
     * `false` serves this database's declared tables even when it does not
     * enforce their `rls` (row-level security off, declared policies
     * missing): for a database whose schema something else owns and whose
     * access the app enforces. A table's own `rlsRequired` wins. Default
     * `true`: such a table is withheld (503 TABLE_WITHHELD).
     */
    required?: boolean;
    inheritRoles?: string[];
    /** `"rebase"` is the name `"corabase"` had before 0.42: still read, with a deprecation warning. */
    identity?: "corabase" | "supabase" | "rebase";
    sharedRole?: "warn" | "refuse" | "ignore";
}

/** A database handle. Collections point at it via `dataSource`. */
export type DatabaseHandle = ResourceHandle;

/**
 * Declare a database.
 *
 * ```ts
 * export const main      = database();                          // the default one
 * export const analytics = database("analytics");               // reads DATABASE_URL__ANALYTICS
 * export const withPgv   = database({ extensions: ["vector"] }); // the default one, configured
 * ```
 *
 * The third form exists because the default database has no name to pass, and
 * the alternative was `database("(default)", { … })` — writing out an internal
 * sentinel to reach the options. A key is a string and options are an object,
 * so the two can never be confused for one another.
 */
export function database(options?: DatabaseOptions): DatabaseHandle;
export function database(key?: string, options?: DatabaseOptions): DatabaseHandle;
export function database(
    keyOrOptions: string | DatabaseOptions = DEFAULT_RESOURCE_KEY,
    options: DatabaseOptions = {}
): DatabaseHandle {
    return typeof keyOrOptions === "string"
        ? declareResource("database", keyOrOptions, options)
        : declareResource("database", DEFAULT_RESOURCE_KEY, keyOrOptions);
}

/**
 * The extensions the project's databases gave Corabase leave to install.
 *
 * A flat union rather than a per-database answer, because the surfaces that ask
 * — `cora db push` and the boot schema-ensure — drive one connection and
 * generate one `schema.sql` for every collection regardless of `dataSource`.
 * Splitting the permission by data source would be a distinction the rest of
 * that pipeline does not make, and a false precision is worse than none.
 *
 * Empty for a project that declared nothing, which is every project that has
 * not opted in — so this reads as a refusal by default, on purpose.
 */
export function declaredDatabaseExtensions(): readonly string[] {
    const names = new Set<string>();
    for (const declaration of declaredResources("database")) {
        const declared = declaration.options.extensions;
        if (!Array.isArray(declared)) continue;
        for (const name of declared) {
            if (typeof name === "string" && name.trim()) names.add(name.trim());
        }
    }
    return [...names].sort();
}

/** The `rls` options a database declaration gave, `{}` when it gave none or was never declared. */
export function declaredDatabaseRls(key: string = DEFAULT_DATA_SOURCE_KEY): DatabaseRlsOptions {
    const declaration = declaredResources("database").find((d) => d.key === key);
    const rls = declaration?.options.rls;
    return rls && typeof rls === "object" ? rls as DatabaseRlsOptions : {};
}

/**
 * The policy settings every compile path must agree on — the boot's policy
 * ensure, `cora db generate`, the drift check — read from the one place all
 * of them can see: the database declaration, with `CORABASE_RLS_POLICY_TARGET` /
 * `CORABASE_RLS_ADMIN_POLICIES` / `CORABASE_RLS_DEFAULT_POLICIES` over it. Defaults
 * are what Corabase compiled before these existed, except `adminPolicies`, whose
 * default (`"adminRole"`) changed what the server-or-admin policies are `TO`.
 *
 * Browser-safe: where there is no `process`, only the declaration counts.
 */
export function declaredRlsPolicyShape(dataSource: string = DEFAULT_DATA_SOURCE_KEY): {
    policyTarget: "public" | "requestRole";
    adminPolicies: "adminRole" | "public";
    defaultPolicies: boolean;
} {
    const declared = declaredDatabaseRls(dataSource);
    const env = typeof process !== "undefined" ? process.env : undefined;
    const envTarget = env?.CORABASE_RLS_POLICY_TARGET?.trim();
    const envAdmin = env?.CORABASE_RLS_ADMIN_POLICIES?.trim();
    const envDefaults = env?.CORABASE_RLS_DEFAULT_POLICIES?.trim().toLowerCase();
    return {
        policyTarget: envTarget === "requestRole" || envTarget === "public"
            ? envTarget
            : declared.policyTarget === "requestRole" ? "requestRole" : "public",
        adminPolicies: envAdmin === "adminRole" || envAdmin === "public"
            ? envAdmin
            : declared.adminPolicies === "public" ? "public" : "adminRole",
        defaultPolicies: envDefaults === "false" ? false : envDefaults === "true" ? true : declared.defaultPolicies !== false
    };
}

// ── bucket ───────────────────────────────────────────────────────────────────

registerResourceKind({
    // FROZEN at the 0.17.3 literal, for the reason given on `database`.
    kind: "bucket",
    engines: ["local", "s3", "gcs", "azure", "firebase"],
    defaultEngine: "local",
    envBases: ["S3_BUCKET", "GCS_BUCKET", "STORAGE_BUCKET", "STORAGE_PUBLIC_URL"],
    envBasesByEngine: {
        local: ["STORAGE_BUCKET"],
        s3: ["S3_BUCKET", "STORAGE_ENDPOINT", "STORAGE_REGION", "STORAGE_PUBLIC_URL"],
        gcs: ["GCS_BUCKET", "STORAGE_PUBLIC_URL"],
        azure: ["STORAGE_BUCKET", "STORAGE_PUBLIC_URL"],
        firebase: ["STORAGE_BUCKET", "STORAGE_PUBLIC_URL"]
    },
    optionKeys: ["publicRead", "prefix", "account"],
    implicitDefault: false
});
// What a bucket actually binds from, per engine (25f1a97e3), plus `default`:
// the registry no longer promotes a lone named bucket, so a project needs a way
// to say which one serves unqualified uploads. The literal above is frozen, so
// the new option key arrives here.
amendResourceKind("bucket", {
    // `orphanSweep` arrived the same way, after `default`.
    optionKeys: ["publicRead", "prefix", "account", "default", "orphanSweep"],
    envBases: [
        "STORAGE_TYPE",
        "STORAGE_PATH",
        "S3_BUCKET",
        "S3_REGION",
        "S3_ACCESS_KEY_ID",
        "S3_SECRET_ACCESS_KEY",
        "S3_ENDPOINT",
        "S3_FORCE_PATH_STYLE",
        "GCS_BUCKET",
        "GCS_PROJECT_ID",
        "GCS_KEY_FILENAME",
        // The largest file the source accepts, read for every engine.
        "STORAGE_MAX_FILE_SIZE"
    ],
    envBasesByEngine: {
        local: ["STORAGE_TYPE", "STORAGE_PATH", "STORAGE_MAX_FILE_SIZE"],
        s3: [
            "STORAGE_TYPE",
            "S3_BUCKET",
            "S3_REGION",
            "S3_ACCESS_KEY_ID",
            "S3_SECRET_ACCESS_KEY",
            "S3_ENDPOINT",
            "S3_FORCE_PATH_STYLE",
            "STORAGE_MAX_FILE_SIZE"
        ],
        gcs: ["STORAGE_TYPE", "GCS_BUCKET", "GCS_PROJECT_ID", "GCS_KEY_FILENAME", "STORAGE_MAX_FILE_SIZE"],
        azure: [],
        firebase: []
    }
});

/** Options a bucket accepts beyond the common ones. */
export interface BucketOptions extends DeclareOptions {
    /**
     * Whether objects are world-readable by default.
     *
     * Declared rather than inferred from the engine, because the two have
     * disagreed before: a private object served through a cacheable public URL
     * is a data leak that nothing errors on.
     */
    publicRead?: boolean;
    /**
     * @deprecated Never applied: every object lands at the root of its bucket,
     * whatever this says, so two sources declaring one bucket share one
     * namespace. Give each source a bucket of its own (`S3_BUCKET__<KEY>`,
     * `GCS_BUCKET__<KEY>`, or `STORAGE_PATH__<KEY>` for a local one), or put
     * the folder in each storage property's `storagePath`. The backend warns
     * once at boot when it is set. Will be removed in a future release.
     */
    prefix?: string;
    /**
     * Serve unqualified uploads — a storage property with no `storageSource` —
     * from this bucket.
     *
     * Without it, declaring `bucket("media")` leaves the default source where
     * it was: on its own `STORAGE_PATH` / `./uploads`, or the bucket the
     * unsuffixed `S3_BUCKET` / `GCS_BUCKET` names. Mark a named bucket to make
     * it the default instead; the files the default held before stay where
     * they are and are no longer served through it.
     */
    default?: boolean;
    /**
     * The credential set this bucket signs with, when several share one.
     *
     * `bucket("media", { engine: "s3", account: "minio" })` keeps reading its own
     * `S3_BUCKET__MEDIA` — the bucket name is what distinguishes one source from
     * another and never falls back — while the provider-level variables
     * (`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT`, `S3_REGION`,
     * `S3_FORCE_PATH_STYLE`) fall back to `__MINIO` when no per-key value is set.
     *
     * Fifteen buckets on one install go from ninety variables to eighteen, and
     * rotating the key becomes one edit. A per-bucket value still wins, so a
     * single source can move to another provider without breaking the rest off
     * their shared account.
     */
    account?: string;
    /**
     * Delete, on a schedule, the files in this bucket that no row names:
     * `true` for the defaults, or `{ olderThanHours, schedule }`. See
     * {@link OrphanSweepOptions}.
     *
     * ```ts
     * export const voice = bucket("voice", { engine: "gcs", orphanSweep: { olderThanHours: 72 } });
     * ```
     */
    orphanSweep?: boolean | OrphanSweepOptions;
}

/** A bucket handle. Storage properties point at it via `storageSource`. */
export type BucketHandle = ResourceHandle;

/**
 * Declare a bucket.
 *
 * ```ts
 * export const uploads = bucket({ engine: "s3" });               // the default one
 * export const media   = bucket("media", { transport: "direct" });
 * ```
 *
 * `transport: "direct"` means a provider SDK talks to the bucket and the
 * backend is not in the upload path.
 *
 * The options-only form exists for the same reason `database`'s does: the
 * default bucket has no name to pass, and without it the only way to configure
 * one was `bucket("(default)", { … })` — writing out an internal sentinel to
 * reach the options. Passing options where a key belongs used to throw "a
 * bucket needs a non-empty key", which names neither the mistake nor the fix.
 */
export function bucket(options?: BucketOptions): BucketHandle;
export function bucket(key?: string, options?: BucketOptions): BucketHandle;
export function bucket(
    keyOrOptions: string | BucketOptions = DEFAULT_RESOURCE_KEY,
    options: BucketOptions = {}
): BucketHandle {
    return typeof keyOrOptions === "string"
        ? declareResource("bucket", keyOrOptions, options)
        : declareResource("bucket", DEFAULT_RESOURCE_KEY, keyOrOptions);
}

// ── topic ────────────────────────────────────────────────────────────────────

registerResourceKind({
    // FROZEN at the 0.17.3 literal, for the reason given on `database`.
    kind: "topic",
    // `jobs` is the durable local implementation: a topic fans out to one job
    // row per subscription, so each subscriber retries on its own schedule and
    // a failure is a row somebody can look at rather than a lost message.
    engines: ["jobs"],
    defaultEngine: "jobs",
    envBases: ["CORABASE_TOPIC_URL"],
    optionKeys: ["delivery", "maxAttempts"],
    implicitDefault: false
});
// Nothing. A topic on the `jobs` engine is rows in the project's own database
// and binds from no variable of its own. The literal above says
// `CORABASE_TOPIC_URL` — a name nothing in either repository read, which
// `cora status` then printed as a variable somebody could set — and it has to
// keep saying it, because a driver ≤ 0.17.3 compares that object and throws.
// The gate in `resource-env-bases.test.ts` covers every registered kind through
// the amended view, so a phantom name fails a build rather than reaching a
// developer.
amendResourceKind("topic", { envBases: [] });

/**
 * How hard the runtime tries to deliver.
 *
 * Only `at-least-once` is implemented, and it is the honest name for what a
 * retrying queue does: a handler must tolerate seeing the same event twice.
 * `at-most-once` is listed so a future transport can offer it without the
 * option changing shape, and is refused today rather than silently upgraded.
 */
export type TopicDelivery = "at-least-once" | "at-most-once";

/** Options a topic accepts beyond the common ones. */
export interface TopicOptions extends DeclareOptions {
    delivery?: TopicDelivery;
    /** Attempts per subscription before a message is left failed. Default 5. */
    maxAttempts?: number;
}

/**
 * What a subscription does with an event.
 *
 * `attempt` counts from 1. Worth branching on: the first delivery and the
 * fourth are the same call, but the fourth is where it is worth logging loudly.
 * `signal` is aborted when the attempt runs past the job queue's `timeoutMs`.
 */
export type TopicHandler<T> = (
    event: T,
    context: { attempt: number; topic: string; subscription: string; signal: AbortSignal }
) => Promise<void> | void;

/** A declared subscription, as recorded in the graph and wired at boot. */
export interface TopicSubscription<T = unknown> {
    topic: string;
    name: string;
    handler: TopicHandler<T>;
    maxAttempts?: number;
}

/**
 * What a topic publishes through.
 *
 * Installed by `@corabase/server` at boot. Absent — in the CLI evaluating
 * config to derive the graph, or in a unit test — publishing throws a message
 * naming the cause, rather than resolving and dropping the event. A publish
 * that silently does nothing is the failure mode a queue exists to prevent.
 */
export interface TopicRuntime {
    publish(topic: string, event: unknown): Promise<void>;
}

/**
 * Declared handlers and installed runtimes, for topics and queues — on
 * `globalThis` under a shared symbol, never in module locals.
 *
 * A module local is one per COPY of this package, and two copies in one
 * process is the normal layout rather than an accident: `@corabase/server`
 * inlines this package into its own dist, while `config/resources.ts` imports
 * it from `node_modules`. With locals, a project's `.handler()` and
 * `.subscription()` went into the project's copy and the worker read the
 * server's empty one (`Job queue started {"tasks":0}`), and the runtime the
 * server installed was invisible to the project's `enqueue`/`publish` — so
 * every queue and topic threw "no runtime is installed" inside a running
 * backend. The CLI deriving the graph had the same split. Same mechanism and
 * reasoning as `registry()` in resources.ts; `module-state-across-copies.test.ts`
 * loads two copies to hold it, and scans for any other module-level state that
 * would split the same way.
 *
 * The version is in the symbol: a change to this object's SHAPE takes a new
 * suffix, so no copy ever reads a shape it does not know.
 */
const WORK_KEY = Symbol.for("@corabase/types.workRegistry.v1");

interface WorkRegistry {
    topicRuntime: TopicRuntime | null;
    subscriptions: TopicSubscription[];
    queueRuntime: QueueRuntime | null;
    queueConsumers: Map<string, QueueConsumer>;
}

type GlobalWithWork = typeof globalThis & { [WORK_KEY]?: WorkRegistry };

function work(): WorkRegistry {
    const g = globalThis as GlobalWithWork;
    let shared = g[WORK_KEY];
    if (!shared) {
        shared = { topicRuntime: null, subscriptions: [], queueRuntime: null, queueConsumers: new Map() };
        g[WORK_KEY] = shared;
    }
    return shared;
}

/**
 * Where `@corabase/server` publishes its client once it has booted (its
 * `singleton.ts`). Read only to tell the two causes of a missing runtime apart.
 */
const SERVER_INSTANCE_SLOT = Symbol.for("@corabase/server:singleton-instance");

type GlobalWithServer = typeof globalThis & { [SERVER_INSTANCE_SLOT]?: unknown };

/**
 * Why there is no runtime to send through, as far as this process can tell.
 *
 * Outside a backend — the CLI evaluating config, a script, a unit test — the
 * answer is that there is nothing to deliver to. Inside one it is not: the
 * backend installs a runtime at boot for what `config/resources.ts` declared,
 * so a missing one there means boot never saw the declaration, or the backend
 * carries a copy of this package too old to share the slot it installs into.
 * Saying "outside a backend" to somebody whose backend is running sends them
 * looking for the wrong thing.
 */
function missingRuntimeCause(kind: "queue" | "topic"): string {
    const backendUp = (globalThis as GlobalWithServer)[SERVER_INSTANCE_SLOT] != null;
    if (!backendUp) {
        return "This works inside a running Corabase backend; this looks like code running outside one " +
            "(a build, a script, or a test without a harness).";
    }
    return `A Corabase backend is running in this process but installed no ${kind} runtime. It installs one at boot ` +
        `when config/resources.ts declares a ${kind}, so either this ${kind} is declared somewhere boot does not ` +
        "read, or the backend's copy of @corabase/types predates the shared runtime slot this copy reads — keep " +
        "@corabase/server and @corabase/types on the same version.";
}

/** Install the transport topics publish through. Called by the server at boot. */
export function setTopicRuntime(runtime: TopicRuntime | null): void {
    work().topicRuntime = runtime;
}

/** Every declared subscription, for the worker to wire and the graph to record. */
export function declaredSubscriptions(topic?: string): TopicSubscription[] {
    const { subscriptions } = work();
    return topic ? subscriptions.filter(s => s.topic === topic) : subscriptions.slice();
}

/** Forget declared subscriptions. For tests, alongside `resetDeclaredResources`. */
export function resetDeclaredSubscriptions(): void {
    work().subscriptions.length = 0;
}

/** A topic handle, carrying its payload type. */
export interface TopicHandle<T> extends ResourceHandle {
    /**
     * Publish an event.
     *
     * Resolves once the event is durably recorded for every subscription, not
     * once they have run. Enqueued inside a transaction that rolls back, it was
     * never published.
     */
    publish(event: T): Promise<void>;
    /**
     * Declare a subscription.
     *
     * The name is its identity: it is what the job row records, what a retry
     * counts against, and what a second subscription must not collide with.
     */
    subscription(name: string, handler: TopicHandler<T>, options?: { maxAttempts?: number }): void;
}

/**
 * Declare a topic.
 *
 * ```ts
 * export const signups = topic<{ userId: string }>("signups");
 * signups.subscription("send-welcome", async (event) => { … });
 * await signups.publish({ userId });
 * ```
 */
export function topic<T = unknown>(key: string, options: TopicOptions = {}): TopicHandle<T> {
    if (options.delivery === "at-most-once") {
        throw new Error(
            `Topic "${key}" asks for at-most-once delivery, which no shipped transport implements. ` +
            "The durable queue behind topics retries, so it is at-least-once and a handler must " +
            "tolerate seeing an event twice. Refused rather than quietly given the other guarantee."
        );
    }
    const handle = declareResource("topic", key, options);

    return {
        ...handle,
        toString() { return key; },
        async publish(event: T): Promise<void> {
            const runtime = work().topicRuntime;
            if (!runtime) {
                throw new Error(
                    `Cannot publish to topic "${key}": no topic runtime is installed. ${missingRuntimeCause("topic")}`
                );
            }
            await runtime.publish(key, event);
        },
        subscription(name: string, handler: TopicHandler<T>, subOptions: { maxAttempts?: number } = {}): void {
            if (!name || name.trim() === "") {
                throw new Error(`A subscription on topic "${key}" needs a non-empty name.`);
            }
            const { subscriptions } = work();
            if (subscriptions.some(s => s.topic === key && s.name === name)) {
                throw new Error(
                    `Topic "${key}" already has a subscription named "${name}". ` +
                    "The name is what a job row records and what a retry counts against, so two " +
                    "cannot share one."
                );
            }
            subscriptions.push({
                topic: key,
                name,
                handler: handler as TopicHandler<unknown>,
                ...(subOptions.maxAttempts !== undefined ? { maxAttempts: subOptions.maxAttempts } : {})
            });
        }
    } as TopicHandle<T>;
}

// ── cron ─────────────────────────────────────────────────────────────────────

registerResourceKind({
    kind: "cron",
    // The in-process scheduler, claiming each slot in `corabase.cron_claims` so
    // several instances of one deployment run a slot once. It is the only
    // engine because it is the only one that exists; an external scheduler
    // (a platform's cron, a Kubernetes CronJob) would be a second engine that
    // triggers the same handler over HTTP, and it can register itself.
    engines: ["scheduler"],
    defaultEngine: "scheduler",
    // Code, not configuration: a cron binds from no variable. It is in the
    // graph so a host knows a project's schedules BEFORE running it, which is
    // what lets a console show them and a placement decision read them.
    envBases: [],
    optionKeys: ["schedule", "timezone", "description", "enabled", "timeoutSeconds", "catchUpWindowSeconds"],
    implicitDefault: false
});

/** What a cron declaration records, beyond its handler. */
export interface CronResourceOptions extends DeclareOptions {
    /** Five-field cron expression, e.g. `0 3 * * *`. */
    schedule: string;
    /**
     * IANA zone the schedule is read in, e.g. `Europe/Madrid`.
     *
     * Without it the schedule is read in the process's own zone, which is
     * whatever the host happens to be set to — UTC in nearly every container,
     * the developer's own on a laptop. "3 AM" then means two different hours
     * either side of a deploy. Naming the zone makes the declaration mean one
     * thing everywhere.
     */
    timezone?: string;
    description?: string;
    enabled?: boolean;
    timeoutSeconds?: number;
    catchUpWindowSeconds?: number;
}

/**
 * Declare a cron, as the scheduler's `defineCron` does on its way through.
 *
 * Projects do not call this: `defineCron` in `@corabase/server` does, so a
 * cron file is both the handler and the declaration — one file, one name, and
 * the graph derived from it says what a host needs to know without evaluating
 * the handler. Exported so the derive step and the scheduler spell the
 * declaration identically.
 */
export function declareCron(name: string, options: CronResourceOptions): ResourceHandle {
    if (typeof options.schedule !== "string" || options.schedule.trim() === "") {
        throw new Error(`Cron "${name}" needs a schedule — a five-field cron expression such as "0 3 * * *".`);
    }
    return declareResource("cron", name, options);
}

// ── function ─────────────────────────────────────────────────────────────────

registerResourceKind({
    kind: "function",
    // Mounted by this runtime at `/api/functions/<name>`. A host that runs a
    // function elsewhere — an edge runtime, say — is a second engine, and the
    // bundle's `portable` analysis already says which ones could move.
    engines: ["http"],
    defaultEngine: "http",
    envBases: [],
    optionKeys: ["portable", "requires", "file"],
    implicitDefault: false
});

/**
 * What a function declaration records.
 *
 * Recorded by the derive step from the bundler's static analysis rather than
 * by evaluating the function module: a function's handler is a Hono app that
 * only needs to exist at request time, and evaluating it at build time would
 * run its module-scope code in a process with none of its environment.
 */
export interface FunctionResourceOptions extends DeclareOptions {
    /** Path inside the project, so a host can point at the file. */
    file?: string;
    /** `false` when the source imports a Node built-in or a package that needs one. */
    portable?: boolean;
    /** Why it is not portable — one short phrase per reason. */
    requires?: string[];
}

/** Declare a function. Called by the derive step, not by projects. */
export function declareFunction(name: string, options: FunctionResourceOptions = {}): ResourceHandle {
    return declareResource("function", name, options);
}

// ── queue ────────────────────────────────────────────────────────────────────

registerResourceKind({
    kind: "queue",
    // Same durable queue topics ride on: a row per job, claimed with
    // `FOR UPDATE SKIP LOCKED`, retried on a backoff, kept when it gives up.
    engines: ["jobs"],
    defaultEngine: "jobs",
    envBases: [],
    optionKeys: ["maxAttempts"],
    implicitDefault: false
});

/** Options a queue accepts beyond the common ones. */
export interface QueueOptions extends DeclareOptions {
    /** Attempts before a job is left failed. Default 5. */
    maxAttempts?: number;
}

/**
 * What a queue's handler receives. `attempt` counts from 1; `signal` is
 * aborted when the attempt runs past the job queue's `timeoutMs`.
 */
export type QueueHandler<T> = (
    payload: T,
    context: { attempt: number; queue: string; jobId: string; signal: AbortSignal }
) => Promise<void> | void;

/** Per-job options at enqueue time. */
export interface QueueEnqueueOptions {
    /** Earliest time the job may run. Defaults to now. */
    runAt?: Date;
    /** Attempts for this job, overriding the queue's. */
    maxAttempts?: number;
}

/**
 * What a queue enqueues through.
 *
 * Installed by `@corabase/server` at boot, alongside the topic runtime.
 * Absent — config evaluated by the CLI, a unit test — enqueueing throws with
 * the cause named, rather than resolving and dropping the job.
 */
export interface QueueRuntime {
    enqueue(queue: string, payload: unknown, options?: QueueEnqueueOptions): Promise<{ id: string }>;
}

/** Install the transport queues enqueue through. Called by the server at boot. */
export function setQueueRuntime(runtime: QueueRuntime | null): void {
    work().queueRuntime = runtime;
}

/** A queue's handler, as recorded for the worker to wire. */
export interface QueueConsumer<T = unknown> {
    queue: string;
    handler: QueueHandler<T>;
}

/** Every declared queue handler, for the worker to wire. */
export function declaredQueueConsumers(): QueueConsumer[] {
    return [...work().queueConsumers.values()];
}

/** Forget declared queue handlers. For tests, alongside `resetDeclaredResources`. */
export function resetDeclaredQueueConsumers(): void {
    work().queueConsumers.clear();
}

/** A queue handle, carrying its payload type. */
export interface QueueHandle<T> extends ResourceHandle {
    /**
     * Put a job on the queue.
     *
     * Resolves once the job is durably recorded, not once it has run. A row
     * insert, so enqueued inside a transaction that rolls back it was never
     * enqueued.
     */
    enqueue(payload: T, options?: QueueEnqueueOptions): Promise<{ id: string }>;
    /**
     * Declare the handler.
     *
     * One per queue: a queue is a work list with one consumer, which is what
     * separates it from a topic. Work that several things must react to is a
     * topic with several subscriptions.
     */
    handler(fn: QueueHandler<T>): void;
}

/**
 * Declare a queue.
 *
 * ```ts
 * export const thumbnails = queue<{ key: string }>("thumbnails");
 * thumbnails.handler(async ({ key }) => { … });
 * await thumbnails.enqueue({ key }, { runAt: new Date(Date.now() + 60_000) });
 * ```
 *
 * The difference from a topic is the number of consumers: a queue has one, a
 * topic fans out to every subscription. Both ride on the durable job queue, so
 * declaring either turns it on.
 */
export function queue<T = unknown>(key: string, options: QueueOptions = {}): QueueHandle<T> {
    const handle = declareResource("queue", key, options);

    return {
        ...handle,
        toString() { return key; },
        async enqueue(payload: T, enqueueOptions?: QueueEnqueueOptions): Promise<{ id: string }> {
            const runtime = work().queueRuntime;
            if (!runtime) {
                throw new Error(
                    `Cannot enqueue on queue "${key}": no queue runtime is installed. ${missingRuntimeCause("queue")}`
                );
            }
            return runtime.enqueue(key, payload, enqueueOptions);
        },
        handler(fn: QueueHandler<T>): void {
            const { queueConsumers } = work();
            if (queueConsumers.has(key)) {
                throw new Error(
                    `Queue "${key}" already has a handler. A queue has exactly one consumer; ` +
                    "work that several things react to is a topic with several subscriptions."
                );
            }
            queueConsumers.set(key, { queue: key, handler: fn as QueueHandler<unknown> });
        }
    } as QueueHandle<T>;
}

// ── Handing declarations to the readers ──────────────────────────────────────

/**
 * One declaration, as the data layer's definition.
 *
 * There is exactly one of these per kind, and everything that needs a
 * definition goes through it — the frontend, the managed runtime's boot path,
 * and an ejected project's own entrypoint. That is not tidiness: the mapping
 * used to exist twice, once here and once in `@corabase/server`'s
 * `graphToStorageSources`, and the two disagreed. The server's copy carried a
 * bucket's `account`; this one dropped it, so a bucket declared with shared
 * credentials resolved them on the managed runtime and resolved *nothing* in an
 * ejected backend — the source was skipped and every upload to it answered 501.
 *
 * A field-by-field map is one line away from that failure at all times, so
 * there is now one line to keep right instead of two to keep equal.
 */
export function resourceToDataSource(declaration: ResourceDeclaration): DataSourceDefinition {
    return {
        // The graph and the data layer spell "the unnamed one" identically
        // today, but they are separate constants and nothing stops them
        // drifting. Mapped explicitly so a divergence is a compile error rather
        // than a default database that silently fails to bind.
        key: declaration.key === DEFAULT_RESOURCE_KEY ? DEFAULT_DATA_SOURCE_KEY : declaration.key,
        engine: declaration.engine,
        transport: declaration.transport,
        ...(typeof declaration.options.databaseId === "string"
            ? { databaseId: declaration.options.databaseId }
            : {}),
        ...(declaration.label !== undefined ? { label: declaration.label } : {})
    };
}

/** One declaration, as the storage layer's definition. See {@link resourceToDataSource}. */
export function resourceToStorageSource(declaration: ResourceDeclaration): StorageSourceDefinition {
    return {
        key: declaration.key === DEFAULT_RESOURCE_KEY ? DEFAULT_STORAGE_SOURCE_KEY : declaration.key,
        engine: declaration.engine,
        transport: declaration.transport,
        // Carried, or the declaration's `account` is accepted at the call site
        // and lost on the way to the reader — a declared option that does
        // nothing, which is the exact failure this whole model exists to remove.
        ...(typeof declaration.options.account === "string"
            ? { account: declaration.options.account }
            : {}),
        ...(declaration.options.default === true ? { default: true } : {}),
        ...orphanSweepOf(declaration.options.orphanSweep),
        ...(declaration.label !== undefined ? { label: declaration.label } : {})
    };
}

/**
 * A bucket's `orphanSweep` option as a definition carries it: `true` is the
 * defaults, an object keeps only the fields of the right type. The runtime
 * checks the values (the grace-period floor, the schedule) and refuses a bad
 * one loudly; this only refuses to invent one.
 */
function orphanSweepOf(option: unknown): { orphanSweep?: OrphanSweepOptions } {
    if (option === true) return { orphanSweep: {} };
    if (!option || typeof option !== "object") return {};
    const { olderThanHours, schedule } = option as Record<string, unknown>;
    return {
        orphanSweep: {
            ...(typeof olderThanHours === "number" ? { olderThanHours } : {}),
            ...(typeof schedule === "string" ? { schedule } : {})
        }
    };
}

/**
 * The declared databases, as definitions.
 *
 * Both the frontend and a project's own backend entrypoint read this. The
 * frontend needs to know which sources exist and how they are reached — a
 * `direct`-transport source is one the browser talks to itself — and it imports
 * the same config package the backend does. Without these it would mean writing
 * the list a second time, by hand, next to the declarations, which is precisely
 * the two-homes problem this model removed everywhere else.
 *
 * ```tsx
 * import "../config/resources";                 // registers them
 * import { declaredDataSources, declaredStorageSources } from "@corabase/types";
 *
 * <Corabase dataSources={declaredDataSources()} storageSources={declaredStorageSources()} />
 * ```
 *
 * The import is what registers them, so a bundler that drops an unused module
 * would leave this empty — hence the side-effect import above rather than a
 * bare re-export.
 */
export function declaredDataSources(): DataSourceDefinition[] {
    return declaredResources("database").map(resourceToDataSource);
}

/** The declared buckets, as definitions. */
export function declaredStorageSources(): StorageSourceDefinition[] {
    return declaredResources("bucket").map(resourceToStorageSource);
}
