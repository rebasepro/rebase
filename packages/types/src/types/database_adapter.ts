/**
 * @module DatabaseAdapter
 *
 * Pluggable database abstraction for Corabase.
 *
 *
 * A `DatabaseAdapter` focuses purely on data persistence and related concerns (realtime, history).
 * It does NOT handle authentication — auth is managed separately by an `AuthAdapter`.
 *
 * @example
 * ```ts
 * import { createPostgresAdapter } from "@corabase/server-postgres";
 *
 * initializeCorabaseBackend({
 *   database: createPostgresAdapter({ connection: db, schema }),
 *   auth: { jwtSecret: "..." },
 * });
 * ```
 *
 * @group Backend
 */

import type { DataDriver } from "../controllers/data_driver";
import type { CompiledTable } from "../schema/compiled";
import type {
    DatabaseAdmin,
    InitializedDriver,
    RealtimeProvider,
    RealtimeSocketOptions,
    BootstrappedAuth,
    SqlFilesOutcome
} from "./backend";
import type { HistoryConfig } from "../controllers/client";

/**
 * A `DatabaseAdapter` provides data persistence for Corabase.
 *
 * @group Backend
 */
export interface DatabaseAdapter {
    /**
     * Which database engine this adapter handles.
     *
     * @example "postgres"
     */
    readonly type: string;

    /**
     * Create the DataDriver for CRUD operations.
     *
     * This is the only **required** method.
     *
     * @param config - Coordinator-provided config: the compiled tables the
     *                 backend declares, and how the driver may open.
     */
    initializeDriver(config: DatabaseAdapterInitConfig): Promise<InitializedDriver>;

    /**
     * Create a realtime provider for this database.
     *
     * Return `undefined` if the database does not support realtime
     * change notifications.
     */
    initializeRealtime?(driverResult: InitializedDriver): Promise<RealtimeProvider | undefined>;

    /**
     * Initialize auth tables / services if this driver supports them.
     */
    initializeAuth?(
        config: unknown,
        driverResult: InitializedDriver,
    ): Promise<BootstrappedAuth | undefined>;

    /**
     * The table {@link initializeAuth} stores users in, as a `defineAuthTable`:
     * served as the auth table of a project on built-in auth that declares
     * none. See `BackendBootstrapper.defaultAuthTable`.
     */
    defaultAuthTable?: import("../schema/table").AnyTableDef;

    /**
     * Initialize entity history tracking.
     *
     * Return `undefined` if the database does not support history.
     */
    initializeHistory?(
        config: HistoryConfig,
        driverResult: InitializedDriver,
    ): Promise<{ historyService: unknown } | undefined>;

    /**
     * Initialize WebSocket server for realtime operations.
     *
     * `adapter` is the configured AuthAdapter, if any. It is what makes the
     * socket secure by default: an implementation that receives one requires
     * authentication regardless of whether a local `jwtSecret` exists. The
     * parameter was missing from this signature while the caller in `init.ts`
     * already passed it, so it was dropped at every adapter that routed through
     * here — turning an adapter-authenticated server's socket into one that
     * accepted every client as already authenticated.
     *
     * `limits` are the data API's body and per-caller rate limits, for the
     * socket's frames: it serves the same rows, and without them a frame had
     * neither. Forwarded for the same reason `adapter` is.
     */
    initializeWebsockets?(
        server: unknown,
        realtimeService: RealtimeProvider,
        driver: DataDriver,
        config?: unknown,
        adapter?: import("./auth_adapter").AuthAdapter,
        limits?: RealtimeSocketOptions,
    ): Promise<void> | void;

    /**
     * Ask the database whether it is there, before boot's first real query. See
     * `BackendBootstrapper.verifyConnection` for the contract.
     *
     * Same forwarding requirement as the hooks below, and the symptom of
     * dropping it is the failure this hook exists to prevent: a stopped database
     * reported as `Failed query: [redacted]` and a stack through drizzle
     * internals, naming no host, no port and no reason.
     */
    verifyConnection?(driverResult?: InitializedDriver): Promise<void>;

    /**
     * Bring the database's collection tables up to date, additively — the boot
     * companion to `db push`. See `BackendBootstrapper.ensureTableSchema`
     * for the contract (create-only; never drop, narrow, or rewrite).
     *
     * Optional, and MUST be forwarded by any wrapper that turns this adapter
     * into a `BackendBootstrapper`: the runtime calls it through the bootstrapper
     * at boot, and a wrapper that silently omits it leaves a managed tenant
     * 500ing every data route with no create step ever having run.
     *
     * `driverResult` is optional because this runs BEFORE `initializeDriver`, so
     * there may be no result to pass. The bundle path can supply a pre-init
     * stand-in because the coordinator opened the connection itself; an app that
     * constructed this adapter never handed the framework a connection handle,
     * so it passes `undefined` and the adapter MUST fall back to the connection
     * it was constructed with. An adapter that dereferences `driverResult`
     * unconditionally works for managed tenants and breaks every self-built one.
     */
    ensureTableSchema?(
        tables: readonly CompiledTable[],
        driverResult?: InitializedDriver,
        log?: (message: string) => void,
    ): Promise<{ applied: number }>;

    /**
     * Apply the collections' RLS policies (ENABLE ROW LEVEL SECURITY + the
     * `securityRules` compiled to `CREATE POLICY`) — the boot companion to the
     * policy half of `db push`. Idempotent; see
     * `BackendBootstrapper.ensureTablePolicies`.
     *
     * Same forwarding requirement as `ensureTableSchema`: without the
     * policies, tables exist but every user-context read is denied (a public
     * collection answers 401).
     */
    ensureTablePolicies?(
        tables: readonly CompiledTable[],
        driverResult?: InitializedDriver,
        log?: (message: string) => void,
    ): Promise<{ applied: number }>;

    /**
     * Apply `backend/sql/*.sql` — see `BackendBootstrapper.ensureSqlFiles`.
     * Same forwarding requirement as `ensureTableSchema`: a wrapper that drops
     * it deploys a project whose functions and triggers never arrive.
     */
    ensureSqlFiles?(
        dir: string | undefined,
        driverResult?: InitializedDriver,
        log?: (message: string) => void,
    ): Promise<SqlFilesOutcome>;

    /**
     * Create the helper functions the generated policies call (`rebase.uid()`,
     * `rebase.roles()` and their siblings) on THIS source's database.
     *
     * On the default source these arrive with the auth tables, because auth
     * lives there. A second database gets no auth tables and had no helpers
     * either, so every policy on it failed to create and every user read was
     * denied — a collection declared on `database("analytics")` answered 401 on
     * a healthy-looking backend. Idempotent; runs before
     * `ensureTablePolicies` on every non-default source.
     */
    ensureRlsRuntime?(driverResult?: InitializedDriver): Promise<void>;

    /**
     * Re-check, once the schema exists, that requests will really be constrained
     * by the database's own authorization. See
     * `BackendBootstrapper.finalizeSecurityPosture`.
     *
     * Same forwarding requirement as the two hooks above, and the most costly
     * one to drop: a wrapper that omits it turns a fresh deployment's first boot
     * into a server that applies no row-level policy at all, and says nothing.
     */
    finalizeSecurityPosture?(driverResult: InitializedDriver): Promise<void>;

    /**
     * Read the schema version this database was last provisioned
     * from, or `null` when nothing has ever stamped it.
     *
     * `null` is not an error and MUST NOT be treated as one — every database
     * provisioned before the stamp existed reads this way, and so does every
     * fresh one until its first provisioning boot finishes.
     *
     * Same forwarding requirement as the two hooks above: a wrapper that omits
     * it turns the check off, and a check that is off looks exactly like a check
     * that passed.
     */
    readTablesSchemaVersion?(
        driverResult?: InitializedDriver,
    ): Promise<string | null>;

    /**
     * Record the schema version this process just applied.
     *
     * Called only by the process that provisions, and only after the tables AND
     * the policies are in place — a stamp written earlier would claim a schema
     * that a half-finished boot never finished creating.
     */
    stampTablesSchemaVersion?(
        version: string,
        driverResult?: InitializedDriver,
    ): Promise<void>;

    /**
     * Return admin capabilities for this database (SQL editor, schema browser, branching).
     */
    getAdmin?(driverResult: InitializedDriver): DatabaseAdmin | undefined;

    /**
     * Never called: the server mounts no route on an adapter's behalf. A
     * driver that needs HTTP routes exports a route factory, and the app
     * mounts it where it chooses.
     *
     * @deprecated Never called. Will be removed in a future release.
     */
    mountRoutes?(app: unknown, basePath: string, driverResult: InitializedDriver): void;

    /**
     * Graceful shutdown: close connections, release resources.
     */
    destroy?(): Promise<void>;
}

/**
 * Configuration passed by the coordinator to `DatabaseAdapter.initializeDriver()`.
 *
 * @group Backend
 */
/**
 * A table built-in auth serves whatever the project declares, and what the
 * boot says when a project table takes its name.
 *
 * @group Database
 */
export interface BuiltInTableSpec {
    table: import("../schema/compiled").CompiledTable;
    /** What the table holds, as the boot names it: "Users". */
    noun: string;
    /** The way out when a project table takes its name. */
    remedy: string;
}

export interface DatabaseAdapterInitConfig {
    /**
     * The tables the backend declares, compiled (`compileSchema`): each
     * descriptor with its hooks, field-level hooks and definition — what a
     * driver builds its runtime model of each table from. Absent (or empty)
     * when the driver introspects the database, which describes its own tables.
     */
    tables?: import("../schema/compiled").CompiledTable[];
    /**
     * The data-source key this driver serves — `(default)`, or a declared
     * one such as `analytics`. A driver given every table needs it to know
     * which are its own: the ones whose `database` names this key, or name
     * none when this is the default.
     */
    dataSourceKey?: string;
    /**
     * Whether opening the driver may change the database (default `true`).
     *
     * The server's boot owns its schema, so the driver provisions what it needs
     * while it opens: the restricted role requests run as under RLS, the
     * branch-metadata table, channel-history tables, change-capture triggers.
     *
     * `false` opens it with no DDL of any kind — what a script, a REPL or a
     * test that only reads and writes rows wants, and what a process that does
     * not own the schema must ask for. A connection that would bypass
     * row-level security still sends a user's requests through the restricted
     * role; when an earlier boot never created that role, those requests fail
     * rather than run unfiltered. Change capture is not installed
     * (`realtime.provision` reads as `false`); whether change events are
     * consumed is still `realtime.subscribe`.
     */
    provision?: boolean;
    /**
     * Whether this driver should describe its own schema.
     *
     * True when the project declared no tables, so there is nothing to serve
     * unless the driver reads the live database and reports what it found on
     * `InitializedDriver.tables`. Drivers that cannot introspect may
     * ignore it — `initializeCorabaseBackend` fails the boot with their name
     * rather than serving nothing.
     *
     * This was a `mode: "cms" | "baas"` flag, which was never independent of
     * the declared tables: every consumer already required the list to be
     * empty before acting on it, so the flag could only ever agree or contradict.
     */
    introspectCollections?: boolean;
    /**
     * The tables built-in auth serves beside the ones an introspecting driver
     * derives — its users (`BackendBootstrapper.defaultAuthTable`) — which
     * live outside the introspected schema.
     * The driver reads each back from the catalogue and serves it with the
     * rest, unless a derived table takes its name. Absent when the project
     * declares its tables (they are then among `tables`) or authenticates
     * through an `AuthAdapter`.
     */
    builtInTables?: readonly BuiltInTableSpec[];
    /**
     * Options for an introspecting driver — see `CorabaseBackendConfig.baas`.
     * Drivers that introspect should honour `unprotectedTables`.
     */
    baas?: { unprotectedTables?: "exclude" | "serve" };
    /**
     * What the runtime's boot-time table provisioning did, in this process,
     * before this driver was initialized.
     *
     * A driver that checks for missing tables cannot otherwise tell "the create
     * step ran and this table still is not here" from "no create step ran at
     * all" — and those need opposite advice. The Postgres driver's drift warning
     * assumed the first, told operators to redeploy with CORABASE_MIGRATE_ON_BOOT
     * unset, and pointed at driver version skew; for an app whose boot path had
     * no provisioning step, all of that was unactionable and one investigation
     * chased a driver that was perfectly current.
     *
     * Absent when the caller predates this field: treat that as "unknown" and
     * fall back to generic guidance rather than asserting either case.
     */
    schemaProvisioning?: {
        /** Whether the table-creation hook actually ran this boot. */
        attempted: boolean;
        /** Why it did not, when it did not — safe to print verbatim. */
        reason?: string;
    };
    /**
     * What this process wants from the realtime subsystem.
     *
     * Both halves used to be assumed true, and both were wrong for a split
     * deployment. A `functions` or `worker` process has no websocket clients, so
     * consuming change events buys it a dedicated `LISTEN` connection to deliver
     * to nobody; and it is explicitly not the process that owns schema DDL, so
     * installing capture triggers from it contradicts the one-owner rule the
     * runtime otherwise refuses to boot without.
     *
     * Absent means both — every caller that predates this field is a
     * single-process deployment, where both are true. `false` is a process
     * that takes no part in realtime at all: nothing installed, nothing
     * consumed, and its writes not announced to the processes that serve
     * realtime (a script, a REPL).
     */
    realtime?: false | {
        /**
         * Consume change events: open the `LISTEN` connection, start CDC or the
         * app-level fallback. False for a process that serves no websockets.
         *
         * Writes made by a non-consuming process are still published: capture is
         * database triggers, so the publisher is the database.
         */
        subscribe: boolean;
        /**
         * Install what capture needs — the trigger function, the per-table
         * triggers, any channel-history tables. This is DDL, and it follows the
         * same single-owner rule as every other boot-time schema change.
         */
        provision: boolean;
    };
}
