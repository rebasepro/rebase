/**
 * A Corabase backend as a value the application holds.
 *
 * `createCorabaseBackend(options)` builds everything a backend is — the drivers,
 * auth, storage, the in-process client, every route group — and stops there:
 * it mounts nothing, starts no timer and adds no process listener. What happens
 * next is the caller's, one public method at a time:
 *
 * ```ts
 * const backend = await createCorabaseBackend({ database, auth, collections, provision: true });
 * app.route("/api/data", backend.routes.data());   // one group, at a path of your choosing
 * backend.mount(app, { basePath: "/api" });         // or every group, exactly as initializeCorabaseBackend lays them out
 * await backend.attachRealtime(server);             // the websocket
 * backend.start();                                  // cron, job workers, sweeps, the metrics sampler, the RLS audit
 * await backend.shutdown();
 * ```
 *
 * `initializeCorabaseBackend` (`../init.ts`) is those calls in that order, and
 * nothing else.
 *
 * @module
 */
import {
    AuthAdapter,
    BackendBootstrapper,
    BootstrappedAuth,
    DatabaseAdapter,
    DataDriver,
    HealthCheckResult,
    InitializedDriver,
    isSchemaEditingAdmin,
    isSQLAdmin,
    MountableRouter,
    RealtimeProvider,
    buildResourceGraph,
    computeSchemaVersion,
    parseEnvBoolean,
    ADMIN_ROLE,
    isDataPlaneScope,
    parseScope,
    validateScopes,
    resourceKeyOf,
    DEFAULT_STORAGE_SOURCE_KEY,
    MCP_APP_MODULES,
    type AdminScope,
    type AuthConfigDocument,
    type CorabaseServerClient,
    type StorageAuthorize,
    type TableDescriptor,
    type TableHooks
} from "@corabase/types";
import { createDataSourceRegistry, resolveDataSource, buildSdkData, buildRoutedSdkData, createAccessorSlugResolver, policyTableFromDescriptor, tableEffectiveRules, warnOnTableDdl } from "@corabase/common";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import nodePath from "node:path";
import { readFileSync } from "node:fs";
import { servedFrontendPaths } from "../serve-spa";
import { LEGACY_PROJECT_VIEW_FILE, PROJECT_VIEW_FILE, withProjectView, type McpAppCompiler, type McpAppResource } from "../mcp/mcp-apps";
import type { McpSkillsSource } from "../mcp/mcp-skills";
import { nodeSkillFiles } from "../mcp/mcp-skills-node";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createCorabaseClient } from "@corabase/client";

import { TableRegistry } from "../schema/table-registry";
import { resolveDeclaredTables } from "../schema/declared-tables";
import { builtInUsersTable, compileImplicitAuthTable, withBuiltInTables, type BuiltInTable } from "../schema/built-in-tables";
import {
    logUnprovisionedTables,
    tablesStoredBy,
    provisionTargetsFor,
    provisioningDisabled,
    type ProvisionTarget,
    provisionSqlFiles,
    provisionTablePolicies,
    provisionTableSchema,
    PROVISIONING_OFF_NOTICE,
    PROVISIONING_OFF_SKIP_REASON,
    verifyProvisioningConnection
} from "../boot/provision";
import { enforceSchemaStamp, resolveSchemaMismatchPolicy } from "../boot/schema-stamp";
import { DEFAULT_DRIVER_ID, DefaultDriverRegistry, DriverRegistry } from "../services/driver-registry";
import { createRequestDriverResolver } from "../services/request-driver";
import { createRoutedRealtimeService } from "../services/routed-realtime-service";

import { RestApiGenerator } from "../api/rest/api-generator";
import { createAuthMiddleware } from "../auth/middleware";
import { refuseUnhonouredImpersonation } from "../auth/impersonation";
import { reportSimulatedContext } from "../auth/simulation";
import { createAdapterAuthMiddleware, createAdapterCallerResolution } from "../auth/adapter-middleware";
import { scopeDataDriver, SERVICE_IDENTITY } from "../auth/rls-scope";
import { createBuiltinAuthAdapter, isBuiltinAuthAdapterId } from "../auth/builtin-auth-adapter";
import { withBackendServiceKey } from "../auth/adapter-service-key";
import { ApiError, errorHandler } from "../api/errors";
import { createSchemaDriftDetector } from "../api/schema-drift";
import { installRootErrorHandler, installUnmatchedApiEnvelope } from "../api/root-error-handler";
import { recordMountPath } from "../api/mount-path";
import type { HonoEnv } from "../api/types";
import { logger, setLogLevel } from "../utils/logger";
import { aliasLegacyEnvironment, legacyEnvironmentConflicts } from "../legacy-env";
import { createBootAnnouncements, type BootAnnouncements } from "./boot-announcements";
import { FilesFailedToLoadError } from "../utils/load-failure";
import { formatByteSize } from "../utils/byte-size";
import { tsMorphInstallSentence } from "../utils/dev-dependency-command";
import { configureMiddlewares } from "../init/middlewares";
import { initializeStorage, assertStorageAccessControlConfigured } from "../init/storage";
import { resolveStorageAccessControl } from "../storage/policies";
import {
    SCHEMA_CHANGE_CHANNEL,
    ensureBaasCatalogTables,
    ensureSchemaChangeEventTrigger,
    createStoragePoliciesStore,
    createStoragePoliciesRoutes,
    storeBackedStorageAuthorize,
    createWebhooksStore,
    createWebhookAdminRoutes,
    createRolesStore,
    createRolesAdminRoutes,
    createCronJobsStore,
    createCronJobsAdminRoutes,
    createDbAdminRoutes,
    createDbCatalogRoutes,
    createDbInsightsRoutes,
    type DbSqlSource,
    type StoragePoliciesStore,
    type WebhooksStore,
    type RolesStore,
    type CronJobsStore
} from "../baas";
import { LEGACY_WEBHOOK_DELIVERY_TASK, WebhookDispatcher, WEBHOOK_DELIVERY_TASK, type QueuedWebhookDelivery } from "../services/webhook-service";
import { loadOpenApiGenerator, mountOpenApiDocs, type OpenApiDocsAudience, type OpenApiGenerator } from "../init/docs";
import { createHealthCheck } from "../init/health";
import { createShutdown } from "../init/shutdown";
import { createLiveSchemaRoutes, noRepositoryOff, readAccountIdentity } from "../api/live-schema-routes";
import { uiConfigBounds } from "../ui-config/ui-config-bounds";
import { deprecatedAlias } from "../api/mount";
import {
    commitPathsFor,
    usesVersionedMigrations,
    DEFAULT_SCHEMA_PATH
} from "../schema-edit/project-root";
import { createGitHubRepository } from "../schema-edit/github-repository";
import { previewRemoteSchema } from "../schema-edit/remote-source";
import { refuseWhenRepositoryIsAhead } from "../schema-edit/deployed-schema-guard";
import type { SchemaEditServing } from "../schema-edit/apply-schema-change";
import type { EditedSchema, TableSourceEdit, TableSourceEditor } from "../api/table-source-editor";
import type { PreviewedSource } from "../api/live-schema-routes";
import type { CompiledTable } from "@corabase/types";
import { inCurrentSchema } from "@corabase/types";
import { realpathSync } from "node:fs";
import { replaceableRoutes, type ReplaceableRoutes } from "./replaceable-routes";
import { createLocalGitRepository, findRepositoryRoot } from "../schema-edit/local-git-repository";
import { createRlsAudit, type RlsAudit } from "../rls-audit";
import { startExpiredTokenSweep } from "../auth/expired-token-sweep";
import { startHistoryRetentionSweep } from "../history/retention-sweep";
import {
    ALL_RUNTIME_SURFACES,
    trimmedSurfaces,
    resolveOwnership,
    resolveSurfaces,
    type RuntimeSurface
} from "../init/surfaces";
import { injectCallbackClient } from "../init/callback-client";
import { handGlobalHooksTo } from "../init/global-hooks";
import { createJwtService, DEFAULT_REFRESH_EXPIRES_IN, processJwtService, type JwtService } from "../auth/jwt";
import { createJwksRoutes } from "../auth/jwks-routes";
import { readRuntimeVersion } from "../boot/version-skew";
import { createStorageMaintenanceRoutes } from "../storage/maintenance-routes";
import { orphanSweepJobs } from "../storage/orphan-sweep";
import type { LoadedCronJob } from "../cron/cron-loader";
import {
    createOrphanScanService,
    STORAGE_ORPHANS_TASK,
    type OrphanScanService,
    type OrphanScanTaskPayload
} from "../storage/orphan-scans";
import { supportsRlsScoping } from "../auth/rls-scope";
import { createOAuthStore, type OAuthStore } from "../mcp/oauth-store";
import { parsePublicUrlAliases } from "../mcp/public-origins";
import { devLoopbackOrigin } from "../utils/dev-port";
import { createDeviceLoginStore } from "../auth/device-login-store";
import { createUiPreferencesStore } from "../ui-config/ui-preferences-store";
import { createUiConfigRoutes, UI_CONFIG_FILE } from "../ui-config/ui-config-routes";
import { composableLayers, readUiPreferenceLayers, type UiPreferenceSources } from "../ui-config/ui-preference-layers";
import { findProjectRoot } from "../schema-edit/project-root";
import { createOAuthRoutes, grantIdentityFromRepository } from "../mcp/oauth-routes";
import { createMcpRoutes, createMcpWellKnownRoutes } from "../mcp/mcp-routes";
import type { McpCaller } from "../mcp/mcp-tools";
import { createPlatformMcpRoutes, PLATFORM_MCP_PATH } from "../mcp/platform-mcp";
import type { McpStorageAccess } from "../mcp/storage-tools";
import { ADMIN_APPS_MCP_PATH, createAdminAppsMcpRoutes } from "../mcp/admin-apps-mcp";
import {
    BackendStorageConfig,
    createStorageRoutes,
    createUploadConstraintResolver,
    createUploadPathResolver,
    DEFAULT_MAX_FILE_SIZE,
    DEFAULT_STORAGE_ID,
    DefaultStorageRegistry,
    StorageController,
    StorageRegistry
} from "../storage";
import { readOnlyAuthorizeData, storageRateLimitCost } from "../storage/routes";
import type { ApiKeyStore } from "../auth/api-keys/api-key-store";
import { createApiKeyStore } from "../auth/api-keys/api-key-store";
import { createApiKeyRoutes, createPersonalKeyRoutes } from "../auth/api-keys/api-key-routes";
import { createApiKeyPreAuth, createFunctionScopeGuard, createTusScopeGuard, resolveApiKey } from "../auth/api-keys/api-key-middleware";
import type { KeyTargets } from "../auth/api-keys/key-grant";
import { createPlatformTokenPreAuth, platformTokensFromEnv } from "../auth/platform-token";
import { createRequireAuth } from "../auth/middleware";
import { accessModelFromAuthTable, callerScopes, keyOwnerResolverFor, requireScope, requireScopeByMethod, type AccessControl, type KeyOwnerResolver } from "../auth/access";
import { createScopeRoutes } from "../auth/scope-routes";
import { verifyCredentialAgainst, type VerifiedCredential } from "../auth/verify-credential";
import { AUTH_CONFIG_LIMIT, createAuthLimiters, createDataRateLimiter, createDataRateLimitCheck, DEFAULT_FUNCTIONS_ANONYMOUS_LIMIT, requestClientAddress, type DataRateLimitConfig } from "../auth/rate-limiter";
import { MemoryRateLimitStore } from "../auth/rate-limit-store";
import { createSqlRateLimitStore } from "../auth/sql-rate-limit-store";
import { resolveRateLimitStoreKind } from "../auth/resolve-rate-limit-store";
import { warnOnAuthTableDataHooks } from "../auth/auth-table-hooks-warning";
import { warnOnImplicitAuthSecrets } from "../auth/implicit-auth-secrets";
import { seedInitialAdmin } from "../auth/seed-admin";
import { createHistoryRoutes } from "../history";
import type { HistoryService } from "../history/history-routes";
import type { EmailService } from "../email";
import { createEmailService, createUnconfiguredEmailService } from "../email";
import { activeDevEmailSink, devEmailSinkFor } from "../email/dev-sink";
import type { OAuthProvider } from "../auth/interfaces";
import { isAuthAdapter, resolveRequireAuth } from "../auth/require-auth";
import {
    assertNoReplacedResourceConfig,
    graphToDataSources,
    graphToStorageSources,
    graphTopics,
    graphQueues,
    warnOnDeprecatedBucketOptions
} from "../boot/resource-adapters.js";
import { assertEveryKindBindable } from "../boot/resource-resolvers.js";
import { createTopicRuntime, topicJobHandlers } from "../topics/runtime.js";
import { createQueueRuntime, queueJobHandlers } from "../queues/runtime.js";
import type { CronScheduler } from "../cron";
import type { JobQueue } from "../jobs";
import { setUpPush } from "../push/set-up";
import { createPushRoutes } from "../push/push-routes";
import type { MetricsHistory } from "../metrics/history-recorder.js";
import type { ProvisionOptions, CorabaseAuthConfig, CorabaseBackendOptions } from "./options";
import type { BackendServices } from "./services";
import { runInBackendScope, type BackendScope } from "./scope";
import { noCollectionsCause, unprotectedTableAnswer } from "./no-collections";

/**
 * A backend's HTTP surface, one route group at a time.
 *
 * Each group is a self-contained Hono sub-app: it carries the middleware it
 * needs — the auth context that puts `user`, `driver` and `scopes` on the
 * request, its rate limits, its admin gate — so it answers the same wherever it
 * is mounted:
 *
 * ```ts
 * app.route("/v2/data", backend.routes.data());
 * app.route("/hooks", backend.routes.functions());   // getDriver(c) and getUser(c) work inside
 * ```
 *
 * What a group does not carry is the process-wide HTTP hygiene `mount()`
 * installs ahead of every group — request ids, the global body limit,
 * compression, CSRF, the request log and the JSON envelope for errors and
 * unmatched paths. An application mounting groups one by one adds its own
 * (`hono/body-limit`, `app.onError(errorHandler)`).
 *
 * Every call returns a fresh router over the same handlers, so a group can be
 * mounted in several places. Asking for a group whose surface is off
 * (`surfaces: { data: false }`) throws: that backend never built it.
 */
export interface CorabaseRoutes {
    /**
     * The sign-in surface, normally at `/api/auth`: registration, sessions,
     * OAuth, password reset, `GET /config` (what the login screen offers),
     * the caller's own API keys (`/keys`) and the scope catalogue (`/scopes`).
     */
    auth(): Hono<HonoEnv>;
    /**
     * The data API, normally at `/api/data`: the collections' REST routes and
     * their history, behind authentication, RLS scoping and rate limits.
     */
    data(): Hono<HonoEnv>;
    /**
     * File storage, normally at `/api/storage` — or, with no storage
     * configured, the router that says so (`STORAGE_NOT_CONFIGURED`).
     */
    storage(): Hono<HonoEnv>;
    /**
     * Custom functions, normally at `/api/functions` — or the forwarder to the
     * process that serves them, when this one has a `functionsUpstream`.
     */
    functions(): Hono<HonoEnv>;
    /**
     * Every admin-gated surface, normally at `/api/admin`: users and roles,
     * service API keys, live schema editing and the schema editor, storage
     * maintenance, backups, the RLS audit, SQL export, the development
     * mailbox and the log reader. Cron's admin surface is {@link cron}.
     */
    admin(): Hono<HonoEnv>;
    /** The cron admin surface — list, trigger, read runs — normally at `/api/admin/cron`. */
    cron(): Hono<HonoEnv>;
    /** The project contract a generated SDK reads, normally at `/api/meta`. */
    meta(): Hono<HonoEnv>;
    /**
     * The table descriptors, redacted per caller — `GET /tables` — normally at
     * `/api/schema`. Part of the meta surface: what the zero-config CMS, the
     * Studio and MCP views render tables from.
     */
    schema(): Hono<HonoEnv>;
    /**
     * Web Push subscriptions, normally at `/api/push`: the VAPID key and a
     * signed-in browser's subscribe and unsubscribe. Throws when the backend
     * was created without `push`.
     */
    push(): Hono<HonoEnv>;
    /**
     * The declared SQL functions (`defineRpc`), normally at `/api/rpc`:
     * `POST /<name>` with a JSON body of named arguments, run as the caller.
     * Part of the data surface; with no RPC declared, every name answers
     * `404 RPC_NOT_FOUND`.
     */
    rpc(): Hono<HonoEnv>;
}

/** A route group, by the name `routes` gives it. */
type MountGroup = keyof CorabaseRoutes;

/** Where {@link CorabaseBackend.mount} puts the backend. */
export interface BackendMountOptions {
    /** The prefix every group is mounted under. Default `/api`. */
    basePath?: string;
}

/** How {@link CorabaseBackend.attachRealtime} attaches the websocket. */
export interface AttachRealtimeOptions {
    /**
     * The URL path the socket accepts upgrades on. The SDK dials its `baseUrl`
     * with no extra segment while HTTP goes to `${baseUrl}/api`, so the default
     * is the base path given to `mount()` with a trailing `/api` removed —
     * `/api` → `/`, `/x/api` → `/x` — and `/` when nothing was mounted. An
     * upgrade to any other path is left for the server's other listeners.
     */
    path?: string;
}

/**
 * A backend built by {@link createCorabaseBackend}: everything constructed,
 * nothing mounted, nothing started.
 */
export interface CorabaseBackend {
    /**
     * The in-process client — what `corabase` from `@corabase/server` is inside
     * every request, cron run and job this backend serves (and everywhere,
     * once it is the process default: {@link setDefaultBackend}).
     * `dataAsAdmin`, `sql`, `storage`, `bucket` and `email` call the drivers
     * and controllers directly; `auth`, `admin`, `functions` and `cron` reach
     * this backend's routes in-process, without an HTTP server and wherever
     * (or whether) the application mounted them.
     */
    corabase: CorabaseServerClient;
    /** @deprecated Renamed to `corabase`; the same client. */
    rebase: CorabaseServerClient;

    /**
     * What this backend holds and its requests ask it for: its JWT keys
     * (`services.jwt` signs and verifies its tokens), its access model, its
     * API-key store, its rate limiters, its collections. Its own — another
     * backend in the same process has others.
     *
     * ```ts
     * const token = await backend.services.jwt.generateAccessToken("u1", ["editor"]);
     * ```
     */
    services: BackendServices;

    /**
     * The identity and scopes behind a bearer credential — a session token,
     * an `rk_` API key or the service key — as this backend's routes judge
     * it, for an app's own socket or tunnel. Null exactly when the routes
     * would refuse it: it does not verify or has expired, its session was
     * revoked, its account is gone or disabled. A session's roles are the
     * account's now, not the ones the token claims. Throws when the backend
     * cannot answer (`503 DATABASE_UNAVAILABLE`).
     */
    verifyCredential(token: string): Promise<VerifiedCredential | null>;
    driverRegistry: DriverRegistry;
    driver: DataDriver;
    realtimeServices: Record<string, RealtimeProvider>;
    realtimeService: RealtimeProvider;
    auth?: BootstrappedAuth;
    history?: { historyService: HistoryService };
    /**
     * Stored metrics for this deployment, when it can keep any.
     *
     * Absent on a driver with no SQL admin. The `/metrics/history` route turns
     * that absence into a named 501 rather than an empty series, because an
     * empty chart and "this deployment keeps no history" look identical.
     */
    metricsHistory?: MetricsHistory;
    storageRegistry?: StorageRegistry;
    storageController?: StorageController;
    /** The cron scheduler. Its jobs are registered; `start()` starts its timers. */
    cronScheduler?: CronScheduler;
    /**
     * The durable job queue, when `jobs.enabled` is set and the driver can run
     * SQL. Enqueueing works at once; `start()` starts the workers. Present on
     * the instance because the *producers* live in application code:
     *
     * ```ts
     * const dispatcher = new WebhookDispatcher({ jobQueue: backend.jobQueue });
     * backend.jobQueue?.register(WEBHOOK_DELIVERY_TASK, ctx => dispatcher.deliverQueuedJob(ctx.payload, ctx));
     * backend.jobQueue?.register(LEGACY_WEBHOOK_DELIVERY_TASK, ctx => dispatcher.deliverQueuedJob(ctx.payload, ctx));
     * ```
     */
    jobQueue?: JobQueue;

    /** The route groups, each mountable on its own. */
    routes: CorabaseRoutes;

    /**
     * The whole backend as one fetch handler, laid out as `mount()` lays it
     * out at `/api`. For in-process calls, tests and scripts — no server, no
     * port: `await backend.fetch(new Request("http://local/api/data/posts"))`.
     */
    fetch(request: Request): Promise<Response>;

    /**
     * Mount every group this backend serves onto `app` under `basePath`, with
     * the process-wide middleware in front of them — exactly the layout
     * `initializeCorabaseBackend` produces, legacy aliases included. Call it
     * before adding routes of your own under the same prefix.
     */
    mount(app: Hono<HonoEnv>, options?: BackendMountOptions): void;

    /**
     * Attach the realtime websocket to an HTTP server. Does nothing when the
     * `realtime` surface is off or the driver offers no realtime. Once only.
     */
    attachRealtime(server: Server, options?: AttachRealtimeOptions): Promise<void>;

    /**
     * Start what runs on a timer: the cron scheduler, the job workers, the
     * expired-token and history-retention sweeps, the metrics sampler and the
     * scheduled RLS audit — each only where `ownership` gives it to this
     * process. Idempotent.
     */
    start(): void;

    /**
     * Re-introspect the live database schema (in zero-code / BaaS mode) or
     * refresh declared tables and swap REST, OpenAPI, Realtime, MCP and
     * `GET /api/schema/tables` in place without restarting.
     */
    reloadSchema(): Promise<{ tables: number; revision: number; unprotectedTables: { schema: string; table: string }[] }>;

    /**
     * Attach a table's hooks after the backend is built.
     *
     * Use this instead of mutating anything the registries hold. Every
     * registry normalizes its collections through `{ ...c }`, so the backend
     * registry and each driver's registry hold **separate copies** of the same
     * table — assigning to one is invisible to the driver that actually
     * invokes them, and the hooks silently never fire. This writes to all of
     * them. Each hook receives the table's descriptor as `table`.
     *
     * It REPLACES the hooks the table declared. To keep them, attach a hooks
     * object that calls them (`definition.config.hooks`) as well.
     */
    setTableHooks(slug: string, hooks: TableHooks): void;

    /**
     * The compiled descriptors of the tables this backend declares, in
     * definition order — what `GET /api/schema/tables` serves. Empty for a
     * backend that introspects the database.
     */
    getTableDescriptors(): readonly TableDescriptor[];

    /** The compiled descriptor of the table served at `/api/data/<slug>`, if it is declared. */
    getTableDescriptor(slug: string): TableDescriptor | undefined;

    /**
     * Deep health check that verifies database connectivity.
     * Returns latency and component status.
     */
    healthCheck(): Promise<HealthCheckResult>;

    /**
     * Stop what `start()` started and `attachRealtime()` attached, waiting for
     * work in flight (cron runs, jobs, `waitUntil()` tasks) within the budget.
     *
     * The HTTP server is the application's: it is closed — drained, then
     * force-closed at the deadline — only when passed as `options.server`.
     *
     * @param timeoutMs - Maximum time (ms) to wait for drain before giving up
     *                    (default: 15000). Pass 0 to wait without a deadline.
     */
    shutdown(timeoutMs?: number, options?: { server?: Server }): Promise<void>;
}

/** Where the backend's own control plane is laid out, for `fetch` and the in-process client. */
const IN_PROCESS_BASE_PATH = "/api";

/**
 * Type guard to detect whether `database` is a `DatabaseAdapter`.
 */
export function isDatabaseAdapter(db: unknown): db is DatabaseAdapter {
    return typeof db === "object" && db !== null && "initializeDriver" in db && "type" in db && !("initializeAuth" in db);
}

/**
 * The bootstrapper built-in auth runs on: the default source's. The same
 * choice the boot makes once the drivers are open (`defaultBootstrapper`),
 * made from the list alone.
 */
function authBootstrapperOf(bootstrappers: readonly BackendBootstrapper[]): BackendBootstrapper | undefined {
    return bootstrappers.find(b => b.isDefault)
        ?? bootstrappers.find(b => b.id === DEFAULT_DRIVER_ID || b.type === DEFAULT_DRIVER_ID)
        ?? bootstrappers[0];
}

/**
 * The tables built-in auth serves whatever the project declares: its own
 * users table, the auth table of a project that declares none. None when
 * auth is an `AuthAdapter` (it owns its users), when there is no auth, and
 * when the database offers no auth table of its own.
 */
function resolveBuiltInTables(config: CorabaseBackendOptions): BuiltInTable[] {
    if (!config.auth || isAuthAdapter(config.auth)) return [];
    const definition = config.database
        ? config.database.defaultAuthTable
        : authBootstrapperOf(config.bootstrappers ?? [])?.defaultAuthTable;
    return definition ? [builtInUsersTable(compileImplicitAuthTable(definition))] : [];
}

/**
 * Present a `DatabaseAdapter` as a `BackendBootstrapper`.
 *
 * The `database` convenience path — one adapter, no explicit source keys —
 * funnels through here. `adapterToBootstrapper` in `boot/driver.ts` does the
 * same job for the multi-source path, and the two stay separate because only
 * that one carries a registry id and a default flag; this path has exactly one
 * driver and needs neither.
 *
 * Both wrappers rebuild the bootstrapper field by field, which means any
 * capability nobody remembers to list is dropped in silence — no type error,
 * because every one of them is optional, and no runtime error either, because
 * the caller's own fallback for "driver does not implement this" is to skip.
 * That is not hypothetical: `ensureTableSchema` was missing from both
 * wrappers for months, so every managed tenant booted with no collection tables
 * and 500'd on every data route. `bootstrapper-forwarding.test.ts` now asserts
 * both wrappers pass through the whole optional surface.
 */
export function wrapDatabaseAdapter(dbAdapter: DatabaseAdapter): BackendBootstrapper {
    return {
        type: dbAdapter.type,
        initializeDriver: (initConfig: unknown) =>
            dbAdapter.initializeDriver(initConfig as import("@corabase/types").DatabaseAdapterInitConfig),
        initializeRealtime: dbAdapter.initializeRealtime
            ? (_config: unknown, driverResult: InitializedDriver) =>
                dbAdapter.initializeRealtime!(driverResult)
            : undefined,
        initializeAuth: dbAdapter.initializeAuth,
        defaultAuthTable: dbAdapter.defaultAuthTable,
        initializeHistory: dbAdapter.initializeHistory,
        initializeWebsockets: dbAdapter.initializeWebsockets,
        verifyConnection: dbAdapter.verifyConnection
            ? (driverResult) => dbAdapter.verifyConnection!(driverResult)
            : undefined,
        ensureTableSchema: dbAdapter.ensureTableSchema
            ? (collections, driverResult, log) =>
                dbAdapter.ensureTableSchema!(collections, driverResult, log)
            : undefined,
        ensureTablePolicies: dbAdapter.ensureTablePolicies
            ? (collections, driverResult, log) =>
                dbAdapter.ensureTablePolicies!(collections, driverResult, log)
            : undefined,
        ensureRlsRuntime: dbAdapter.ensureRlsRuntime
            ? (driverResult) => dbAdapter.ensureRlsRuntime!(driverResult)
            : undefined,
        ensureSqlFiles: dbAdapter.ensureSqlFiles
            ? (dir, driverResult, log) => dbAdapter.ensureSqlFiles!(dir, driverResult, log)
            : undefined,
        finalizeSecurityPosture: dbAdapter.finalizeSecurityPosture
            ? (driverResult) => dbAdapter.finalizeSecurityPosture!(driverResult)
            : undefined,
        readTablesSchemaVersion: dbAdapter.readTablesSchemaVersion
            ? (driverResult) => dbAdapter.readTablesSchemaVersion!(driverResult)
            : undefined,
        stampTablesSchemaVersion: dbAdapter.stampTablesSchemaVersion
            ? (version, driverResult) => dbAdapter.stampTablesSchemaVersion!(version, driverResult)
            : undefined,
        getAdmin: dbAdapter.getAdmin
    };
}

/**
 * Functions and crons each come from values or from a directory, never both.
 *
 * Both would be two answers to "what does `/api/functions/send` run", and any
 * rule picking one — values first, the directory first, a merge — is a rule a
 * reader has to know to predict the server. Refused at the first line of boot,
 * naming the pair, before anything is loaded.
 */
function assertOneSourceEach(config: Pick<CorabaseBackendOptions, "functions" | "functionsDir" | "crons" | "cronsDir">): void {
    if (config.functions && config.functionsDir) {
        throw new Error(
            "Both `functions` and `functionsDir` are set. Pass one: `functions: await loadFunctions(dir)` " +
            "is the same as `functionsDir: dir`, so keep whichever reads better and drop the other."
        );
    }
    if (config.crons && config.cronsDir) {
        throw new Error(
            "Both `crons` and `cronsDir` are set. Pass one: `crons: await loadCrons(dir)` " +
            "is the same as `cronsDir: dir`, so keep whichever reads better and drop the other."
        );
    }
}

/** `provision` with every part answered. */
interface ResolvedProvision {
    /** The database role, and the framework's own tables. */
    database: boolean;
    /** The declared tables' schema, policies and stamp (`ProvisionOptions.tables`). */
    tables: boolean;
    realtime: boolean;
    /**
     * `provision: false`: this backend changes nothing in its database. Kept
     * apart from the three above because the reason a step is skipped differs
     * — "nothing here changes the database" rather than "another process in
     * this deployment provisions" — and the boot log has to say the right one.
     */
    off: boolean;
}

function resolveProvision(provision: boolean | ProvisionOptions | undefined): ResolvedProvision {
    if (provision === undefined) {
        // A JavaScript caller can leave out what the types require; the answer
        // is still not ours to pick.
        throw new Error(
            "createCorabaseBackend needs `provision`: `true` to create what this backend serves (tables, " +
            "RLS policies, change capture, the framework's own tables), `false` to change nothing in the database."
        );
    }
    if (typeof provision === "boolean") {
        return { database: provision, tables: provision, realtime: provision, off: !provision };
    }
    return {
        database: true,
        tables: provision.tables ?? true,
        realtime: provision.realtime ?? true,
        off: false
    };
}

/**
 * Build a backend: open the drivers, provision what `options.provision` allows,
 * initialise auth, storage and the in-process client, and build every route
 * group. Mounts nothing, starts no timer, adds no process listener — see
 * {@link CorabaseBackend} for the steps that do.
 *
 * Writes no process global either. The backend holds its own JWT keys, access
 * model, API-key store, rate-limit counts and client (`backend.services`,
 * `backend.corabase`), and code it runs — a function, a cron job, a hook — sees
 * it as `corabase`. The module-level API (`corabase` outside any request,
 * `verifyAccessToken`, `getAccessModel`, …) answers for the process default,
 * which {@link setDefaultBackend} sets and `initializeCorabaseBackend` sets for
 * its backend. The one process-wide setting it touches is the log level, and
 * only when `logging.level` is given: the logger is the process's.
 *
 * What it reads process-wide is the resource graph: the `database()`,
 * `bucket()`, `topic()` and `queue()` declarations are module-level values,
 * and every backend in the process sees all of them. So a process holds one
 * project's resources — several backends of that project are fine, two
 * projects declaring different resources are not.
 *
 * What the build logs at info is written when the backend first serves — see
 * `boot-announcements.ts` — so a script that builds one and never mounts it
 * prints nothing of the boot's on its stdout.
 */
export async function createCorabaseBackend(options: CorabaseBackendOptions): Promise<CorabaseBackend> {
    settleLegacyEnvironment();
    const announcements = createBootAnnouncements();
    try {
        const backend = await announcements.run(() => buildCorabaseBackend(options, announcements));
        announcements.built();
        return backend;
    } catch (error) {
        announcements.failed();
        throw error;
    }
}

/**
 * The `REBASE_*` → `CORABASE_*` copy again, now that the application's own
 * module code has run (see `aliasLegacyEnvironment`), and a word about any
 * variable set under both names to different values — the `CORABASE_*` one is
 * what this backend uses.
 */
function settleLegacyEnvironment(): void {
    aliasLegacyEnvironment();
    const conflicts = legacyEnvironmentConflicts();
    if (conflicts.length === 0) return;
    logger.warn(
        `These variables are set under both names, to different values: ${conflicts.map(c => `${c.current} / ${c.legacy}`).join(", ")}. ` +
        "The CORABASE_ name is the one used; change or remove the REBASE_ one so the two cannot be read as the same setting."
    );
}

async function buildCorabaseBackend(options: CorabaseBackendOptions, announcements: BootAnnouncements): Promise<CorabaseBackend> {
    // A copy, down to the auth config, because the build fills in what the
    // caller left out — the users collection it discovers, for one — and the
    // options are the caller's. Written back, a second backend built from the
    // same `auth` object bootstrapped auth against the first one's users
    // collection. An adapter is an instance and is passed as it is.
    const config: CorabaseBackendOptions = {
        ...options,
        auth: options.auth && !isAuthAdapter(options.auth) ? { ...options.auth } : options.auth
    };
    const provision = resolveProvision(config.provision);
    if (provision.off) logger.info(PROVISIONING_OFF_NOTICE);
    // Why a provisioning step does not run, when it does not — the same words
    // in every step's line, so the log reads as one decision.
    const provisionSkipReason = provision.off ? PROVISIONING_OFF_SKIP_REASON : undefined;

    // One level system, and the process's: every line any backend in this
    // process writes goes through the one logger, so the level is set only
    // when this backend was asked to set it. This used to also call
    // `configureLogLevel`, which replaced `console.debug`/`console.log`/
    // `console.warn` with no-ops — so `LOG_LEVEL=warn` silenced not just this
    // server's info lines but every `console.log` in the process: a
    // dependency's, and the project's own debugging. Irreversibly, since the
    // originals were discarded.
    if (config.logging?.level !== undefined) setLogLevel(config.logging.level);

    // Before anything reads the config: a project still declaring resources the
    // old way is refused here rather than booted with them ignored. First
    // statement of substance on purpose — after this line, `config` is known not
    // to carry a declaration nothing will honour.
    assertNoReplacedResourceConfig(config);
    assertOneSourceEach(config);

    // The graph replaces both. Read once here so everything below sees one
    // answer: the registry is populated by the config module's own
    // declarations, which have already been evaluated by the time a backend is
    // being initialised with them.
    const resourceGraph = buildResourceGraph();
    assertEveryKindBindable(resourceGraph);
    warnOnDeprecatedBucketOptions(resourceGraph);
    const declaredDataSources = graphToDataSources(resourceGraph);
    const declaredStorageSources = graphToStorageSources(resourceGraph);

    logger.debug("Initializing Corabase Backend");

    const isProduction = process.env.NODE_ENV === "production";

    // What this process serves, and what it owns. Both default to everything,
    // so a caller that passes neither builds the backend this server has always
    // booted. Resolved here, before anything is built, so every gate below reads
    // one already-decided answer rather than re-deriving it from optionals.
    const surfaces = resolveSurfaces(config.surfaces, process.env);
    const ownership = resolveOwnership(config.ownership, process.env);
    // `trimmedSurfaces`, not `disabledSurfaces`: a surface that is off by
    // default was not turned off by anyone, and counting it made every
    // deployment in the fleet announce itself as partial. See its docblock.
    const offSurfaces = trimmedSurfaces(surfaces);
    if (offSurfaces.length > 0) {
        // Said once, at info: a request answering 404 because this process was
        // never meant to serve it is indistinguishable, from the client side,
        // from a broken deployment. This line is the only thing that tells the
        // difference, so it must not be at debug.
        logger.info("Partial runtime surface — some routes are not served by this process", {
            serving: ALL_RUNTIME_SURFACES.filter(surface => surfaces[surface]),
            notServing: offSurfaces
        });
    }

    // Declared data sources — the server-vs-direct transport distinction, and
    // which data source a path is routed to.
    const dataSourceRegistry = createDataSourceRegistry(
        declaredDataSources.length > 0 ? declaredDataSources : undefined
    );

    // ─── Declared tables ─────────────────────────────────────────────────
    //
    // `defineTable` is the one front door. The definitions are compiled here —
    // fail closed: a table with no usable `rls`, an `"inherit"` without
    // `defaultRls`, a relation outside the set, all refuse the boot with one
    // `SchemaDefinitionError`. The compiled tables are what the drivers are
    // opened with and what the table registry serves.
    const declaredTables = await resolveDeclaredTables({
        tables: config.tables,
        defaultRls: config.defaultRls,
        schemaDir: config.schemaDir
    });
    // Built-in auth always has exactly one auth table: the declared
    // `defineAuthTable`, or — when none is declared — the auth bootstrapper's
    // own (`corabase.users`), so a project's users are a collection whoever
    // wrote the declaration. An `AuthAdapter` owns its users: nothing is added.
    const builtInTables = resolveBuiltInTables(config);
    /**
     * The declared tables as served: with the built-in tables that apply.
     * What the drivers open with, what boot provisions and what the registry
     * serves; `declaredTables` stays what the source declares.
     */
    const servedDeclaredTables = withBuiltInTables(declaredTables, builtInTables, message => logger.warn(message));
    if (servedDeclaredTables !== declaredTables) {
        logger.debug("Serving built-in auth's tables beside the declared ones", {
            tables: servedDeclaredTables.descriptors.slice(declaredTables.descriptors.length).map(table => table.slug)
        });
    }
    const tableRegistry = new TableRegistry();
    tableRegistry.replaceAll(servedDeclaredTables.tables);
    /** The declared tables whose compiled policies are served; replaced by a live schema apply. */
    let servedPolicyTables: readonly TableDescriptor[] = servedDeclaredTables.descriptors;
    /** The compiled tables served — what a live schema edit plans against; replaced by a live schema apply. */
    let servedCompiledTables: readonly CompiledTable[] = declaredTables.tables;
    if (declaredTables.source === "schemaDir") {
        logger.info("Loaded the declared tables", { count: declaredTables.defs.length, dir: config.schemaDir });
    }

    // Global table hooks — applied to every table, on all data paths: each
    // driver is handed `config.hooks` directly, as declared. Zero-code
    // webhooks attach separately as passive mutation listeners so `globalHooks`
    // keeps its exact identity.
    let activeWebhookDispatcher: WebhookDispatcher | undefined;
    const webhookMutationListener = {
        // Only the tables a webhook names: every other table keeps the
        // driver's fast write paths.
        watches: (slug: string): boolean => activeWebhookDispatcher?.watchesTable(slug) ?? false,
        afterSave: async (props: Parameters<NonNullable<TableHooks["afterSave"]>>[0]) => {
            if (!activeWebhookDispatcher) return;
            const event = props.status === "existing" ? "UPDATE" : "INSERT";
            activeWebhookDispatcher.enqueueEntityChange(
                props.table.slug,
                event,
                String(props.id),
                props.values,
                props.previousValues
            );
        },
        afterDelete: async (props: Parameters<NonNullable<TableHooks["afterDelete"]>>[0]) => {
            if (!activeWebhookDispatcher) return;
            activeWebhookDispatcher.enqueueEntityChange(
                props.table.slug,
                "DELETE",
                String(props.id),
                props.values
            );
        }
    };
    // The auth table's secret columns are private in its descriptor whatever
    // the declaration says (the compiler sees to it); say so when the
    // declaration does not. See implicit-auth-secrets.ts.
    warnOnImplicitAuthSecrets(declaredTables.tables);

    // Declared collections, or the database's own schema.
    //
    // This was a `mode` flag the caller set, which could disagree with the
    // collections it was set alongside — the server then warned and threw the
    // collections away. There is no such state now: declaring collections is
    // what makes them served.
    //
    // Derived from what actually RESOLVED, not from what was configured: a
    // `schemaDir` pointing at nothing declares nothing, and treating that
    // as "declared" would serve an empty API and never look at the database.
    const introspectCollections = declaredTables.tables.length === 0;
    // Only the surprising branch is worth a line every boot. Serving what you
    // declared is what a developer already expects; deriving collections from
    // the database because nothing was declared is the state people debug for
    // an hour before finding out it happened.
    if (introspectCollections) {
        logger.info("No tables declared — deriving them from the database schema");
    } else {
        logger.debug("Serving declared tables");
    }

    // `defaultRls` is resolved by the compiler, from the index that exports
    // it, so the server and `db push` agree on what a table's rules are.

    const realtimeServices: Record<string, RealtimeProvider> = {};
    const delegates: Record<string, DataDriver> = {};

    // ─── Resolve bootstrappers ───────────────────────────────────────────
    let bootstrappers: BackendBootstrapper[] = config.bootstrappers || [];
    if (config.database) {
        const dbAdapter = config.database;
        logger.debug("Using DatabaseAdapter", { type: dbAdapter.type });
        bootstrappers = [wrapDatabaseAdapter(dbAdapter)];
    }

    if (bootstrappers.length === 0) {
        throw new Error("No bootstrappers or database adapter provided. Cannot initialize database drivers.");
    }

    let defaultDriverId = DEFAULT_DRIVER_ID;

    let defaultDriverResult: InitializedDriver | undefined = undefined;
    // Tables a driver found while deriving collections and did not serve, for
    // the answer the data API gives when it then has nothing to serve.
    const unprotectedTables: { schema: string; table: string }[] = [];

    /** What each bootstrapper's `initializeDriver` returned, by bootstrapper. */
    const driverResults = new Map<BackendBootstrapper, InitializedDriver>();
    /** The tables the introspecting drivers found, as each described them from its catalogue. */
    const introspectedTables: TableDescriptor[] = [];

    // ─── Collection schema ───────────────────────────────────────────────
    //
    // Create any collection tables the database is missing, BEFORE any driver
    // initializes: the driver introspects the tables during initialization, and
    // attaches its change-capture triggers to them, so a table created after
    // this point stays uninstrumented until the next restart.
    //
    // This runs here — inside the function every boot path calls — rather than
    // in `bootFromBundle`, which is where it used to live and therefore only
    // ever ran for managed tenants. An app shipping its own image called
    // `initializeCorabaseBackend` directly, got no tables, and served sign-in
    // while 500ing every data route. See ../boot/provision. Whether it runs at
    // all is `provision.tables`.
    // One target per data source, the default first. Each source gets exactly
    // the tables whose `database` names it: this used to hand every same-engine
    // table to the default, so a table for `database("analytics")` was
    // created in the default database and the analytics one stayed empty.
    const provisionTargets = provisionTargetsFor(bootstrappers, config.database, config.provisioningDriverResult);
    const provisionTarget = provisionTargets[0];
    const sourceShapes = provisionTargets.map(t => ({ key: t.key ?? DEFAULT_DRIVER_ID, engine: t.engine }));
    const declaredDescriptors = servedDeclaredTables.descriptors;
    const provisionableBy = new Map<ProvisionTarget, TableDescriptor[]>();
    const storedBySome = new Set<string>();
    for (const target of provisionTargets) {
        const mine = tablesStoredBy(declaredDescriptors, target.key ?? DEFAULT_DRIVER_ID);
        provisionableBy.set(target, mine);
        for (const table of mine) storedBySome.add(table.slug);
    }
    logUnprovisionedTables(declaredDescriptors, storedBySome, sourceShapes);
    const provisionable = provisionableBy.get(provisionTarget) ?? [];
    // What the boot appliers plan from: the compiled tables themselves.
    const compiledBySlug = new Map(servedDeclaredTables.tables.map(table => [table.descriptor.slug, table]));
    // Nothing declared, and built-in auth's tables served beside what the
    // driver derives: still the framework's to provision, as the auth tables
    // beside them are. Their policies are what let the request role read
    // them at all — `corabase.users` with RLS off is withheld from it.
    const introspectedAuthTables = introspectCollections ? builtInTables.map(builtIn => builtIn.table.descriptor) : [];
    if (introspectCollections) {
        for (const builtIn of builtInTables) compiledBySlug.set(builtIn.table.descriptor.slug, builtIn.table);
    }
    const compiledOf = (slug: string) => compiledBySlug.get(slug);

    // Before that first query: ask the database whether it is there at all. The
    // adapter's connection diagnosis — the box that names the host, the port and
    // `docker compose up -d db` — used to live only inside `initializeDriver`,
    // which runs after this, so the one failure it was written for never reached
    // it. See `verifyProvisioningConnection`.
    await verifyProvisioningConnection(provisionTarget);

    let schemaOutcome = await provisionTableSchema(provisionable, compiledOf, provisionTarget, {
        introspecting: introspectCollections,
        provision: provision.tables,
        skipReason: provisionSkipReason
    });
    if (introspectedAuthTables.length > 0) {
        await provisionTableSchema(introspectedAuthTables, compiledOf, provisionTarget, {
            provision: provision.tables,
            skipReason: provisionSkipReason
        });
    }
    for (const target of provisionTargets.slice(1)) {
        const mine = provisionableBy.get(target) ?? [];
        if (mine.length === 0) continue;
        logger.info(`Provisioning ${mine.length} table(s) on data source "${target.key}"`);
        // The same question for every database that gets tables, not only the
        // first: a second source that is down would otherwise fail inside the
        // DDL with the redacted "Failed query" this probe exists to pre-empt.
        await verifyProvisioningConnection(target);
        const outcome = await provisionTableSchema(mine, compiledOf, target, {
            introspecting: introspectCollections,
            provision: provision.tables,
            skipReason: provisionSkipReason
        });
        if (outcome.status === "applied" && schemaOutcome.status === "applied") {
            schemaOutcome = { status: "applied", applied: schemaOutcome.applied + outcome.applied };
        }
    }

    // 1. Initialize all drivers
    for (const bootstrapper of bootstrappers) {
        const b = bootstrapper;
        logger.debug("Running bootstrapper for driver", { driverId: b.id || bootstrapper.type });
        if (b.isDefault) {
            defaultDriverId = b.id || bootstrapper.type;
        }

        const driverResult = await bootstrapper.initializeDriver({
            tables: servedDeclaredTables.tables,
            introspectCollections,
            // Nothing declared: the driver derives the tables, and built-in
            // auth's tables are served beside them — by the source auth lives
            // on, the default.
            ...(introspectCollections && builtInTables.length > 0 && bootstrapper === authBootstrapperOf(bootstrappers)
                ? { builtInTables }
                : {}),
            dataSourceKey: b.id || DEFAULT_DRIVER_ID,
            baas: config.baas,
            // So the driver's drift check can say something true about WHY a
            // table is missing. Its warning used to assert that "this runtime
            // applies the collection schema at boot" and point at
            // CORABASE_MIGRATE_ON_BOOT — advice that was unactionable for every
            // app whose boot path had no provisioning step at all.
            schemaProvisioning: {
                attempted: schemaOutcome.status === "applied",
                reason: schemaOutcome.status === "skipped" ? schemaOutcome.reason : undefined
            },
            // Two separate questions, and a split deployment answers them
            // differently. `subscribe` is "does this process have anyone to
            // deliver change events to" — false for the roles that serve no
            // websockets, which is what stops a worker holding a dedicated
            // LISTEN connection for nothing. `provision` is DDL, and it follows
            // the same single-owner rule as the tables and the policies: the
            // capture triggers are installed once, by the process that owns the
            // schema, and every other process then reads what they publish.
            realtime: {
                subscribe: surfaces.realtime,
                provision: provision.realtime
            },
            // Everything else opening the driver may change — the role
            // requests run as under RLS, its grants, the branch metadata. Off
            // only when this backend provisions nothing at all.
            provision: provision.database
        });
        // Each driver runs global hooks from its own registry — see `handGlobalHooksTo`.
        // User-declared `config.hooks` is handed untouched (preserving identity);
        // zero-code webhook dispatch attaches as a passive mutation listener.
        if (config.hooks) {
            handGlobalHooksTo(b.id || bootstrapper.type, driverResult, config.hooks);
        }
        driverResult.tableRegistry?.addMutationListener?.(webhookMutationListener);
        delegates[b.id || bootstrapper.type] = driverResult.driver;
        // Kept because a later step has to hand each bootstrapper back its own
        // result: `finalizeSecurityPosture` reaches into the driver it
        // initialized, and only the default driver's result was retained here.
        driverResults.set(bootstrapper, driverResult);

        // In baas mode the driver reports what it found in the database.
        // `undefined` means it never looked — it has no introspection support,
        // so baas mode can only ever serve nothing. Say so at boot rather than
        // letting every request 404 against a server that claims to be healthy.
        if (introspectCollections) {
            const driverName = b.id || bootstrapper.type;
            if (!driverResult.tables) {
                throw new Error(
                    `Driver "${driverName}" cannot derive tables from the database schema, ` +
                    "and this project declared none. Declare tables in backend/schema, or use a driver that " +
                    "implements introspection (e.g. @corabase/server-postgres)."
                );
            }
            if (driverResult.tables.length === 0) {
                logger.warn(
                    `Driver "${driverName}" found no tables to serve. The data API will not be mounted. ` +
                    "Create tables (migrations, SQL, any tool) and restart."
                );
            }
        }

        // Only when the driver was asked to describe the schema: a project
        // that declared its own tables must not have more injected into it by
        // whatever the database happens to contain.
        if (introspectCollections && driverResult.tables?.length) {
            introspectedTables.push(...driverResult.tables);
        }
        if (introspectCollections && driverResult.unprotectedTables?.length) {
            unprotectedTables.push(...driverResult.unprotectedTables);
        }

        if ((b.id || bootstrapper.type) === defaultDriverId || !defaultDriverResult) {
            defaultDriverResult = driverResult;
        }

        if (bootstrapper.initializeRealtime) {
            const realtime = await bootstrapper.initializeRealtime({}, driverResult);
            if (realtime) {
                realtimeServices[b.id || bootstrapper.type] = realtime;
            }
        }
    }

    const driverRegistry = DefaultDriverRegistry.create(delegates);

    // What introspection found, as the drivers described it from the
    // catalogue: `GET /api/schema/tables` serves a database-only project to
    // the zero-config CMS, the schema version covers it, and a global hook
    // gets its table's descriptor.
    if (introspectCollections && introspectedTables.length > 0) {
        tableRegistry.replaceAll(introspectedTables);
    }

    // `get`, not `getOrDefault`: a default adapter that produced no driver is
    // reported below by name, rather than as an unknown database.
    const defaultDriver = driverRegistry.get(defaultDriverId);
    if (!defaultDriver || !defaultDriverResult) {
        // Named, because the reader's next question is "which one" and the
        // answer is not obvious from a multi-source configuration: the default
        // is whichever adapter is marked `isDefault`, or the first declared.
        throw new Error(
            `The "${defaultDriverId}" data source is the default, and its adapter's ` +
            "`initializeDriver` returned nothing usable. Adapters that ran: " +
            `${bootstrappers.map(b => b.id || b.type).join(", ") || "none"}. ` +
            "Check that adapter's connection configuration."
        );
    }
    const defaultBootstrapper = bootstrappers.find(b => b.id === defaultDriverId || b.type === defaultDriverId) || bootstrappers[0];

    // The unscoped driver of the database a table lives in (`database` on
    // `defineTable`); `undefined` when that source has no driver here.
    const unscopedDriverServing = (table: TableDescriptor): DataDriver | undefined => {
        const key = table.database ?? DEFAULT_DRIVER_ID;
        return key === DEFAULT_DRIVER_ID ? defaultDriver : driverRegistry.get(key);
    };
    const defaultRealtimeService = defaultDriverResult.realtimeProvider;

    // Resolve a collection path (e.g. "products", "authors/1/posts") to its
    // data-source key — shared by the data-driver router and the realtime
    // router. Falls back to the default key for unknown paths.
    const keyForCollectionPath = (collectionPath: string): string => {
        const slug = collectionPath.replace(/^\/+/, "").split("/")[0]?.split("?")[0];
        if (!slug) return DEFAULT_DRIVER_ID;
        const table = tableRegistry.named(slug);
        if (!table) return DEFAULT_DRIVER_ID;
        return resolveDataSource({ dataSource: table.database }, dataSourceRegistry).key;
    };

    // ── Data-source misconfiguration check ────────────────────────────────
    // A table whose database has no registered driver is never served by the
    // default driver in its place — that would put its rows in the wrong
    // database — so its requests are answered 503 NOT_CONFIGURED, naming the
    // database (`services/request-driver.ts`). Said at boot, by name, so the first
    // sign is not a failing request.
    {
        const unresolved = new Map<string, string[]>();
        for (const table of tableRegistry.list()) {
            const key = table.database;
            if (key === undefined || key === DEFAULT_DRIVER_ID) continue; // always maps to the default
            if (!driverRegistry.has(key)) {
                const slugs = unresolved.get(key) ?? [];
                slugs.push(table.slug);
                unresolved.set(key, slugs);
            }
        }
        for (const [key, slugs] of unresolved) {
            logger.warn(
                `[DataSource] No driver registered for database "${key}" ` +
                `(used by: ${slugs.join(", ")}). Requests to these tables are answered ` +
                "503 NOT_CONFIGURED — declare the database in backend/resources.ts " +
                `(database("${key}")) and bind its connection string, so a bootstrapper with this id is opened.`
            );
        }
    }

    // The access model — the app's declared roles and scopes — before anything
    // that reads it: the registration guard refuses a default role holding an
    // admin-plane scope, and every scope check consults it. Built from the
    // `auth` options of the table defined with `defineAuthTable`.
    // The auth table is the one compiled with `descriptor.auth` (`defineAuthTable`).
    const authTable = tableRegistry.authTable();
    const accessModel = accessModelFromAuthTable(authTable?.descriptor.auth, authTable?.descriptor.slug);
    const personalKeysEnabled = authTable?.descriptor.auth?.personalKeys === true;

    // 2. Initialize Auth & History via the default driver's bootstrapper
    let authConfigResult: BootstrappedAuth | undefined = undefined;
    let serviceKey: string | undefined;
    let authAdapter: AuthAdapter | undefined;
    // This backend's tokens: signed and verified with its own secret and keys
    // when `auth.jwtSecret` gives it some. A backend given none — one that
    // authenticates through an adapter, or a server wired by hand that calls
    // `configureJwt` itself — signs with the process default's, as it always
    // has: it has no keys of its own to keep apart.
    let jwt: JwtService = processJwtService;

    if (config.auth) {
        if (isAuthAdapter(config.auth)) {
            // ── New path: User provided an AuthAdapter directly ──────────
            authAdapter = config.auth;
            serviceKey = authAdapter.serviceKey;

            if (authAdapter.initialize) {
                await authAdapter.initialize();
            }

            logger.debug("Using AuthAdapter", { id: authAdapter.id });

            // The backend exposes `auth?: BootstrappedAuth`, so an
            // adapter-based backend fills it from the adapter's own user
            // management — the same field, whichever way auth was configured.
            authConfigResult = {
                userService: authAdapter.userManagement ?? {}
            };
        } else {
            // ── CorabaseAuthConfig — wrap in built-in adapter ──
            const safeAuthConfig = config.auth as CorabaseAuthConfig;

            // The built-in auth subsystem (users, sessions, repository) is
            // bootstrapped on the DEFAULT driver. If the auth table is routed
            // to a non-default database, login would read/write the default
            // one while the table's data views hit another — a split-brain
            // user store. Warn loudly.
            const authDatabase = authTable?.descriptor.database;
            if (authTable && authDatabase !== undefined && authDatabase !== DEFAULT_DRIVER_ID) {
                logger.warn(
                    `[Auth] The auth table "${authTable.descriptor.slug}" is in database ` +
                    `"${authDatabase}", but the built-in auth system always uses the default database. ` +
                    `Move the auth table to the default database, or replace auth with an AuthAdapter ` +
                    `that manages users in "${authDatabase}".`
                );
            }

            // The auth write path does not run the table's save pipeline, on
            // purpose — say so when the table expects otherwise.
            warnOnAuthTableDataHooks(authTable);

            if (safeAuthConfig.jwtSecret) {
                jwt = createJwtService({
                    secret: safeAuthConfig.jwtSecret,
                    accessExpiresIn: safeAuthConfig.accessExpiresIn || "1h",
                    refreshExpiresIn: safeAuthConfig.refreshExpiresIn || DEFAULT_REFRESH_EXPIRES_IN,
                    signingKeys: safeAuthConfig.signingKeys,
                    activeKid: safeAuthConfig.activeKid
                });
            }

            // ── Service Key Validation ───────────────────────────────────
            if (safeAuthConfig.serviceKey) {
                if (safeAuthConfig.serviceKey.length < 32) {
                    throw new Error(
                        "CORABASE_SERVICE_KEY is too short. Must be at least 32 characters. " +
                        "Generate one with: node -e \"logger.info(require('crypto').randomBytes(48).toString('base64'))\""
                    );
                }
                serviceKey = safeAuthConfig.serviceKey;
                logger.debug("Service key configured for script/server-to-server authentication");
            }

            if (defaultBootstrapper.initializeAuth) {
                logger.debug("Bootstrapping authentication via driver protocol");
                // The driver finds the auth table among the tables it was
                // opened with (`defineAuthTable`: its descriptor carries `auth`).
                authConfigResult = await defaultBootstrapper.initializeAuth(
                    safeAuthConfig,
                    defaultDriverResult
                );

                // The built-in auth adapter is created after OAuth providers
                // are resolved (below) so it only needs to be constructed once.

                logger.info("Authentication initialized");
            } else {
                logger.warn("Auth requested but default bootstrapper does not support initializeAuth");
            }
        }
    }

    // ─── RLS policies ────────────────────────────────────────────────────
    //
    // The companion to the table creation above, and it has to be here rather
    // than beside it: generated policies call the `auth.*` helper functions, and
    // `CREATE POLICY` validates those exist — they are created during auth
    // initialization, which just finished. A table without its policies is not
    // servable either, so skipping this half only changes the symptom from a 500
    // to an empty result.
    //
    // With the driver each source initialized above, not the stand-in the
    // schema hooks ran on before any driver existed (`provisioningDriverResult`
    // is a bare connection): the policy step reads what the driver settled at
    // connect — whether its admin switch is live, which decides where the
    // server-or-admin policies go. Handed the stand-in, it never saw a switch
    // and wrote them TO public on every managed boot, undoing each `db push`.
    const initializedTarget = (target: ProvisionTarget): ProvisionTarget => {
        for (const [bootstrapper, initialized] of driverResults) {
            if (bootstrapper === target.bootstrapper) return { ...target, driverResult: initialized };
        }
        return target;
    };
    // The project's backend/sql, between auth (a file may call cora.uid())
    // and the policies (a policy may call a function a file defines). A file
    // that fails throws here, and the boot with it — see provisionSqlFiles.
    await provisionSqlFiles(config.sqlDir, initializedTarget(provisionTarget), {
        provision: provision.tables,
        skipReason: provisionSkipReason
    });
    const policyOutcome = await provisionTablePolicies(provisionable, compiledOf, initializedTarget(provisionTarget), {
        introspecting: introspectCollections,
        provision: provision.tables,
        skipReason: provisionSkipReason
    });
    if (introspectedAuthTables.length > 0) {
        await provisionTablePolicies(introspectedAuthTables, compiledOf, initializedTarget(provisionTarget), {
            provision: provision.tables,
            skipReason: provisionSkipReason
        });
    }
    for (const source of provisionTargets.slice(1)) {
        const mine = provisionableBy.get(source) ?? [];
        if (mine.length === 0) continue;
        const target = initializedTarget(source);
        // The helper functions the policies call arrive with the auth tables
        // on the default source only. A second database needs them created on
        // its own, or every CREATE POLICY below fails and the source denies
        // every user read while reporting itself healthy.
        if (provision.tables && !provisioningDisabled() && target.bootstrapper.ensureRlsRuntime) {
            await target.bootstrapper.ensureRlsRuntime(target.driverResult);
        }
        await provisionTablePolicies(mine, compiledOf, target, {
            introspecting: introspectCollections,
            provision: provision.tables,
            skipReason: provisionSkipReason
        });
    }

    // ── Is the database's authorization actually in force? ───────────────────
    //
    // The driver decided that at connect time, which on a fresh database is
    // before there is anything to decide from: a role that owns no tables does
    // not bypass RLS, so no isolation is configured — and then the steps above
    // create every table on that same connection, making it their owner, and an
    // owner is exempt from the policies on what it owns. The answer has to be
    // taken again now that the schema exists, on every driver that has one.
    //
    // Deliberately after the policies, not merely after the tables: a table with
    // RLS enabled and no policy is closed, so the window this closes is the one
    // where both halves are in place and only the role switch is missing.
    for (const bootstrapper of bootstrappers) {
        const result = driverResults.get(bootstrapper);
        if (!bootstrapper.finalizeSecurityPosture || !result) continue;
        await bootstrapper.finalizeSecurityPosture(result);
    }

    // ── Does this process match the schema it is about to serve? ─────────────
    //
    // Deliberately here, after the policies rather than after the tables: half a
    // schema is not a schema, and the missing half is the one whose absence
    // shows up as an empty result rather than an error. A process that just
    // provisioned stamps what it applied; every other process compares and says
    // so. See ./boot/schema-stamp.
    // `provisionTarget` already answered "which adapter owns the schema, and
    // through which handle" for the two steps above; the stamp is the third step
    // of the same job and reads it off the same object rather than resolving it
    // again. Two answers to that question is how the create path and the patch
    // path drifted apart elsewhere in this codebase.
    // The descriptors of the tables the default database holds — the set this
    // process provisions there, and so the set the stamp stands for.
    const provisionableSlugs = new Set(provisionable.map(collection => collection.slug));
    // Built-in auth's tables are the framework's, not the project's: the stamp
    // stands for the declared tables, as `cora doctor` and `db push` compute it.
    const builtInSlugs = new Set(servedDeclaredTables.descriptors.slice(declaredTables.descriptors.length).map(table => table.slug));
    await enforceSchemaStamp({
        tables: tableRegistry.list().filter(table => provisionableSlugs.has(table.slug) && !builtInSlugs.has(table.slug)),
        // What this process *did*, not what its role permits. The difference is
        // the chart's default: with an external migration Job every pod runs
        // CORABASE_MIGRATE_ON_BOOT=none, including the api, whose role still says
        // it may provision. Keyed on permission, the api would stamp a schema it
        // had not applied — overwriting the Job's answer with its own and making
        // the check agree with whatever booted last. Keyed on the outcome, the
        // Job stamps and the api compares, which is what each of them actually
        // is in that topology.
        provisioned: schemaOutcome.status === "applied" && policyOutcome.status === "applied",
        introspecting: introspectCollections,
        policy: resolveSchemaMismatchPolicy(),
        read: provisionTarget.bootstrapper.readTablesSchemaVersion
            ? () => provisionTarget.bootstrapper.readTablesSchemaVersion!(provisionTarget.driverResult)
            : undefined,
        stamp: provisionTarget.bootstrapper.stampTablesSchemaVersion
            ? version => provisionTarget.bootstrapper.stampTablesSchemaVersion!(version, provisionTarget.driverResult)
            : undefined
    });

    let historyConfigResult: { historyService: HistoryService } | undefined = undefined;
    // Zero-code BaaS mode can enable per-table history dynamically via `corabase.table_meta`,
    // so initialize history by default unless the caller explicitly turned it off (`history: false`).
    const effectiveHistory = config.history ?? (introspectCollections && defaultBootstrapper.initializeHistory ? true : undefined);
    if (effectiveHistory) {
        if (defaultBootstrapper.initializeHistory) {
            logger.debug("Bootstrapping entity history via driver protocol");
            historyConfigResult = await defaultBootstrapper.initializeHistory(effectiveHistory, defaultDriverResult) as { historyService: HistoryService } | undefined;

            // Inject the historyService into the driver so save/delete can record history.
            // The driver was created during initializeDriver() (before history was initialized),
            // so we must set it retroactively here.
            if (historyConfigResult?.historyService && defaultDriverResult.internals) {
                const internals = defaultDriverResult.internals as Record<string, unknown>;
                const driver = internals.driver as Record<string, unknown> | undefined;
                if (driver && "historyService" in driver) {
                    driver.historyService = historyConfigResult.historyService;
                }
            }

            logger.info("Entity history initialized");
        } else {
            logger.warn("History requested but default bootstrapper does not support initializeHistory");
        }
    }

    // ─── Internal per-process credential ───────────────────────────────────
    // When the user hasn't configured a CORABASE_SERVICE_KEY, generate a random
    // per-boot key so the singleton's control-plane APIs (auth, admin, storage,
    // functions) can still authenticate against the server's own middleware.
    // This key never leaves the process and is never logged.
    //
    // Resolved BEFORE route mounting so every admin surface — including the
    // adapter-created admin routes, whose middleware captures the key at
    // creation time — gates on the same key.
    //
    // Not for a process that forwards its functions to another one: its own
    // `corabase.functions.invoke(...)` crosses to that process carrying this
    // key, and a per-boot key is one the other process never heard of — every
    // call from a hook or a cron job answered 401 "Invalid or expired token".
    if (config.functionsUpstream && !surfaces.functions && !serviceKey) {
        throw new Error(
            "CORABASE_FUNCTIONS_UPSTREAM is set but CORABASE_SERVICE_KEY is not. This process's own " +
            "corabase.functions calls reach the functions process with the service key, so set CORABASE_SERVICE_KEY " +
            "to the same value on this process and on the functions process."
        );
    }
    const internalServiceKey = serviceKey || randomBytes(48).toString("base64");
    if (!serviceKey) {
        logger.info("No CORABASE_SERVICE_KEY configured. Generated internal per-boot key for singleton control-plane APIs.");
    }

    // For user-provided AuthAdapters (the built-in one receives the key at
    // creation below): expose the internal key so the adapter and the
    // websocket auth path recognize the singleton's control-plane requests —
    // on this backend's own view of the adapter, never written onto the
    // caller's instance, which another backend may share.
    if (authAdapter && !authAdapter.serviceKey) {
        authAdapter = withBackendServiceKey(authAdapter, internalServiceKey);
    }

    // ─── Zero-Code BaaS System Catalog (`rebase.*`) ──────────────────────
    // Provision `corabase.table_meta`, `corabase.storage_policies`, `corabase.webhooks`,
    // `corabase.cron_jobs` and `corabase.roles` so BaaS primitives work without custom code.
    const defaultSqlAdmin = isSQLAdmin(defaultDriver.admin) ? defaultDriver.admin : undefined;
    let baasCatalogReady = false;
    if (defaultSqlAdmin && provision.database) {
        try {
            await ensureBaasCatalogTables(defaultSqlAdmin);
            await ensureSchemaChangeEventTrigger(defaultSqlAdmin);
            baasCatalogReady = true;
        } catch (err) {
            logger.warn("[baas] Could not provision the cora.* catalog tables; zero-code catalog routes will be degraded.", {
                error: err instanceof Error ? err.message : String(err)
            });
        }
    } else if (defaultSqlAdmin) {
        baasCatalogReady = true;
    }

    // ─── API Key Store Bootstrap ──────────────────────────────────────────
    // Bootstrapped before the routers are built so `rk_` pre-auth can sit in
    // front of every admin surface (Hono runs middleware in registration order
    // — a `use()` after `route()` would never fire for that router).
    let apiKeyStore: ApiKeyStore | undefined;
    const apiKeyStoreResult = createApiKeyStore(defaultDriver, { provision: provision.database });
    if (apiKeyStoreResult) {
        apiKeyStore = apiKeyStoreResult;
        // Every backend runs this, one that provisions nothing included: built
        // with `provision: false` the store creates nothing and only reads, so
        // a table that is missing is named here at boot rather than met as a
        // 500 on the first request that carries a key.
        await apiKeyStore.ensureTable();
        logger.debug("Service API Keys initialized");
    }

    // ─── What an administrative gate must re-read, per request ───────────
    //
    // An access token was minted up to an hour ago. Everything that has
    // happened since — a demotion, a sign-out-everywhere, a password reset — is
    // invisible to a gate that reads its `roles` claim, and the scopes an admin
    // surface checks come from those roles. So every admin gate re-reads both
    // from the database on every request: a revoked token must not download a
    // database dump, and a demoted admin must not mint themselves a key.
    //
    // Same repository, same two questions, wired once here so a new admin
    // surface inherits the answer instead of having to remember it.
    const adminIdentityRepo = (
        authConfigResult?.authRepository ?? authConfigResult?.userService
    ) as import("../auth/interfaces").AuthRepository | undefined;
    const adminGateIdentity = {
        resolveRoles: typeof adminIdentityRepo?.getUserRoleIds === "function"
            ? (uid: string) => adminIdentityRepo.getUserRoleIds(uid)
            : undefined,
        revocationRepo: typeof adminIdentityRepo?.getTokensValidAfter === "function"
            ? adminIdentityRepo
            : undefined
    };

    // A personal key acts as its owner as they are now, so it needs an account
    // store to read the owner from. With `personalKeys` off — or an external
    // auth adapter that keeps accounts elsewhere — no resolver is installed and
    // every personal key is refused, which is also what switching the flag off
    // does to the keys already minted.
    let resolveKeyOwner: KeyOwnerResolver | undefined;
    if (personalKeysEnabled) {
        if (typeof adminIdentityRepo?.getUserById === "function" && typeof adminIdentityRepo.getUserRoleIds === "function") {
            // One read of the owner per request: exists, not disabled, roles.
            resolveKeyOwner = keyOwnerResolverFor(adminIdentityRepo);
        } else {
            logger.warn(
                "[Auth] auth.personalKeys is on, but this backend's auth keeps no account store Corabase can " +
                "read a key's owner from (an external AuthAdapter). Personal API keys are refused."
            );
        }
    }
    // This backend's roles and scopes. Every scope check on its routes, its
    // socket and its key verification reads this one, never another
    // backend's — a role declared here grants nothing anywhere else.
    // Backed by a mutable reference so zero-code roles stored in `corabase.roles`
    // take effect live without restarting the server.
    let liveAccessModel: import("@corabase/types").AccessModel = accessModel;
    let liveDefaultRole: string | undefined;
    const access: AccessControl = {
        get model() {
            return liveAccessModel;
        },
        resolveKeyOwner
    };

    // What a key's scope target may name, read when a key is minted.
    let servedFunctionNames: string[] = [];
    const keyTargets: KeyTargets = {
        collections: () => tableRegistry.list().map(table => table.slug),
        functions: () => servedFunctionNames,
        buckets: () => storageRegistry?.list() ?? [DEFAULT_STORAGE_SOURCE_KEY]
    };

    // Authenticates `rk_` bearer tokens in front of the JWT-based admin gates,
    // so a key holding an admin-plane scope genuinely reaches that surface.
    const apiKeyPreAuth = apiKeyStore
        ? createApiKeyPreAuth({ store: apiKeyStore, driver: defaultDriver })
        : undefined;

    // `rpt_` tokens the hosting platform mints for a project member — read-only
    // admin scopes, minutes long, bound to this project. Off unless the platform
    // set its public key and this project's audience; see `auth/platform-token`.
    // In front of the admin group where the `rk_` pre-auth is, and for the same
    // reason: the auth adapter's own admin router sits on `/admin` and
    // authenticates everything under it, ahead of each surface's gate. What a
    // token then reaches is the surfaces' scope checks to decide, exactly as
    // for a key.
    const platformTokens = await platformTokensFromEnv(process.env);
    const platformTokenPreAuth = createPlatformTokenPreAuth(platformTokens);

    // A backup download link — `GET /admin/backups/download?key=…&token=…`,
    // minted behind the Backups gate by `POST /admin/backups/download-url` —
    // stands in for the admin's header on that one request, for one backup and
    // 60 seconds, so a browser can stream a dump to disk. It is answered ahead
    // of every gate in the admin group: the auth adapter's admin routers,
    // mounted after it, authenticate everything under that prefix. A request
    // without `token` passes through to them untouched.
    let backupLinkRouter: Hono<HonoEnv> | undefined;
    if (surfaces.admin) {
        const { createBackupLinkRoutes, backupDestinationFromEnv } = await import("../backup");
        backupLinkRouter = createBackupLinkRoutes({
            getDestination: () => backupDestinationFromEnv(process.env)
        });
    }

    // How the auth surfaces below sign a caller in when the app brought its
    // own auth adapter (`config.auth`): through it, as `/data` does. The
    // framework's JWT check answered such a backend "JWT secret not
    // configured" (500). The built-in adapter is created further down; until
    // then `authAdapter` is only ever the app's, and the framework's check is
    // the built-in judgement these routes always made.
    const requireCaller = authAdapter ? { require: createAdapterCallerResolution(authAdapter).require } : {};

    const apiKeyRouter = apiKeyStore && surfaces.admin
        ? createApiKeyRoutes({
            store: apiKeyStore,
            serviceKey: internalServiceKey,
            targets: keyTargets,
            // A key minted here may outlive the session that minted it, so this
            // is the single most valuable thing a stale token can reach.
            ...adminGateIdentity,
            ...requireCaller
        })
        : undefined;

    // Ahead of the adapter's auth router in the auth group, which is mounted on
    // the prefix above this one and would otherwise see these requests first.
    let personalKeyRouter: Hono<HonoEnv> | undefined;
    if (apiKeyStore && surfaces.auth) {
        personalKeyRouter = new Hono<HonoEnv>();
        if (apiKeyPreAuth) personalKeyRouter.use("/*", apiKeyPreAuth);
        personalKeyRouter.route("/", createPersonalKeyRoutes({
            store: apiKeyStore,
            enabled: personalKeysEnabled,
            serviceKey: internalServiceKey,
            targets: keyTargets,
            ...adminGateIdentity,
            ...requireCaller
        }));
    }
    const scopeRouter = createScopeRoutes({
        serviceKey: internalServiceKey,
        apiKeyPreAuth,
        ...adminGateIdentity,
        ...requireCaller
    });

    // One rate-limit store shared by the data, functions and storage limiters:
    // the budget is per caller, not per router — private stores would silently
    // multiply every caller's allowance. An operator-provided store is
    // respected as-is.
    //
    // Across *processes* the same argument applies and the default cannot make
    // it: a process cannot read its own replica count, so `memory` stays the
    // default and a deployment that knows it has peers asks for `sql`. The
    // refusal for an unrecognised value is in `resolveRateLimitStoreKind` — this
    // setting fails silently in every other direction, so the moment it is read
    // is the only moment it can be caught.
    const rateLimitWindowMs = config.rateLimit?.windowMs ?? 15 * 60 * 1000;
    const sharedRateLimitStore = config.rateLimit?.store ?? (
        resolveRateLimitStoreKind(process.env) === "sql"
            // `undefined` when the driver has no SQL admin — it warns and we
            // fall back, rather than refusing to serve on a deployment whose
            // driver cannot give it.
            ? createSqlRateLimitStore(defaultDriver, { provision: provision.database })
            : undefined
    );
    const rateLimitStore = sharedRateLimitStore ?? new MemoryRateLimitStore(rateLimitWindowMs);
    // The auth limiters too — login, reset, the OTP and MFA attempt budgets —
    // this backend's own, counting in the shared store when there is one and
    // in their own memory otherwise.
    const authLimiters = createAuthLimiters(sharedRateLimitStore);
    const authConfigLimiter = authLimiters.named(AUTH_CONFIG_LIMIT);
    const rateLimitConfig: DataRateLimitConfig | undefined =
        config.rateLimit?.enabled !== false
            ? { ...config.rateLimit, store: rateLimitStore, serviceKey: internalServiceKey }
            : undefined;

    // ── What this backend's requests ask it for ──────────────────────────
    //
    // Everything below that verifies a token, checks a scope, counts a hit or
    // resolves a key reads it from here — through a closure where a router is
    // built, through `c.var.services` on a request — never from a process
    // global. `topics` and `queues` are filled in once the job queue exists.
    const services: BackendServices = {
        jwt,
        access,
        authLimiters,
        rateLimitStore: sharedRateLimitStore,
        clientAddress: requestClientAddress,
        apiKeyStore,
        tables: () => tableRegistry.list()
    };
    /**
     * Every route group's first middleware: this backend's services on the
     * request, and the rest of the request run in its scope — so a function,
     * a hook or a callback it reaches sees this backend as `corabase`, however
     * many backends the process holds.
     *
     * `ownScope` is declared further down, once the in-process client exists.
     * No request reaches a group before then: an application mounts the groups
     * through the backend this function returns, and the in-process app the
     * client dispatches into is declared further down still.
     */
    const provideServices: MiddlewareHandler<HonoEnv> = async (c, next) => {
        c.set("services", services);
        return runInBackendScope(ownScope, next);
    };

    // 3. Initialize Storage
    const { storageRegistry, storageController } = await initializeStorage(config.storage, isProduction);

    // 4. The auth adapter, and the routers it contributes.
    //
    // ── Auth Capabilities Endpoint ───────────────────────────────────────
    // Exposes adapter capabilities so the frontend knows what's available
    // (login form vs external redirect, OAuth providers, etc.)
    //
    // Rate-limited like the rest of the unauthenticated auth surface: it is
    // public and it counts users on every call, so an uncapped caller can make
    // a login screen's cheapest request the backend's busiest query. This is
    // the *only* handler for the path — the auth router used to carry a second
    // copy that this registration shadowed, returning a different shape.
    //
    // It also says whether storage is configured. The admin panel reads this
    // document on every load, so the flag spares it asking `/storage/sources`
    // on a deployment with no bucket.
    //
    // Part of the auth group like every other `/auth` route: a process that
    // serves no sign-in (a `functions` or `worker` role) has no login screen to
    // describe, and no ingress sends it that traffic.
    const authConfigHandler: MiddlewareHandler<HonoEnv> = async (c) => {
        const capabilities = await authAdapter!.getCapabilities();
        return c.json({
            ...capabilities,
            storage: Boolean(storageRegistry || storageController),
            // Only where the door is mounted: the built-in adapter, with the
            // platform's key set.
            ...(platformTokens && authAdapter && isBuiltinAuthAdapterId(authAdapter.id)
                ? { platformSignIn: platformTokens.signInUrl ? { url: platformTokens.signInUrl } : {} }
                : {})
        } satisfies AuthConfigDocument);
    };

    // The adapter's own routers. Its contract returns the structural
    // `MountableRouter` (a `fetch` and a `routes` array) rather than `Hono`, so
    // that `@corabase/types` needs no hono dependency — that single `import
    // type` was putting a server framework into every browser app's lockfile.
    // `.route()` wants the concrete class, and this package genuinely depends
    // on hono, so the narrowing happens here, once. The shape is duck-checked
    // rather than trusted, because an adapter is third-party code.
    const adapterRouter = (router: MountableRouter, kind: string): Hono<HonoEnv> => {
        if (typeof router.fetch !== "function" || !Array.isArray(router.routes)) {
            throw new Error(
                `Auth adapter "${authAdapter?.id}" returned something that is not a mountable router `
                + `from create${kind}Routes(): expected an object with a \`fetch\` method and a \`routes\` `
                + "array, which is what Hono and every router like it provides."
            );
        }
        return router as Hono<HonoEnv>;
    };
    let adapterAuthRouter: Hono<HonoEnv> | undefined;
    let adapterAdminRouter: Hono<HonoEnv> | undefined;

    /**
     * Device sign-in's store, its table made — or undefined, with one line
     * saying why, so the rest of auth boots without it. It is opt-in, and an
     * operator who switched it on should get a server that signs in every
     * other way and a log line naming what did not mount, as `/mcp` does.
     */
    const prepareDeviceLogin = async (
        option: { verificationUrl: string } | undefined
    ): Promise<import("../auth/device-login-routes").DeviceLoginRoutesConfig | undefined> => {
        if (!option) return undefined;
        try {
            new URL(option.verificationUrl);
        } catch {
            throw new Error(
                `auth.deviceLogin.verificationUrl is ${JSON.stringify(option.verificationUrl)}; give the absolute URL ` +
                "of the page that approves a device sign-in, e.g. https://app.example.com/device."
            );
        }
        const store = createDeviceLoginStore(defaultDriver, { provision: provision.database });
        if (!store) {
            logger.error("[auth] auth.deviceLogin is set, but this data driver cannot run SQL to keep pending sign-ins — device sign-in is off.");
            return undefined;
        }
        try {
            await store.ensureTables();
        } catch (error) {
            logger.error("[auth] Could not prepare the device sign-in table — device sign-in is off.", { error });
            return undefined;
        }
        return { store, verificationUrl: option.verificationUrl };
    };

    if (config.auth) {
        if (!isAuthAdapter(config.auth)) {
            const safeAuthConfig = config.auth as CorabaseAuthConfig;
            const oauthProviders: OAuthProvider<unknown>[] = [...(safeAuthConfig.providers || [])];

            // Resolve configured OAuth providers via data-driven registration.
            // Each entry maps a config key to its factory function name and required fields.
            // `factory` is a key of the auth module, not a `string`.
            //
            // Twelve names were listed here as bare strings and looked up with
            // `authModule` double-cast to `Record<string, …>`, which tied them to
            // nothing: rename or misspell one and `createFn` is `undefined` and
            // the boot dies on "createFn is not a function", naming neither the
            // provider nor the export. The template literal keeps the union to
            // the provider factories rather than every export of the module.
            type ProviderFactory = Extract<keyof typeof import("../auth"), `create${string}Provider`>;
            const OAUTH_PROVIDERS: Array<{
                key: keyof CorabaseAuthConfig;
                factory: ProviderFactory;
                requiredFields: string[];
            }> = [
                { key: "google", factory: "createGoogleProvider", requiredFields: ["clientId"] },
                { key: "linkedin", factory: "createLinkedinProvider", requiredFields: ["clientId", "clientSecret"] },
                { key: "github", factory: "createGitHubProvider", requiredFields: ["clientId", "clientSecret"] },
                { key: "microsoft", factory: "createMicrosoftProvider", requiredFields: ["clientId", "clientSecret"] },
                // `clientId` or `bundleIds` — `createAppleProvider` refuses neither.
                { key: "apple", factory: "createAppleProvider", requiredFields: ["teamId", "keyId", "privateKey"] },
                { key: "facebook", factory: "createFacebookProvider", requiredFields: ["clientId", "clientSecret"] },
                { key: "twitter", factory: "createTwitterProvider", requiredFields: ["clientId", "clientSecret"] },
                { key: "discord", factory: "createDiscordProvider", requiredFields: ["clientId", "clientSecret"] },
                { key: "gitlab", factory: "createGitLabProvider", requiredFields: ["clientId", "clientSecret"] },
                { key: "bitbucket", factory: "createBitbucketProvider", requiredFields: ["clientId", "clientSecret"] },
                { key: "slack", factory: "createSlackProvider", requiredFields: ["clientId", "clientSecret"] },
                { key: "spotify", factory: "createSpotifyProvider", requiredFields: ["clientId", "clientSecret"] }
            ];

            for (const { key, factory, requiredFields } of OAUTH_PROVIDERS) {
                const providerConfig = safeAuthConfig[key] as Record<string, unknown> | undefined;
                if (providerConfig && requiredFields.every(f => Boolean(providerConfig[f]))) {
                    const authModule = await import("../auth");
                    // The *name* is checked (see `ProviderFactory` above); the
                    // call is not. Each factory declares its own config shape,
                    // so indexing by a runtime name gives a union of twelve
                    // signatures, and calling a union intersects its parameters
                    // into something no single provider's config satisfies. The
                    // shapes are validated by `requiredFields` a line above.
                    const createFn = authModule[factory] as (cfg: Record<string, unknown>) => OAuthProvider<unknown>;
                    oauthProviders.push(createFn(providerConfig));
                }
            }

            // Re-create the built-in adapter with all resolved OAuth providers
            // The auth table's `onCreateUser` / `onResetPassword`, compiled.
            const authTableHooks = tableRegistry.authTable()?.auth;
            // On unless the app turns it off, as the runtime has it. Left off
            // when unset, a backend booted here answered the refresh token in
            // the body, which a browser client (cookie mode by default) does
            // not keep: every reload of its app showed the login screen.
            const cookieAuth = safeAuthConfig.cookieAuth === false ? undefined : (safeAuthConfig.cookieAuth ?? {});
            const deviceLogin = await prepareDeviceLogin(safeAuthConfig.deviceLogin);
            authAdapter = createBuiltinAuthAdapter({
                authRepository: authConfigResult!.authRepository as import("../auth/interfaces").AuthRepository ?? authConfigResult!.userService as import("../auth/interfaces").AuthRepository,
                // This backend's keys, limits and roles — the adapter signs,
                // verifies and judges for it alone.
                jwt,
                limiters: authLimiters,
                access,
                emailService: authConfigResult!.emailService as import("../email").EmailService,
                emailConfig: safeAuthConfig.email,
                allowRegistration: safeAuthConfig.allowRegistration ?? false,
                disableSelfRegistration: safeAuthConfig.disableSelfRegistration ?? false,
                allowAnonymous: safeAuthConfig.allowAnonymous ?? false,
                allowUserLookup: safeAuthConfig.allowUserLookup ?? false,
                captcha: safeAuthConfig.captcha,
                defaultRole: safeAuthConfig.defaultRole,
                resolveDefaultRole: () => liveDefaultRole,
                oauthProviders,
                allowedRedirectUris: safeAuthConfig.allowedRedirectUris,
                // The internal per-boot fallback is included so the closure the
                // adapter's routes capture recognizes the singleton's own
                // control-plane requests even without a configured key.
                serviceKey: serviceKey || internalServiceKey,
                authHooks: safeAuthConfig.hooks,
                authTableHooks,
                enableMagicLink: safeAuthConfig.magicLink ?? false,
                enableEmailOtp: safeAuthConfig.emailOtp ?? false,
                deviceLogin,
                cookieAuth,
                requireEmailVerification: safeAuthConfig.requireEmailVerification ?? false,
                refreshTokenReuseIntervalSeconds: safeAuthConfig.refreshTokenReuseIntervalSeconds,
                refreshTokenReuse: safeAuthConfig.refreshTokenReuse,
                magicLinkCreatesUsers: safeAuthConfig.magicLinkCreatesUsers ?? false,
                // The platform's sign-in door, on whenever the platform set
                // its key (`auth/platform-signin-routes.ts`). A spent token is
                // remembered where this backend counts its rate limits —
                // across replicas when that store is shared.
                platformSignIn: platformTokens ? { tokens: platformTokens, usedTokens: rateLimitStore } : undefined
            });

            // A requirement nobody can meet is a backend nobody can sign in
            // to by password. Refused here, where it names the setting, rather
            // than discovered when the first registrant waits for a mail.
            if (safeAuthConfig.requireEmailVerification
                && !(authConfigResult!.emailService as import("../email").EmailService | undefined)?.isConfigured()) {
                throw new Error(
                    "auth.requireEmailVerification is on, but no email service is configured, so no address could ever be " +
                    "verified and nobody could sign in with a password. Configure auth.email (SMTP_* or the email settings), " +
                    "or turn requireEmailVerification off."
                );
            }

            if (safeAuthConfig.cookieAuth) {
                if (!isProduction && !process.env.CORS_ORIGINS && !process.env.FRONTEND_URL) {
                    logger.warn(
                        "[Auth] Cookie authentication (cookieAuth) is enabled, but no CORS restrictions are detected. " +
                        "Browser-based clients will require credentials: 'include' and the server MUST NOT use " +
                        "Access-Control-Allow-Origin: '*'. Ensure CORS_ORIGINS is set to your frontend URL."
                    );
                }
            }
        }

        if (authAdapter && authAdapter.createAuthRoutes && surfaces.auth) {
            const authRoutes = authAdapter.createAuthRoutes();
            if (authRoutes) adapterAuthRouter = adapterRouter(authRoutes, "Auth");
        }

        // Built whether or not the admin surface is served: on a role that
        // turns it off (a `worker`), the in-process client's `corabase.admin`
        // still reaches them — see `inProcessAdmin` below. Building a router
        // loads no user code and opens nothing.
        if (authAdapter && authAdapter.createAdminRoutes) {
            const adminRoutes = authAdapter.createAdminRoutes();
            if (adminRoutes) adapterAdminRouter = adapterRouter(adminRoutes, "Admin");
        }

        // ── The operator's own account, before anyone can race them to it ──
        //
        // A fresh deployment's user table is empty, and the registration policy
        // admits the first registration and makes it an admin — because
        // otherwise an empty database can never produce the authenticated
        // caller that `POST /admin/bootstrap` needs. That is fine on a laptop
        // and a race on anything with a hostname. Naming the first account in
        // the environment is what lets an artifact ship with self-registration
        // off and still be reachable by the person who deployed it.
        //
        // Which makes this the production half of one contract, and it only acts
        // there: `cora dev` reads the same `.env` the compose stack does, so
        // an unconditional seed spent the window before the developer had opened
        // the app, and the documented first sign-up produced a role-less
        // account. `seedInitialAdmin` announces the variables and declines while
        // the window is open.
        //
        // Awaited, so the account exists before the server accepts a request.
        // A write, so only a backend allowed to change the database makes it.
        // See ./auth/seed-admin.
        if (provision.database) {
            await seedInitialAdmin(authAdapter?.userManagement);
        } else if (process.env.CORABASE_ADMIN_EMAIL?.trim()) {
            logger.info(
                "CORABASE_ADMIN_EMAIL is set, but this backend changes nothing in its database, so no admin " +
                "account is seeded here. The provisioning run seeds it."
            );
        }
    }
    // Settled now — the app's own adapter, or the built-in one just made — so
    // a session is judged the same way at every door, `verifyCredential`
    // included.
    services.authAdapter = authAdapter;

    // ── MCP ──────────────────────────────────────────────────────────────
    //
    // `/mcp` lets an AI client — Claude, an IDE, an agent — read and write this
    // project **as the person who authorized it**, with every row filtered by
    // that person's own RLS policies. See `mcp/mcp-tools.ts`.
    //
    // Three preconditions, each of which declines rather than degrades:
    //
    //  1. `CORABASE_PUBLIC_URL` must be set. Every document this surface serves
    //     names absolute URLs, and the token audience is one of them. The
    //     alternative — deriving the origin from the `Host` header — makes the
    //     issuer identity a thing the caller supplies, and a resource server
    //     whose audience check reads its expected value out of the request is
    //     not performing an audience check. So: configured, or absent. The
    //     one exception is a server `cora dev` started, which names its own
    //     loopback address (`devLoopbackOrigin`), never the request's.
    //  2. The driver must support `withAuth()`. `scopeDataDriver` returns the
    //     driver UNSCOPED when it does not, which `/api/data` tolerates for a
    //     custom test driver and which is catastrophic here, where
    //     it would silently turn "acts as you" into "acts as the database
    //     owner". Refusing to mount is the only safe reading.
    //  3. The store must have somewhere to keep clients and codes.
    //
    // Nothing about this is on by default: `surfaces.mcp` is opt-in, because a
    // project that has not thought about agent access should not be answering
    // agents.
    //
    // Prepared here — the checks, and the tables — and mounted by `mount()`,
    // because its documents name the URLs of the auth and OAuth routes, and
    // only a mount knows where those are.
    let mcpReady: { store: OAuthStore; publicUrl: () => string; publicUrlAliases: string[]; configured: boolean } | undefined;
    if (surfaces.mcp) {
        const configuredPublicUrl = process.env.CORABASE_PUBLIC_URL;
        // The deployment's other public origins, answered as themselves (a
        // rename, a second domain): see mcp/public-origins.ts.
        const publicUrlAliases = parsePublicUrlAliases(process.env.CORABASE_PUBLIC_URL_ALIASES, (message) => logger.warn(`[mcp] ${message}`));
        // Under `cora dev`, with no URL configured, the server's own loopback
        // address: the one exception to precondition 1. The origin is not read
        // from the request (that is what the rule forbids); it is the address
        // this process bound, which `cora dev` started on localhost. Read per
        // request, because the port is only known once the server listens.
        const devOrigin = configuredPublicUrl ? undefined : devLoopbackOrigin();
        const publicUrl = configuredPublicUrl
            ? () => configuredPublicUrl
            : devOrigin ? () => devLoopbackOrigin() ?? devOrigin : undefined;
        const driver = defaultDriver;
        if (!publicUrl) {
            logger.warn("[mcp] Surface enabled but CORABASE_PUBLIC_URL is not set — not mounting. " +
                "Set it to this deployment's externally reachable origin, e.g. https://app.example.com");
        } else if (!jwt.isConfigured()) {
            logger.warn("[mcp] Surface enabled but no JWT secret is configured — not mounting.");
        } else if (!driver || !supportsRlsScoping(driver)) {
            logger.error("[mcp] Surface enabled but this data driver cannot scope by user — not mounting. " +
                "Every MCP call must run under the caller's own row-level security; a driver without " +
                "`withAuth()` would run them as the database owner instead.");
        } else {
            const store = createOAuthStore(driver, { provision: provision.database });
            if (!store) {
                logger.error("[mcp] Surface enabled but the driver cannot persist OAuth state — not mounting.");
            } else {
                // `ensureTables` verifies its own work and throws when the
                // tables are not there. Caught here rather than left to reach
                // the boot, because this is one opt-in surface: an operator who
                // switched on `mcp` should get a server that runs everything
                // else and one loud line explaining what did not mount, not a
                // process that refuses to start. A backend that provisions
                // nothing creates nothing here, and is told by the same check
                // whether the tables it needs are there.
                let ready = true;
                try {
                    await store.ensureTables();
                } catch (error) {
                    ready = false;
                    logger.error("[mcp] Could not prepare the OAuth tables — not mounting.", { error });
                }
                if (ready) mcpReady = { store, publicUrl, publicUrlAliases, configured: Boolean(configuredPublicUrl) };
            }
        }
    }

    /**
     * Mount `/mcp`, its two `.well-known` documents and the OAuth server that
     * issues its tokens. `/mcp` and the documents sit at the origin, outside
     * `basePath`; the OAuth routes sit under it, beside `/auth`.
     */
    const mountMcp = (app: Hono<HonoEnv>, basePath: string, announce: boolean): void => {
        if (!mcpReady) return;
        const { store, publicUrl, publicUrlAliases, configured } = mcpReady;
        const mcpPath = "/mcp";
        const oauthBasePath = `${basePath}/oauth`;
        // The repository the admin gate re-reads from, so a grant answers to
        // the same revocation, roles and account a session does — at consent,
        // every refresh, and every `/mcp` request.
        const identity = grantIdentityFromRepository(adminIdentityRepo);
        const preferenceSources = uiPreferenceSources;
        const mcpConfig = {
            // Tokens this backend's OAuth server minted, with its own key.
            jwt,
            identity,
            get publicUrl() { return publicUrl(); },
            publicUrlAliases,
            mcpPath,
            oauthBasePath,
            getDriver: () => defaultDriver,
            // What the tools describe and show, redacted per caller by the
            // serializer `GET /schema/tables` serves; the registry, so a
            // schema change after boot reaches the next call.
            getTables: () => tableRegistry.list(),
            // How the views and describe_table present the tables: the
            // workspace's UI preferences and the caller's own, read as
            // `/api/admin/ui-config` reads them. A key is not a person, and
            // has no preferences of its own.
            ...(preferenceSources && {
                getUiPreferences: async (caller: McpCaller) => composableLayers(
                    await readUiPreferenceLayers(preferenceSources, caller.credential ? undefined : caller.uid))
            }),
            // The write tools' door into the users table answers to the
            // adapter, as the REST routes and the socket do.
            getAuthAdapter: () => authAdapter,
            serverInfo: {
                name: "corabase",
                version: readRuntimeVersion([process.cwd()]) ?? "unknown"
            },
            // Mounted at the origin, outside `basePath`, so the server-wide
            // body limit and the data rate limiter do not reach it; it carries
            // both itself.
            maxBodySize: config.maxBodySize,
            rateLimit: rateLimitConfig,
            // A client configured with a header instead of an OAuth flow
            // presents a key; its `data:*` scopes decide which tools and
            // collections it reaches.
            resolveApiKey: apiKeyStore ? (token: string) => resolveApiKey(apiKeyStore, token, access) : undefined,
            // The views a client like Claude shows a tool's result in. Imported
            // on the first `/mcp` request that needs them — any client's first
            // `initialize` or `tools/list` — not at boot: the HTML is large, and
            // a backend no MCP client calls never loads it.
            apps: loadMcpApps,
            appCompiler: loadAppCompiler,
            // An app's own tools and scopes, when it brings them; the data
            // tools under `data:*` otherwise.
            tools: config.mcp?.tools,
            instructions: config.mcp?.instructions,
            vocabulary: config.mcp?.scopes,
            // The skills it serves, read from their folder on the first
            // request that needs them. The adapter is Node's filesystem, so
            // it is bound here, at boot, and not on the request path.
            skills: mcpSkillsFrom(config.mcp?.skills),
            // A confirmed call is spent once across every replica.
            confirmations: store
        };

        app.route("/", createMcpWellKnownRoutes(mcpConfig));
        // Through `group()`, like every other door into this backend's data:
        // its services on the request, and the request run in its scope, so a
        // hook a tool call reaches sees this backend as `corabase`. Mounted bare,
        // it saw the process default — another backend's database — or threw.
        // The `.well-known` documents above read nothing and stay bare: at
        // the origin, a group's `/*` middleware would wrap every path there is.
        app.route(mcpPath, group(createMcpRoutes(mcpConfig)));
        app.route(oauthBasePath, group(createOAuthRoutes({
            store,
            jwt,
            get publicUrl() { return publicUrl(); },
            publicUrlAliases,
            mcpPath,
            authBasePath: `${basePath}/auth`,
            // Open registration is what makes the Claude connector flow work at
            // all — there is nobody to hand a client ID to in advance. A
            // deployment that would rather pre-register can switch it off and
            // issue IDs itself — with any spelling of no; `!== "false"` left it
            // open on `=0`.
            allowDynamicRegistration: parseEnvBoolean(process.env.CORABASE_MCP_OPEN_REGISTRATION) !== false,
            identity,
            vocabulary: config.mcp?.scopes
        })));

        if (announce) {
            logger.info(configured
                ? `MCP endpoint mounted at ${publicUrl()}${mcpPath}${publicUrlAliases.length > 0 ? `, also answering as ${publicUrlAliases.join(", ")}` : ""} (OAuth at ${oauthBasePath})`
                // The port is not bound yet, so no URL to print: `cora dev`
                // prints it once the server is up, and `cora mcp connect`
                // reads it from the server.
                : `MCP endpoint mounted at ${mcpPath} on this dev server's own address (OAuth at ${oauthBasePath})`);
        }
    };

    /**
     * Mount the platform's MCP endpoint (`mcp/platform-mcp.ts`): the app's own
     * data tools, for platform tokens holding `data:*`. Only where the
     * platform configured platform tokens, and only on a driver that can run
     * each call under RLS — the same refusal as `/mcp`'s, for the same reason.
     */
    const mountPlatformMcp = (app: Hono<HonoEnv>, basePath: string, announce: boolean): void => {
        if (!platformTokens) return;
        const driver = defaultDriver;
        if (!driver || !supportsRlsScoping(driver)) {
            if (announce) logger.warn("[mcp] Platform tokens are on, but this data driver cannot scope by user — "
                + `not mounting ${basePath}${PLATFORM_MCP_PATH}.`);
            return;
        }
        const mcpPath = `${basePath}${PLATFORM_MCP_PATH}`;
        app.route(mcpPath, group(createPlatformMcpRoutes({
            platformTokens,
            // Names nothing a client reads: there is no OAuth here. The
            // deployment's own origin when it has one.
            publicUrl: process.env.CORABASE_PUBLIC_URL || "http://localhost",
            mcpPath,
            oauthBasePath: `${basePath}/oauth`,
            getDriver: () => defaultDriver,
            getTables: () => tableRegistry.list(),
            getAuthAdapter: () => authAdapter,
            // The storage tools read the sources the storage routes serve,
            // under the rule those routes apply. Unset without storage.
            getStorage: () => platformMcpStorage,
            serverInfo: {
                name: "corabase",
                version: readRuntimeVersion([process.cwd()]) ?? "unknown"
            },
            maxBodySize: config.maxBodySize,
            rateLimit: rateLimitConfig,
            // show_table is offered where its view is served; the
            // control plane serves the view itself and relays this result.
            apps: loadMcpApps,
            appCompiler: loadAppCompiler
        })));
        if (announce) logger.info(`Platform MCP endpoint mounted at ${mcpPath} (platform tokens only)`);
    };

    /**
     * EXPERIMENTAL. Mount the admin panel's MCP endpoint (`mcp/admin-apps-mcp.ts`):
     * the data tools and the saved-app tools for the person signed in, so the
     * admin panel opens a saved app as Claude does. Only on a driver that can
     * run each call under RLS, as `/mcp` and the platform's endpoint.
     */
    const mountAdminAppsMcp = (app: Hono<HonoEnv>, basePath: string, announce: boolean): void => {
        const driver = defaultDriver;
        if (!driver || !supportsRlsScoping(driver)) return;
        const mcpPath = `${basePath}${ADMIN_APPS_MCP_PATH}`;
        app.route(mcpPath, group(createAdminAppsMcpRoutes({
            // Names nothing a client reads: there is no OAuth here.
            publicUrl: process.env.CORABASE_PUBLIC_URL || "http://localhost",
            mcpPath,
            oauthBasePath: `${basePath}/oauth`,
            getDriver: () => defaultDriver,
            getTables: () => tableRegistry.list(),
            getAuthAdapter: () => authAdapter,
            serverInfo: {
                name: "corabase",
                version: readRuntimeVersion([process.cwd()]) ?? "unknown"
            },
            maxBodySize: config.maxBodySize,
            rateLimit: rateLimitConfig,
            apps: loadMcpApps,
            appCompiler: loadAppCompiler
        })));
        if (announce) logger.debug(`Admin apps MCP endpoint mounted at ${mcpPath}`);
    };

    // ─── Warnings that belong to a mount ──────────────────────────────────
    // What a route group owes the person who mounts it — "these routes are
    // mounted but disabled" — said when it is mounted (`mount()`, or the group
    // from `routes`), once, in the order the build found them. Never for the
    // in-process app `fetch` and the in-process client dispatch into: nothing
    // outside the process can reach it.
    const mountWarnings: Array<{ group: MountGroup; message: string; said: boolean }> = [];
    const warnOnMount = (group: MountGroup, message: string): void => {
        mountWarnings.push({ group, message, said: false });
    };
    const sayMountWarnings = (groups: ReadonlySet<MountGroup>): void => {
        for (const warning of mountWarnings) {
            if (warning.said || !groups.has(warning.group)) continue;
            warning.said = true;
            logger.warn(warning.message);
        }
    };

    // ─── Shared gate for admin-only surfaces ──────────────────────────────
    // Cron, backups, logs, and the schema editor previously gated on the
    // plain JWT-only `requireAuth`, which silently rejected both the service
    // key and admin API keys while other admin surfaces accepted them. One
    // gate, same acceptance everywhere: `rk_` admin keys (via pre-auth), the
    // service key, and admin JWTs.
    // Whether admin surfaces get a gate at all — global for this boot, so
    // computed once rather than per router.
    //
    // Deliberately NOT conditioned on `requireAuth`. That flag answers a
    // question about the *data plane* — "must a caller present a token to read
    // /api/data, or does RLS alone decide?" — and `false` is the answer this
    // very file recommends to anyone serving a public website from their own
    // backend (see the `publicSelect` notice below). Reusing it here meant
    // taking that advice silently unmounted the gate on the cron trigger, the
    // log reader and the backup routes: one flag deciding two unrelated things,
    // where the harmless-looking value of one is catastrophic for the other.
    // Whether anonymous callers may read your posts has no bearing on whether
    // they may run your cron jobs. If auth exists at all, admin surfaces use it.
    const adminSurfacesGated = !!authAdapter && (
        isAuthAdapter(config.auth!) || !!(config.auth as CorabaseAuthConfig).jwtSecret
    );
    /**
     * The admin gate itself: an `rk_` key, an `rpt_` platform token, the
     * service key, or a person's token — roles and revocation read from the
     * database, never off the token — and then the surface's scope. One scope
     * for a surface whose every route needs the same thing; a `read`/`write` pair for one whose
     * reads and writes split along the HTTP method. {@link applyAdminGate} puts
     * it on a router; a surface mounted on a single path (the contract, the
     * private docs) takes the same list.
     */
    type SurfaceScopes = AdminScope | { read: AdminScope; write: AdminScope };
    // Who is calling, asked of the auth adapter the data routes ask — one
    // resolution for every surface that reads the caller (the admin gate,
    // `/schema/tables`, the OpenAPI document), so a backend with its own
    // adapter is not answered by a check of the framework's JWT it never
    // configured. The built-in adapter makes the judgement the gate made
    // before: the service key, then the token, revocation and live roles.
    const callerResolution = authAdapter ? createAdapterCallerResolution(authAdapter) : undefined;
    /** `undefined` scopes: any signed-in caller, each route checking what it needs (UI preferences). */
    const adminGate = (scopes: SurfaceScopes | undefined): MiddlewareHandler<HonoEnv>[] => [
        // This backend's keys and roles judge the caller, wherever the gate is
        // mounted — the docs route sits outside every group.
        provideServices,
        ...(apiKeyPreAuth ? [apiKeyPreAuth] : []),
        platformTokenPreAuth,
        callerResolution?.require ?? createRequireAuth({ serviceKey: internalServiceKey, ...adminGateIdentity }),
        ...(scopes === undefined ? [] : [typeof scopes === "string" ? requireScope(scopes) : requireScopeByMethod(scopes)])
    ];
    const applyAdminGate = (router: Hono<HonoEnv>, surface: string, scopes: SurfaceScopes | undefined, mountedWith: MountGroup = "admin"): void => {
        if (!adminSurfacesGated) {
            // No adapter and no `jwtSecret`: there is no credential this server
            // could check a caller against, so it cannot tell an admin from the
            // internet. These surfaces used to mount anyway, open, with this
            // warning as their only defence — which is to say they served the
            // cron trigger and the log reader to anyone, and told nobody but
            // whoever was reading stdout at boot.
            //
            // They answer 501 instead, and stay mounted to say why: an
            // unexplained 404 on `/api/cron` reads as a broken path or a failed
            // deploy, and gets debugged as one.
            //
            // Said when the group is mounted, not here: a script that builds a
            // backend and never mounts it was told about eight routes it did
            // not mount.
            warnOnMount(
                mountedWith,
                `${surface} routes are mounted but DISABLED: no authentication is configured ` +
                "(no auth adapter and no auth.jwtSecret), so there is no way to tell an admin " +
                "from an anonymous caller. They answer 501 until auth is configured."
            );
            router.use("/*", async (c) => c.json({
                error: {
                    code: "ADMIN_SURFACE_UNAVAILABLE",
                    message: `${surface} is admin-only, and this server has no authentication ` +
                        "configured to identify an admin with. Set auth.jwtSecret (or pass an " +
                        "AuthAdapter) to enable it."
                }
            }, 501));
            return;
        }
        router.use("/*", ...adminGate(scopes));
    };

    /** Where a server with no editable source of its own can still edit collections. */
    const LIVE_SCHEMA_REPOSITORY_HINT = "To edit the schema from a deployment, name a repository to commit " +
        "them to: `liveSchema.repository`, or CORABASE_LIVE_SCHEMA_REPOSITORY for a built bundle.";

    // The schema editor rewrites backend/schema, so it needs a schemaDir to
    // write to and is off in baas mode (no files) and in production.
    const schemaEditorEnabled =
        config.schemaEditor ?? (!!config.schemaDir && !introspectCollections && process.env.NODE_ENV !== "production");

    /**
     * Why the editor is off, in the words the person staring at a greyed-out
     * "Add collection" button needs.
     *
     * The admin panel used to decide whether collections were editable from
     * its *own* build mode — `process.env.NODE_ENV` inside the browser bundle.
     * That is a different process from the one that decides whether the routes
     * exist, and the two disagree constantly: a dev frontend against a
     * deployed API, a `baas`-mode project, a project with no `schemaDir`,
     * a server without `ts-morph`. In every one of those the editor offered
     * itself and each save came back as a bare 404. So the server says whether
     * it can write, and says why not, and the client asks instead of guessing.
     */
    const schemaEditorUnavailable = (): { code: string, message: string } | undefined => {
        // A built bundle lands here: its runtime passes `schemaEditor: false`.
        // The second sentence is how its operator finds the opt-in.
        if (config.schemaEditor === false) return {
            code: "SCHEMA_EDITOR_DISABLED",
            message: "The schema editor is turned off for this server (`schemaEditor: false`). " +
                LIVE_SCHEMA_REPOSITORY_HINT
        };
        if (!config.schemaDir) return {
            code: "SCHEMA_EDITOR_NO_COLLECTIONS_DIR",
            message: "This server has no `schemaDir`, so the schema editor has no schema files to write to."
        };
        if (schemaEditorEnabled) return undefined;
        if (introspectCollections) return {
            code: "SCHEMA_EDITOR_BAAS_MODE",
            message: "Tables are introspected from the database on this server, so there are no " +
                "schema source files to edit. Change the schema with a migration instead."
        };
        if (process.env.NODE_ENV === "production") return {
            code: "SCHEMA_EDITOR_PRODUCTION",
            message: "The schema editor is off under NODE_ENV=production: it edits schema source " +
                "files, and a deployed server's files are rebuilt from your repository on every " +
                "deploy, so an edit here would be discarded. Edit the schema in development and deploy. " +
                LIVE_SCHEMA_REPOSITORY_HINT
        };
        return {
            code: "SCHEMA_EDITOR_DISABLED",
            message: "The schema editor is not enabled on this server."
        };
    };

    if (schemaEditorEnabled && !config.schemaDir) {
        logger.warn("schemaEditor is enabled but no schemaDir is set — the schema editor has nowhere to write. Skipping.");
    }

    let schemaEditorOff = schemaEditorUnavailable();
    let schemaEditorRoutes: Hono<HonoEnv> | undefined;

    // The one editor of `schemaDir` in this process, shared by the source-only
    // editor's routes and live schema editing (which previews every plan
    // through it, and writes through it where the source-only editor may).
    // Loaded once, on first use: it brings `ts-morph`, an optional peer
    // dependency, which a server that never edits its schema never loads.
    let tableSourceEditor: Promise<TableSourceEditor> | undefined;
    const loadTableSourceEditor = (dir: string): Promise<TableSourceEditor> =>
        tableSourceEditor ??= import("../api/schema-editor-routes").then(module => module.createTableSourceEditor(dir));
    const tsMorphMissing = (err: unknown): boolean =>
        typeof err === "object" && err !== null && "code" in err && err.code === "ERR_MODULE_NOT_FOUND";

    if (!schemaEditorOff && config.schemaDir) {
        // ts-morph is an optional peer dependency, so it can legitimately be
        // absent — run without the schema editor instead of failing startup.
        try {
            const editor = await loadTableSourceEditor(config.schemaDir);
            const editorModule = await import("../api/schema-editor-routes");
            schemaEditorRoutes = editorModule.createSchemaEditorRoutes(editor, { getAdmin: () => defaultDriver.admin });
        } catch (err) {
            if (tsMorphMissing(err)) {
                schemaEditorOff = {
                    code: "SCHEMA_EDITOR_MISSING_DEPENDENCY",
                    // The install as it works from the project root — a bare
                    // `pnpm add -D` there refuses with ERR_PNPM_ADDING_TO_ROOT —
                    // in the project's own package manager.
                    message: "The schema editor needs `ts-morph`, which is not installed on this server. " +
                        tsMorphInstallSentence()
                };
                // Not said here. A project with no admin panel — a headless one
                // with tables — never asks for the editor, and was told on
                // every boot. It is said once somebody does: see
                // `sayEditorNeedsTsMorph`.
                logger.debug(`Schema Editor disabled: ${schemaEditorOff.message}`);
            } else {
                throw err;
            }
        }
    }

    /**
     * Swap the tables this backend serves for the ones an apply left, set by
     * the data surface once it is built (below). See `serveTables`.
     */
    const editedTables: { serve?: (schema: EditedSchema) => Promise<SchemaEditServing> } = {};
    /** The tables whose hooks the deployment attached at runtime (`backend.setTableHooks`): a live apply leaves those. */
    const runtimeHookSlugs = new Set<string>();

    /**
     * The missing `ts-morph`, said the first time the editor is asked for —
     * the admin panel's collection editor asks both schema surfaces for their
     * status — rather than at boot. Once per backend.
     */
    let toldEditorNeedsTsMorph = false;
    const sayEditorNeedsTsMorph: MiddlewareHandler<HonoEnv> = async (_c, next) => {
        if (!toldEditorNeedsTsMorph && schemaEditorOff?.code === "SCHEMA_EDITOR_MISSING_DEPENDENCY") {
            toldEditorNeedsTsMorph = true;
            logger.warn(`Schema Editor disabled: ${schemaEditorOff.message}`);
        }
        await next();
    };

    // The two schema surfaces of the admin group: `/schema` (live editing)
    // and `/schema-editor` (source-only editing).
    let liveSchemaSurface: Hono<HonoEnv> | undefined;
    let schemaEditorSurface: Hono<HonoEnv> | undefined;

    if (surfaces.admin) {
        // Gate a *fresh* router, then mount the routes into it. Hono collects
        // matching handlers in registration order, so a `use("/*")` appended to
        // an already-populated router runs after the handler it was meant to
        // guard — which is to say never, because the handler has already
        // answered. Gating `createSchemaEditorRoutes()`'s return value did
        // exactly that, leaving `POST /api/schema-editor/collection/save`
        // reachable with no credentials at all: unauthenticated rewrites of the
        // project's collection source on any reachable dev server. Every other
        // admin surface here already builds the router, gates it, and *then*
        // routes into it; this one is now the same shape.
        const schemaEditorRouter = new Hono<HonoEnv>();

        applyAdminGate(schemaEditorRouter, "Schema editor", { read: "schema:read", write: "schema:write" });
        // Behind the gate, so a caller it refuses is not news.
        schemaEditorRouter.use("/*", sayEditorNeedsTsMorph);

        schemaEditorRouter.get("/status", (c) => c.json(
            schemaEditorOff
                ? { enabled: false, reason: schemaEditorOff.message, code: schemaEditorOff.code }
                : { enabled: true }
        ));

        if (schemaEditorRoutes) {
            schemaEditorRouter.route("/", schemaEditorRoutes);
        } else {
            // Mounted-but-refusing, like the other admin surfaces: an
            // unexplained 404 on a route the UI just called reads as a broken
            // deploy and gets debugged as one.
            schemaEditorRouter.all("/*", (c) => c.json({
                error: {
                    code: schemaEditorOff!.code,
                    message: schemaEditorOff!.message
                }
            }, 501));
        }

        // ── Live schema editing ───────────────────────────────────────────
        // Two write paths. Without a configured repository, writing goes
        // through the source-only editor above, so live editing is on exactly
        // where that editor is: a `schemaDir` on disk, `schemaEditor` not
        // false, and NODE_ENV other than production unless `schemaEditor:
        // true`.
        //
        // With `liveSchema.repository`, the write never touches this machine's
        // files: the schema files are fetched, rewritten in a scratch
        // directory and committed back. That path does not depend on the
        // source-only editor's gate — a built bundle boots with `schemaEditor:
        // false` under production, and the repository is how one opts in. It
        // needs only `ts-morph`, checked below so `/status` can name it.
        //
        // Mounted either way; the routes themselves decide what is possible, so
        // the reason a change is refused arrives as a message rather than as a
        // missing endpoint. Without a `schemaDir` the surface still
        // answers, because it lives under `/api/admin` and an unmounted path
        // there is caught by the admin gate in front of it — which would reply
        // 401 to an operator whose actual problem is an unconfigured
        // `schemaDir`. Being told the wrong thing is worse than a 404, and
        // both are worse than being told.
        // With a configured repository the schema files are fetched,
        // rewritten and committed back through the Git Data API instead of the
        // local working tree.
        const remoteRepo = config.liveSchema?.repository;
        const canEditSchema = Boolean(config.schemaDir) || Boolean(remoteRepo);

        // The remote write path's one dependency. Loaded at boot rather than on
        // the first apply, so a server without `ts-morph` says so on `/status`
        // instead of offering the control and failing when it is pressed.
        let remoteEditor: typeof import("../api/table-source-editor") | undefined;
        let remoteEditingOff: { code: string, message: string } | undefined;
        if (remoteRepo) {
            try {
                remoteEditor = await import("../api/table-source-editor");
            } catch (err) {
                if ((err as { code?: string })?.code !== "ERR_MODULE_NOT_FOUND") throw err;
                remoteEditingOff = {
                    code: "SCHEMA_EDITOR_MISSING_DEPENDENCY",
                    // Said at boot: a configured repository is somebody asking
                    // for live editing.
                    message: "Live schema editing rewrites backend/schema with `ts-morph`, which is " +
                        `not installed on this server. ${tsMorphInstallSentence()}`
                };
                logger.warn(`Live schema editing disabled: ${remoteEditingOff.message}`);
            }
            logger.info(`Live schema editing commits to ${remoteRepo.owner}/${remoteRepo.repo}` +
                ` (${remoteRepo.branch ?? "main"}, ${remoteRepo.schemaPath ?? DEFAULT_SCHEMA_PATH}).`);
        }

        if (!canEditSchema) {
            const unconfigured = new Hono<HonoEnv>();
            applyAdminGate(unconfigured, "Live schema editing", "schema:read");
            unconfigured.all("/*", (c) => c.json({
                error: {
                    code: "SCHEMA_EDITING_NO_COLLECTIONS_DIR",
                    message: "Live schema editing needs `schemaDir` — the directory holding " +
                        "this project's table definitions (backend/schema) — or `liveSchema.repository`, a " +
                        "repository to fetch them from. This server was started with neither, so " +
                        "there is nothing for it to edit."
                }
            }, 501));
            liveSchemaSurface = unconfigured;
        }

        if (canEditSchema) {
            const schemaDir = config.schemaDir;
            // Resolved once, at boot. A deployment either has a working tree or
            // it does not, and asking git on every request would spawn a
            // process for every plan the panel asks for.
            const repositoryRoot = schemaDir
                ? await findRepositoryRoot(schemaDir)
                : undefined;
            const liveSchemaRouter = new Hono<HonoEnv>();
            // `apply` additionally needs `schema:write` — checked on its route.
            applyAdminGate(liveSchemaRouter, "Live schema editing", "schema:read");
            liveSchemaRouter.use("/*", sayEditorNeedsTsMorph);

            // Correct for a project in a subdirectory: the generated-artifact
            // paths are relative to the *project*, and the repository resolves
            // them against its own root. Those coincide only in a scaffold.
            // A remote repository states its own layout, because nothing on
            // this machine can be walked up from to discover it.
            const commitPaths = remoteRepo
                ? commitPathsFor(
                    nodePath.join("/", remoteRepo.schemaPath ?? DEFAULT_SCHEMA_PATH),
                    "/"
                )
                : (schemaDir && repositoryRoot)
                    ? commitPathsFor(schemaDir, repositoryRoot)
                    : undefined;
            if (commitPaths) {
                logger.debug("Live schema editing commit paths relocated", { commitPaths });
            }

            /** The local edits previewed for an apply, for the write that follows them. */
            const localEdits = new WeakMap<PreviewedSource, { editor: TableSourceEditor; edit: TableSourceEdit }>();
            liveSchemaRouter.route("/", createLiveSchemaRoutes({
                commitPaths,
                // The reason source editing is off, when it is — carried across
                // rather than inferred.
                //
                // The two aliases of this status disagreed, and the admin calls
                // both on every page load: `/api/schema-editor/status` said
                // `SCHEMA_EDITOR_DISABLED` while `/api/admin/schema/status`
                // said `SCHEMA_EDITOR_MISSING_DEPENDENCY` and named `ts-morph`
                // — on a server where `ts-morph` resolves. `writeSource` is
                // only set when the editor routes were built, which is skipped
                // for *every* `schemaEditorOff` reason, so all of them were
                // reported as the missing dependency. One reason, the true one.
                //
                // With a repository the source-only editor's reasons do not
                // apply — that path never uses it — so only its own does.
                // Without either, a local `schemaDir` outside any git
                // repository is the reason `writeSource` is unset below.
                sourceEditingOff: remoteRepo
                    ? remoteEditingOff
                    : schemaEditorOff ?? (schemaDir && !repositoryRoot ? noRepositoryOff(schemaDir) : undefined),
                // A backend that provisions nothing does not change its schema
                // from the panel either: the change is committed as source and
                // reaches the database through whatever applies the rest.
                databaseChangesOff: provision.off
                    ? {
                        code: "SCHEMA_EDITING_PROVISIONING_OFF",
                        message: "This deployment changes nothing in its database (provisioning is off), so a " +
                            "change cannot be applied from here. Commit it as source only, and let the process " +
                            "that changes this database apply it."
                    }
                    : undefined,
                // Only answerable for a project on this machine. A deployment
                // committing to a remote repository is a built bundle, which is
                // provisioned by boot-ensure rather than by replaying
                // migrations, so the question does not arise there.
                usesVersionedMigrations: schemaDir
                    ? () => usesVersionedMigrations(schemaDir)
                    : undefined,
                // Off unless the project says otherwise. An automated schema
                // change is a legitimate thing to want and a poor default:
                // the credential that would make it is the one most likely to
                // be sitting in a CI environment variable.
                policy: {
                    allowMachineApply: config.liveSchema?.allowMachineApply
                        ?? parseEnvBoolean(process.env.CORABASE_LIVE_SCHEMA_ALLOW_MACHINE_APPLY) === true
                },
                getCompiledTables: () => servedCompiledTables,
                getAdmin: () => defaultDriver.admin,
                // The token on the request names the uid only; the commit is
                // authored by the account's name and address.
                resolveAuthorIdentity: (uid) => readAccountIdentity(authAdapter, uid),
                getRepository: (author) => {
                    // A configured repository wins: a deployment that names one
                    // means its source is *there*, even when a working tree
                    // happens to exist beside the running process.
                    if (remoteRepo) {
                        const repository = createGitHubRepository({
                            auth: remoteRepo.auth,
                            owner: remoteRepo.owner,
                            repo: remoteRepo.repo,
                            branch: remoteRepo.branch ?? "main",
                            author
                        });
                        return repository;
                    }
                    if (!repositoryRoot) return undefined;
                    return createLocalGitRepository({ root: repositoryRoot, author });
                },
                previewSource: remoteRepo ? (remoteEditor ? async (patches) => {
                    // No source on this machine: the schema directory is read
                    // from the repository into a scratch directory and the
                    // edit previewed there, the one way it is implemented.
                    // Bare imports of the schema's modules resolve from this
                    // runtime's own directory: the scratch copy has no
                    // node_modules above it.
                    const { TableSourceEditor } = remoteEditor!;
                    const { files, result } = await previewRemoteSchema({
                        repository: createGitHubRepository({
                            auth: remoteRepo.auth,
                            owner: remoteRepo.owner,
                            repo: remoteRepo.repo,
                            branch: remoteRepo.branch ?? "main"
                        }),
                        schemaPath: remoteRepo.schemaPath ?? DEFAULT_SCHEMA_PATH,
                        preview: async (dir) => {
                            const edit = await new TableSourceEditor(dir, { resolveBareFrom: process.cwd() }).preview(patches);
                            return { files: edit.files, result: edit.schema };
                        }
                    });
                    return { files, schema: result };
                } : undefined) : schemaDir ? async (patches) => {
                    // This machine's source, through the process's one editor,
                    // queued behind any edit already running in either router.
                    let editor: TableSourceEditor;
                    try {
                        editor = await loadTableSourceEditor(schemaDir);
                    } catch (err) {
                        if (!tsMorphMissing(err)) throw err;
                        throw new ApiError(501, "SCHEMA_EDITOR_MISSING_DEPENDENCY",
                            `Reading backend/schema needs \`ts-morph\`, which is not installed on this server. ${tsMorphInstallSentence()}`);
                    }
                    const edit = await editor.run(() => editor.preview(patches));
                    // Against the real path of the schema directory: the
                    // repository root git reports is one (`/private/var/…`
                    // where the configured path says `/var/…`).
                    const realSchemaDir = realpathSync(editor.schemaDir);
                    const previewed: PreviewedSource = {
                        files: edit.files.map(file => ({
                            path: nodePath.relative(
                                repositoryRoot ?? nodePath.dirname(realSchemaDir),
                                nodePath.join(realSchemaDir, nodePath.relative(editor.schemaDir, file.path))
                            ).split(nodePath.sep).join("/"),
                            contents: file.contents,
                            ...(file.deleted ? { deleted: true } : {})
                        })),
                        schema: edit.schema
                    };
                    localEdits.set(previewed, { editor, edit });
                    return previewed;
                } : undefined,
                // Absent, not throwing, when the source may not be written.
                //
                // A function that exists and throws made `/status` answer
                // `enabled: true` — it can only see whether the field is set —
                // and then `/apply` died with a 500 the moment somebody
                // confirmed. Leaving it undefined is the same fact stated where
                // both surfaces can read it: `/status` reports the reason, the
                // panel never offers the control, and a caller that asks anyway
                // gets a refusal that names it.
                writeSource: remoteRepo
                    ? (remoteEditor ? async (previewed) => {
                        // One undeployed change at a time. The commit's
                        // generated files are rendered from the tables this
                        // deployment serves, so a change committed and not yet
                        // running here — by this process, a replica, a process
                        // before a restart, or a developer — would be left out
                        // of them. Read from the repository on every apply
                        // rather than remembered, because memory is exactly
                        // what a restart or a second replica lacks.
                        const admin = defaultDriver.admin;
                        if (isSchemaEditingAdmin(admin)) {
                            const served = servedCompiledTables;
                            const generated = await admin.planSchemaChange(served, served, { paths: commitPaths });
                            await refuseWhenRepositoryIsAhead(createGitHubRepository({
                                auth: remoteRepo.auth,
                                owner: remoteRepo.owner,
                                repo: remoteRepo.repo,
                                branch: remoteRepo.branch ?? "main"
                            }), generated.files);
                        }
                        return previewed.files;
                    } : undefined)
                    : (schemaDir && repositoryRoot && !schemaEditorOff) ? async (previewed) => {
                        const local = localEdits.get(previewed);
                        if (!local) throw new Error("This edit was not previewed by this server.");
                        // Queued behind any other edit, and refused when a file
                        // changed on disk since the preview read it.
                        return local.editor.run(async () => {
                            local.editor.assertUnchanged(local.edit);
                            return previewed.files;
                        });
                    } : undefined,
                // The database has the change: serve it without a restart.
                onApplied: (schema) => editedTables.serve?.(schema),
                getTables: () => tableRegistry.list(),
                // A change to a table's `rls` is enforced in the same apply,
                // through the boot policy applier — or reported deferred
                // where this process may not write policies.
                applyPolicies: (() => {
                    const target = initializedTarget(provisionTarget);
                    const ensure = target.bootstrapper.ensureTablePolicies;
                    if (!ensure || !provision.tables || provisioningDisabled()) return undefined;
                    return (tables: readonly CompiledTable[]) => ensure.call(
                        target.bootstrapper, tables, target.driverResult, (message: string) => logger.debug(`policies: ${message}`));
                })()
            }));

            // Admin-only, so it lives under `/api/admin` — see
            // `docs/api-conventions.md`. It has never shipped anywhere else, so
            // there is no legacy path to keep alive.
            liveSchemaSurface = liveSchemaRouter;
            logger.debug("Live schema editing repository", {
                repository: repositoryRoot ?? "(none — refusals only)"
            });
        }

        // A sibling of `/admin/schema`, not a child of it. Nested, every
        // request here would first pass the live editor's `use("/*")` gate —
        // harmless while that gate calls `next()`, and a silent hijack the
        // moment it does not: with no auth configured it answers 501 itself,
        // and this surface's requests would come back describing the wrong
        // one. Siblings cannot shadow each other.
        //
        // `/api/schema-editor` is the shipped path and stays reachable, with a
        // `Deprecation` header, until a major — `mount()` serves the alias.
        schemaEditorSurface = schemaEditorRouter;
        if (!schemaEditorRoutes) {
            logger.debug("Schema Editor unavailable", { code: schemaEditorOff!.code });
        }
    }

    // ── UI preferences: how the panel presents each table ─────────────
    // Any signed-in caller reads them and writes their own; the workspace's
    // writes need `schema:write` (checked by the routes). Workspace
    // preferences go to frontend/src/cms/ui-config.json where this server may
    // write the project's source — the schema editor's gate — and to
    // `corabase.ui_preferences` everywhere else.
    let uiConfigSurface: Hono<HonoEnv> | undefined;
    // Where the layers are read from: the routes below and the MCP views read
    // them through `readUiPreferenceLayers`, one reading for both.
    let uiPreferenceSources: UiPreferenceSources | undefined;
    if (surfaces.admin) {
        let uiPreferencesStore = createUiPreferencesStore(defaultDriver, { provision: provision.database });
        if (uiPreferencesStore) {
            try {
                await uiPreferencesStore.ensureTables();
            } catch (error) {
                logger.warn("[ui-config] The UI preferences table is not available — preferences are kept in the browser.", { error });
                uiPreferencesStore = null;
            }
        }
        const projectRoot = config.schemaDir
            ? findProjectRoot(config.schemaDir) ?? nodePath.dirname(nodePath.dirname(nodePath.resolve(config.schemaDir)))
            : undefined;
        const workspaceFile = schemaEditorUnavailable() === undefined && projectRoot
            ? nodePath.join(projectRoot, UI_CONFIG_FILE)
            : undefined;
        const uiConfigRouter = new Hono<HonoEnv>();
        applyAdminGate(uiConfigRouter, "UI preferences", undefined);
        // Writes only for served tables (a user's: the tables they are
        // described), bodies capped, prototype keys refused — before the routes.
        uiConfigRouter.use("/:scope/:slug", uiConfigBounds({
            tables: () => tableRegistry.list(),
            persons: config.schemaTables?.persons ?? "granted"
        }));
        uiPreferenceSources = { store: uiPreferencesStore, workspaceFile, shippedFile: config.uiConfigFile };
        uiConfigRouter.route("/", createUiConfigRoutes(uiPreferenceSources));
        uiConfigSurface = uiConfigRouter;
    }

    // Filled in once the native data plane exists (below). The storage
    // authorize hook needs trusted reads to answer "who owns this object?", and
    // it cannot import the server itself — it is declared in the project's
    // config package, which depends on `@corabase/types` alone.
    const storageAuthorizeData: { current?: import("@corabase/types").StorageAuthorizeData } = {};
    /** What the platform MCP endpoint's storage tools read: set below when storage is on. */
    let platformMcpStorage: McpStorageAccess | undefined;

    // The storage group (the routes, or the stub that says storage is off),
    // and the admin group's storage maintenance surface.
    let storageSurface: Hono<HonoEnv>;
    let storageMaintenanceSurface: Hono<HonoEnv> | undefined;
    /** The orphan scan's background half, whenever storage is on: the job queue's `storage.orphans` handler. */
    let orphanScans: OrphanScanService | undefined;
    /** The `orphanSweep` cron jobs the declared buckets ask for, scheduled with the app's crons. */
    let storageSweepJobs: LoadedCronJob[] = [];
    /** Whether the storage group carries its own upload body limit, in place of the global one. */
    let storageCarriesUploadLimit = false;

    // Served whenever any source is live, not only a default one. Production
    // drops a `local` default and keeps the named buckets that are bound; the
    // routes serve those and answer a request that names no source with
    // STORAGE_NOT_CONFIGURED, where the stub below would refuse all of them.
    let storagePoliciesStore: StoragePoliciesStore | undefined;
    let storagePoliciesSurface: Hono<HonoEnv> | undefined;
    if (defaultSqlAdmin && baasCatalogReady) {
        const codeStorageFallback = resolveStorageAccessControl({
            storagePolicies: config.storagePolicies,
            storageAuthorize: config.storageAuthorize,
            storagePublicRead: config.storagePublicRead === true
        });
        const effectiveFallback = codeStorageFallback
            ?? (config.storageInsecureAllowAnyAuthenticated === true
                ? () => true
                : undefined);
        storagePoliciesStore = createStoragePoliciesStore(defaultSqlAdmin, {
            fallback: effectiveFallback
        });
        await storagePoliciesStore.reload();
        if (surfaces.admin) {
            const spRouter = new Hono<HonoEnv>();
            applyAdminGate(spRouter, "Storage policies", { read: "database:read", write: "database:write" });
            spRouter.route("/", createStoragePoliciesRoutes(storagePoliciesStore));
            storagePoliciesSurface = spRouter;
        }
    }

    if (storageRegistry || storageController) {
        // `POST /upload` gets its own body limit, the storage config's
        // maxFileSize (default 50MB), in place of the global API body limit.
        // "In place of" takes the exemption at the mount below. Without it,
        // both limits run and the smaller one always wins, so the global 10MB
        // refused every upload above it.
        //
        // With several sources it is the largest of their limits — the route
        // holds each source to its own — read from the controllers themselves.
        // It used to be read from a single-source config only, and the boot
        // path always passes a map, so every booted project got 50 MB whatever
        // its sources said.
        const sourceLimits = (storageRegistry
            ? storageRegistry.list().map(key => storageRegistry.get(key))
            : [storageController]
        ).flatMap(c => {
            const limit = c?.maxFileSize?.();
            return typeof limit === "number" ? [limit] : [];
        });
        const storageMaxSize = sourceLimits.length > 0
            ? Math.max(...sourceLimits)
            : (
                config.storage && typeof config.storage === "object" && "type" in config.storage
                    ? (config.storage as BackendStorageConfig).maxFileSize
                    : undefined
            ) ?? DEFAULT_MAX_FILE_SIZE;

        // Declarative policies in `corabase.storage_policies` (deny-by-default)
        // satisfy the production access-control guard even with zero custom code.
        const codeStorageAccessControl = resolveStorageAccessControl({
            storagePolicies: config.storagePolicies,
            storageAuthorize: config.storageAuthorize,
            storagePublicRead: config.storagePublicRead === true
        });
        // See `storeBackedStorageAuthorize`: deny-by-default once a policy
        // exists; before that, a development project with no storage rule
        // keeps its old allow-every-signed-in-caller (warned below). In
        // production the guard refuses to boot — except a database-first
        // backend, which boots deny-by-default so its policies can be written
        // from the Studio.
        const storePolicies = storagePoliciesStore;
        const storageAccessControl: StorageAuthorize | undefined = storePolicies
            ? storeBackedStorageAuthorize(storePolicies, {
                unconfiguredAllows: !isProduction
                    && !codeStorageAccessControl
                    && config.storageInsecureAllowAnyAuthenticated !== true
            })
            : codeStorageAccessControl;
        platformMcpStorage = {
            registry: storageRegistry ?? DefaultStorageRegistry.create(storageController ?? {}),
            authorize: storageAccessControl,
            authorizeData: () => storageAuthorizeData.current
        };

        assertStorageAccessControlConfigured(
            {
                hasAuthorize: !!config.storageAuthorize
                    || !!config.storagePolicies?.length
                    || Boolean(storePolicies?.hasEnabledPolicies())
                    // Only when the store is there to deny by default: an
                    // introspected backend whose catalog failed to provision
                    // has nothing standing between a caller and every object.
                    || (introspectCollections && storePolicies !== undefined),
                publicRead: config.storagePublicRead === true,
                allowAnyAuthenticated: config.storageInsecureAllowAnyAuthenticated === true
            },
            isProduction
        );

        // `cora storage orphans` and `cora storage move`: every object of a
        // source against every row, and copies between sources. Whole-store
        // operations past every storage policy, so admin-only: reading every
        // row is `database:read`, deleting or copying files `database:write`.
        //
        // The orphan scan runs in the background: built in every process that
        // has storage, admin surface or not, because a worker pod (no admin
        // surface) is what runs its `storage.orphans` jobs.
        const maintenanceSources = {
            registry: storageRegistry,
            controller: storageController,
            tables: () => tableRegistry.tables(),
            // Unscoped, and read through `scanStoredRows` — past policies
            // and read hooks alike: a row a policy or a `beforeQuery` hides
            // from the admin still names its files.
            driverFor: unscopedDriverServing,
            globalHooks: () => config.hooks,
            // A revert restores what an entry holds: its files are in use.
            history: historyConfigResult?.historyService,
            // Read per scan: the queue is built further down. Without one, a
            // scan runs in the process that was asked.
            jobs: () => jobQueue
        };
        orphanScans = createOrphanScanService(maintenanceSources);
        // `bucket(…, { orphanSweep })`: the same scan, on a schedule, as cron
        // jobs — so one instance runs each slot and the run history says what
        // it deleted. Registered with the app's crons below.
        const sweeps = orphanSweepJobs(declaredStorageSources, maintenanceSources);
        for (const problem of sweeps.problems) logger.warn(`[storage] ${problem}`);
        storageSweepJobs = sweeps.jobs;
        if (surfaces.admin) {
            const maintenanceRouter = new Hono<HonoEnv>();
            applyAdminGate(maintenanceRouter, "Storage maintenance", { read: "database:read", write: "database:write" });
            maintenanceRouter.route("/", createStorageMaintenanceRoutes({ ...maintenanceSources, orphanScans }));
            storageMaintenanceSurface = maintenanceRouter;
        }

        const storageRoutes = createStorageRoutes({
            controller: storageController,
            registry: storageRegistry,
            sources: declaredStorageSources.length > 0 ? declaredStorageSources : undefined,
            requireAuth: resolveRequireAuth(config.auth),
            publicRead: config.storagePublicRead === true,
            authAdapter,
            authorize: storageAccessControl,
            // Resolved lazily: the admin data plane is built further down, well
            // after these routes are mounted, but always before a request runs.
            authorizeData: () => storageAuthorizeData.current,
            renditionCache: config.storageRenditionCache,
            downloadTokenTtlSeconds: config.storageDownloadTokenTtl,
            triggers: config.storageTriggers,
            // The same number the upload route's body limit is derived from.
            // The resumable route only has the global limit in front of it,
            // and that caps each chunk, not the file: a chunked upload is many
            // small bodies. So it has to be told the file limit.
            maxFileSize: storageMaxSize,
            // Per-column `maxBytes` / `accept`, resolved from the table
            // descriptors rather than from the request: the limits have to be
            // the server's, or a caller could send their own alongside the file.
            // Read lazily so a table registered after this point (the
            // introspected ones, a live schema edit) is still covered.
            uploadConstraints: (slug, column) =>
                createUploadConstraintResolver(tableRegistry.list())(slug, column),
            // And the same limits by where the file lands: every upload into a
            // column's storage `path` meets them, whether or not it names the
            // column. Compiled once per registry revision.
            uploadPathConstraints: (storageId, key) =>
                createUploadPathResolver(tableRegistry.list())(storageId, key)
        });

        // Wrapper router: middleware must be registered BEFORE the routes it
        // guards — Hono composes handlers in registration order, so a `use()`
        // issued after `createStorageRoutes()` has registered its handlers
        // sits deeper than them and never runs. The previous
        // `storageRoutes.use("/upload", bodyLimit)` was exactly that: dead
        // code, leaving uploads without any size cap.
        const storageRouter = new Hono<HonoEnv>();

        // API keys on storage: authenticate `rk_` tokens here; the storage
        // scope for each operation is checked where the route has resolved the
        // source it addresses (`checkAuthorized`), and the resumable-upload
        // steps that follow a create need `storage:write`.
        if (apiKeyPreAuth) {
            storageRouter.use("/*", apiKeyPreAuth);
        }
        storageRouter.use("/*", createTusScopeGuard());

        // Storage shares the data/functions limiter and its store, so a caller
        // has one budget across the product rather than one per router.
        //
        // This surface was the one left without any limiter, and it is the one
        // where a single request buys a metered third-party operation: PutObject,
        // GetObject and its egress, ListObjectsV2. With `storagePublicRead: true`
        // — a documented, ordinary setting — `readAuthMiddleware` resolves to a
        // no-op and `GET /file/*` is anonymous, so one machine looping over a
        // large public object was unbounded egress billed a month later.
        //
        // Registered after the API-key guard so a key's identity is already on
        // the context and the limiter buckets by caller rather than by IP, and
        // before `route("/")` for the ordering reason the comment above records.
        if (rateLimitConfig) {
            // A batched `POST /metadata` of N keys counts as ⌈N/10⌉ requests.
            storageRouter.use("/*", createDataRateLimiter(rateLimitConfig, { cost: storageRateLimitCost }));
        }

        // The upload endpoint's own body limit. The same path is exempted from
        // the global limit where `mount()` mounts the router.
        storageRouter.use(STORAGE_UPLOAD_PATH, bodyLimit({
            maxSize: storageMaxSize,
            onError: (c) => errorHandler(
                new ApiError(
                    413,
                    "PAYLOAD_TOO_LARGE",
                    `File too large. Maximum upload size is ${formatByteSize(storageMaxSize)}.`
                ),
                c
            ) as Response
        }));

        storageRouter.route("/", storageRoutes);
        // Only the HTTP surface is optional. The controller, the registry and
        // the access-control boot guard above are not: a process that serves no
        // storage routes still hands `corabase.storage` to every function it runs.
        storageSurface = storageRouter;
        storageCarriesUploadLimit = true;
    } else {
        // No storage backend: say so, instead of 404ing as if the route were a
        // typo. A bare 404 reads as "wrong URL" and sends people debugging
        // their client; this names the actual state of the deployment.
        //
        // 501, not 503: this is permanent until someone configures a bucket,
        // and the client's offline queue retries 503 forever (see
        // RETRYABLE_STATUSES in @corabase/client), which would silently pile
        // up uploads that can never land.
        const storageStub = new Hono<HonoEnv>();
        // Listing the sources is a question, not a use of storage: the answer is
        // "none", and it is a 200, so a client that asks on every page load
        // does not put an ERROR in the logs each time.
        storageStub.get("/sources", (c) => c.json({ data: [], configured: false }));
        storageStub.all("/*", (c) => c.json({
            error: {
                message: "File storage is not configured on this deployment, so uploads and " +
                    "downloads are disabled. Configure a storage backend (STORAGE_TYPE=s3 or " +
                    "STORAGE_TYPE=gcs plus its bucket and credentials) and redeploy.",
                code: "STORAGE_NOT_CONFIGURED"
            }
        }, 501));
        storageSurface = storageStub;
    }

    // Only the server-mediated tables get a backend surface. A table on a
    // direct/custom transport is client-only — the backend must not expose a
    // (mis-engined) endpoint for it, nor *document* one: the routes were
    // filtered and the OpenAPI document was not, so the one table the backend
    // deliberately refuses to serve was the one it advertised hardest.
    const servedOverServer = (tables: readonly TableDescriptor[]): string[] => tables
        .filter(table => resolveDataSource({ dataSource: table.database }, dataSourceRegistry).transport === "server")
        .map(table => table.slug);
    /** The slugs of the tables the REST routes serve; replaced by a live schema apply. */
    const serverSlugs = servedOverServer(tableRegistry.list());

    // The data group: the REST routes, or the stub that says there are none.
    //
    // The stub is for no collections and no tables to derive them from — the
    // state a fresh `--headless` project starts in, since it declares nothing
    // and the database is empty — or tables the driver would not serve,
    // because row-level security is off on every one; then the answer names
    // them. Without it the data surface is simply absent, so Hono's default
    // answers: a bare `404 Not Found` in `text/plain`, which reads as a typo in
    // the URL when the truth is that the server is working and there is
    // nothing to serve yet. 404, not 501: the collection genuinely does not
    // exist, and this resolves by creating a table rather than by configuring
    // the deployment.
    const buildEmptyDataStub = (): Hono<HonoEnv> => {
        const emptyDataStub = new Hono<HonoEnv>();
        const emptyDataAnswer = {
            error: {
                message: `This project serves no tables yet. ${noCollectionsCause(unprotectedTables)}`,
                code: "NO_TABLES",
                ...(unprotectedTables.length > 0 && {
                    details: { unprotectedTables: unprotectedTables.map(({ schema, table }) => `${schema}.${table}`) }
                })
            }
        };
        emptyDataStub.all("/*", (c) => c.json(emptyDataAnswer, 404));
        return emptyDataStub;
    };

    const buildActiveDataRouter = (): Hono<HonoEnv> => {
        const dataRouter = new Hono<HonoEnv>();
        dataRouter.onError(errorHandler);
        // First, so everything after it knows where the group is mounted.
        dataRouter.use("/*", recordMountPath());

        // A table the driver skipped for having RLS off is not served, and
        // says so — with the fix — instead of falling through to the generic
        // answers. Ahead of the auth gate, as the empty data API's answer is:
        // the boot log already names these tables. A served table of the same
        // name wins.
        dataRouter.use("/:table/*", async (c, next) => {
            const segment = c.req.param("table");
            if (unprotectedTables.length === 0 || tableRegistry.named(segment)) return next();
            const answer = unprotectedTableAnswer(segment, unprotectedTables);
            return answer ? c.json({ error: answer }, 404) : next();
        });

        // Read `x-corabase-schema` (or `x-rebase-schema`), which a generated SDK has been sending for a
        // while and nothing has ever read. It refuses nothing — see
        // `createSchemaDriftDetector` — it only lets the error handler say
        // "this client was generated against an older schema" on a 400 or 404
        // that was going to be returned regardless. Registered before
        // `route("/")`, because a `use()` added after the routes never runs.
        //
        // `config.schemaVersion` is what the bundle recorded at build time and
        // is what `/api/meta/contract` serves; a source boot has none, so the
        // stamp is computed from the compiled table descriptors — the same
        // input and the same function the contract route uses, so the two
        // cannot answer differently.
        dataRouter.use("/*", createSchemaDriftDetector(() =>
            config.schemaVersion ?? computeSchemaVersion(tableRegistry.list())));

        // Secure by default: require auth when auth is configured.
        // Developers who intentionally want public data access (relying
        // entirely on Postgres RLS) must explicitly set `auth.requireAuth: false`.
        const dataRequireAuth = resolveRequireAuth(config.auth);

        // Per-request routing: the delegate of the database the request's
        // table is stored in (`database("analytics")` beside the default),
        // which the auth middleware then scopes under RLS into the request
        // context. A table on the default database gets the default driver,
        // as it always did; one whose database has no driver here is answered
        // 503 NOT_CONFIGURED instead of being served by the default
        // driver. Resolved on a single-database backend too, which is where a
        // table naming an undeclared database is likeliest.
        const resolveDriver = createRequestDriverResolver({
            registry: driverRegistry,
            defaultDriver,
            keyForCollectionPath
        });

        // Use adapter middleware when an AuthAdapter is available,
        // falling back to the built-in JWT middleware otherwise.
        if (authAdapter) {
            dataRouter.use("/*", createAdapterAuthMiddleware({
                adapter: authAdapter,
                driver: defaultDriver,
                resolveDriver,
                requireAuth: dataRequireAuth,
                apiKeyStore
            }));
        } else {
            dataRouter.use("/*", createAuthMiddleware({
                driver: defaultDriver,
                resolveDriver,
                requireAuth: dataRequireAuth,
                serviceKey: internalServiceKey,
                apiKeyStore
            }));
        }

        // Rate limiting, per caller: API key, else signed-in user, else IP.
        // Not gated on `apiKeyStore` any more — that made the limiter's
        // presence depend on a feature it does not need, so a deployment
        // without API keys had no limit at all on its data API.
        if (rateLimitConfig) {
            dataRouter.use("/*", createDataRateLimiter(rateLimitConfig));
        }

        // Mount history routes BEFORE the REST API subcollection catch-all so
        // that /:slug/:id/history is matched by the dedicated handler first.
        if (historyConfigResult && historyConfigResult.historyService) {
            const historyRoutes = createHistoryRoutes({
                historyService: historyConfigResult.historyService,
                tables: () => ({ descriptors: tableRegistry.list() }),
                driver: defaultDriver
            });
            dataRouter.route("/", historyRoutes);
        }

        const restGenerator = new RestApiGenerator(
            { descriptors: tableRegistry.list(), served: serverSlugs },
            defaultDriver,
            authAdapter,
            undefined,
            undefined,
            { provision: provision.database }
        );
        dataRouter.route("/", restGenerator.generateRoutes());
        return dataRouter;
    };

    // Said once, at boot, however many times the routes are rebuilt.
    if (tableRegistry.list().length > 0) {
        const dataRequireAuth = resolveRequireAuth(config.auth);
        if (!dataRequireAuth) {
            logger.warn(
                "Data routes running WITHOUT authentication enforcement. " +
                "Access control is fully delegated to Postgres RLS policies. " +
                "If no RLS policies exist, data is publicly accessible. " +
                "Set auth.requireAuth to true (or remove it) to require authentication."
            );
        } else {
            // The other half of the same decision, and the one nobody sees.
            //
            // `{ operation: "select", access: "public" }` means "no row filter",
            // not "no login" — the API gate still answers 401 to a caller with no
            // token, whatever RLS would have allowed. Read on its own, a 401 from
            // a collection the author called public looks like broken RLS or a
            // missing table, and gets debugged as one (it has been). Say it once
            // at boot, where the operator is already reading, naming the switch.
            const publicSelect = declaredTables.descriptors
                .filter(table => tableEffectiveRules(policyTableFromDescriptor(table)).some(rule =>
                    "access" in rule && rule.access === "public" &&
                    (rule.operation === "select" || rule.operation === "all" ||
                        (Array.isArray(rule.operations) && rule.operations.includes("select")))
                ))
                .map(c => c.slug);

            if (publicSelect.length > 0) {
                // One line, not the paragraph this used to be: the sentence
                // carries the fact (public rows still need a token) and the
                // switch (AUTH_REQUIRE); the reasoning lives in the docs, at
                // the link. The full text stays reachable at `debug`.
                logger.info(
                    `${publicSelect.length} table(s) grant unfiltered reads (${publicSelect.join(", ")}) — ` +
                    "reads still require a token. Set AUTH_REQUIRE=false to let RLS alone decide: " +
                    "https://corabase.dev/docs/collections/security-rules"
                );
                logger.debug(
                    "`access: \"public\"` widens which ROWS a caller sees, not who may call, so an " +
                    "unauthenticated read of a public table answers 401 rather than returning rows. " +
                    "Setting AUTH_REQUIRE=false (or `auth.requireAuth: false`) removes the API-level gate " +
                    "and delegates the decision entirely to the Postgres RLS policies — the usual choice " +
                    "for a public website reading its own backend."
                );
            }
        }
    }

    // Always mount via `replaceableRoutes()` so a zero-code BaaS server that
    // starts with 0 tables transitions seamlessly to full REST routes the
    // moment tables are created via SQL or `/api/admin/db/tables` — with no restart.
    // `recordMountPath()` runs first on `dataSurface` so `restRoutes.middleware`
    // knows where the group is mounted when routes are swapped at runtime.
    const restRoutes: ReplaceableRoutes = replaceableRoutes();
    const dataSurface = new Hono<HonoEnv>();
    dataSurface.onError(errorHandler);
    dataSurface.use("/*", recordMountPath());
    dataSurface.use("/*", restRoutes.middleware);
    dataSurface.route("/", tableRegistry.list().length > 0 ? buildActiveDataRouter() : buildEmptyDataStub());

    // The declared SQL functions, `POST /rpc/<name>`: with the data surface,
    // whose driver they run on. Given as values, they win over what the
    // `schemaDir` index exports, as `tables` does. Mounted with none declared
    // too, so a call to an undeclared name answers `RPC_NOT_FOUND`, saying how
    // to declare one.
    const declaredRpc = config.rpc ?? declaredTables.rpc ?? [];
    let rpcSurface: Hono<HonoEnv> | undefined;
    if (surfaces.data) {
        const { createRpcRouter } = await import("../rpc/rpc-routes");
        // `requireAuth: false`: an anonymous caller reaches the router as the
        // anonymous identity, and each RPC's `access` decides who may call it.
        const rpcAuth = authAdapter
            ? createAdapterAuthMiddleware({ adapter: authAdapter, driver: defaultDriver, requireAuth: false, apiKeyStore })
            : createAuthMiddleware({ driver: defaultDriver, requireAuth: false, serviceKey: internalServiceKey, apiKeyStore });
        rpcSurface = createRpcRouter({
            rpc: declaredRpc,
            auth: rpcAuth,
            // The caller's one budget, shared with the data API. Each `public`
            // RPC also has its own limit, inside the router.
            ...(rateLimitConfig ? { rateLimiter: createDataRateLimiter(rateLimitConfig) } : {})
        });
        if (declaredRpc.length > 0) {
            logger.info("Serving declared RPCs", { count: declaredRpc.length, names: declaredRpc.map(def => def.name) });
        }
    }

    /**
     * Serve the tables a live schema apply left, without a restart.
     *
     * The data drivers first: each reads the edited tables back from its own
     * database (`refreshTables`) and swaps them in at once, so the routes
     * built below never reach a driver that does not know their table. Then
     * the same population boot does, from the same compile: the descriptors
     * into the table registry (a new revision, which invalidates what
     * `GET /api/schema/tables` and the contract cache) and the lists the
     * routes read — then the REST routes regenerated over them.
     *
     * Hooks: the compiled ones, edited in source, run from now on — in the
     * table model (storage's read-hook check, the masking refusals) and in
     * every driver, which runs them natively. A table whose hooks the
     * deployment attached at runtime (`backend.setTableHooks`) keeps those:
     * they are put on its compiled table before any registry sees it.
     *
     * Resolves to whether every driver serves the change now; a driver that
     * cannot refresh, or whose refresh failed, keeps the tables it opened with
     * until a restart, and the outcome says so.
     */
    editedTables.serve = async (schema: EditedSchema): Promise<SchemaEditServing> => {
        warnOnImplicitAuthSecrets(schema.tables);
        const attached = new Map([...runtimeHookSlugs].map(slug => [slug, tableRegistry.table(slug)?.hooks ?? {}]));
        const tables = schema.tables.map(table => {
            const hooks = attached.get(table.descriptor.slug);
            return hooks ? { ...table, hooks } : table;
        });
        // As boot serves them: with built-in auth's tables (users while the
        // edited schema declares no auth table). `servedCompiledTables` below
        // stays the declarations alone — what the next edit plans against.
        const served = withBuiltInTables({ tables, descriptors: schema.descriptors }, builtInTables, message => logger.warn(message));

        const stale: string[] = [];
        for (const [bootstrapper, driverResult] of driverResults) {
            const source = bootstrapper.id || DEFAULT_DRIVER_ID;
            if (!driverResult.refreshTables) {
                if (storedTablesChanged(servedCompiledTables, tables, source)) {
                    stale.push(`The "${source}" driver cannot refresh its tables while running.`);
                }
                continue;
            }
            try {
                const outcome = await driverResult.refreshTables(served.tables);
                if (outcome.status === "restart") stale.push(outcome.reason);
            } catch (err) {
                const error = err instanceof Error ? err.message : String(err);
                logger.error(`[schema-edit] The "${source}" driver could not read back the edited tables; it serves the previous ones until a restart.`, { error });
                stale.push(`The "${source}" driver could not read back the edited tables (${error}).`);
            }
        }

        tableRegistry.replaceAll(served.tables);
        // The drivers that refreshed hold these hooks already; one that could
        // not still runs the edited hooks of the tables it serves.
        for (const registry of hookTargets()) {
            for (const table of served.tables) registry.setTableHooks(table.descriptor.slug, table.hooks ?? {});
        }
        servedPolicyTables = served.descriptors;
        servedCompiledTables = schema.tables;
        serverSlugs.splice(0, serverSlugs.length, ...servedOverServer(tableRegistry.list()));
        restRoutes.replace(tableRegistry.list().length > 0 ? buildActiveDataRouter() : buildEmptyDataStub());
        logger.info("Serving the tables the schema edit left", {
            tables: schema.descriptors.length,
            revision: tableRegistry.revision,
            ...(stale.length > 0 ? { staleUntilRestart: stale } : {})
        });
        if (stale.length === 0) return { status: "now" };
        return {
            status: "after-restart",
            message: `Saved and applied; the data API serves it after the server restarts. ${stale.join(" ")}`
        };
    };

    let webhooksStore: WebhooksStore | undefined;
    let rolesStore: RolesStore | undefined;
    let cronJobsStore: CronJobsStore | undefined;
    let dbAdminSurface: Hono<HonoEnv> | undefined;
    let schemaReloadSurface: Hono<HonoEnv> | undefined;
    let webhooksSurface: Hono<HonoEnv> | undefined;
    let rolesSurface: Hono<HonoEnv> | undefined;

    /**
     * Re-introspect PostgreSQL (in zero-code / BaaS mode) or refresh declared
     * tables, reload zero-code catalog stores (storage policies, webhooks,
     * scheduled jobs), and atomically swap REST, OpenAPI, Realtime, MCP, and
     * `GET /api/schema/tables` in place — zero restarts required.
     */
    const reloadCatalogStores = async (): Promise<void> => {
        if (storagePoliciesStore) await storagePoliciesStore.reload();
        if (webhooksStore) await webhooksStore.reload();
        if (rolesStore) await syncRolesIntoAccessModel();
        if (cronJobsStore && cronScheduler) await cronJobsStore.syncToScheduler(cronScheduler);
    };

    const reloadSchema = async (): Promise<{
        tables: number;
        revision: number;
        unprotectedTables: { schema: string; table: string }[];
    }> => {
        if (introspectCollections) {
            const nextCompiled: CompiledTable[] = [];
            const nextDescriptors: TableDescriptor[] = [];
            const nextUnprotected: { schema: string; table: string }[] = [];

            for (const [bootstrapper, driverResult] of driverResults) {
                if (!driverResult.reintrospectTables) continue;
                try {
                    const outcome = await driverResult.reintrospectTables();
                    if (outcome.status === "served") {
                        nextCompiled.push(...outcome.tables);
                        nextDescriptors.push(...outcome.descriptors);
                        nextUnprotected.push(...outcome.unprotectedTables);
                    }
                } catch (err) {
                    const source = bootstrapper.id || DEFAULT_DRIVER_ID;
                    logger.error(`[baas] Live schema reload failed on "${source}"`, {
                        error: err instanceof Error ? err.message : String(err)
                    });
                    throw err;
                }
            }

            tableRegistry.replaceAll(nextCompiled);
            servedPolicyTables = nextDescriptors;
            servedCompiledTables = nextCompiled;
            unprotectedTables.splice(0, unprotectedTables.length, ...nextUnprotected);
            serverSlugs.splice(0, serverSlugs.length, ...servedOverServer(tableRegistry.list()));
            restRoutes.replace(tableRegistry.list().length > 0 ? buildActiveDataRouter() : buildEmptyDataStub());
        } else {
            for (const [, driverResult] of driverResults) {
                if (driverResult.refreshTables) {
                    await driverResult.refreshTables(servedCompiledTables);
                }
            }
            restRoutes.replace(tableRegistry.list().length > 0 ? buildActiveDataRouter() : buildEmptyDataStub());
        }

        await reloadCatalogStores();

        return {
            tables: tableRegistry.list().length,
            revision: tableRegistry.revision,
            unprotectedTables: [...unprotectedTables]
        };
    };

    /**
     * The access model: the roles declared in code, and the roles made at
     * runtime in `corabase.roles` beside them. A declaration wins over a row of
     * the same name — what a declared role grants is what the code says. A
     * row's scope that no role may list (a data-plane scope, one that does
     * not exist) grants nothing, and is said once.
     */
    const reportedRoleScopes = new Set<string>();
    const syncRolesIntoAccessModel = async (): Promise<void> => {
        if (!rolesStore) return;
        const stored = await rolesStore.list();
        const nextRoles: Record<string, import("@corabase/types").RoleDefinition> = { ...accessModel.roles };
        let dbDefaultRole: string | undefined;
        for (const role of stored) {
            if (role.name === ADMIN_ROLE || Object.prototype.hasOwnProperty.call(accessModel.roles, role.name)) continue;
            const invalid = new Set([
                ...role.scopes.filter(scope => isDataPlaneScope(parseScope(scope)?.scope ?? "")),
                ...validateScopes(role.scopes, accessModel).map(problem => problem.scope)
            ]);
            const scopes = role.scopes.filter(scope => !invalid.has(scope));
            const reportKey = `${role.name}:${[...invalid].sort().join(",")}`;
            if (invalid.size > 0 && !reportedRoleScopes.has(reportKey)) {
                reportedRoleScopes.add(reportKey);
                logger.warn(
                    `[Auth] Role "${role.name}" in corabase.roles lists ${[...invalid].join(", ")}, which no role may grant ` +
                    "(a data-plane scope, or one nothing declares). It grants the rest."
                );
            }
            nextRoles[role.name] = {
                name: role.name,
                ...(role.description ? { description: role.description } : {}),
                scopes
            };
            if (role.isDefault && !dbDefaultRole) {
                dbDefaultRole = role.name;
            }
        }
        const nextScopes = accessModel.scopes;
        liveAccessModel = { roles: nextRoles, scopes: nextScopes };
        liveDefaultRole = dbDefaultRole;
    };

    /** The signup role the auth config names, which wins over a database default. */
    const codeDefaultRole = typeof config.auth === "object" && config.auth !== null && "defaultRole" in config.auth
        ? config.auth.defaultRole
        : undefined;

    // The roles made at runtime are built-in auth's. A backend whose `auth`
    // is an `AuthAdapter` owns its roles, and may serve `/admin/roles` itself:
    // the overlay's routes, mounted ahead of the adapter's, answered in its place.
    const builtInAuth = config.auth !== undefined && !isAuthAdapter(config.auth);
    if (defaultSqlAdmin && baasCatalogReady && builtInAuth) {
        rolesStore = createRolesStore(defaultSqlAdmin);
        await syncRolesIntoAccessModel();
    }

    if (surfaces.admin) {
        const reloadRouter = new Hono<HonoEnv>();
        applyAdminGate(reloadRouter, "Schema reload", { read: "schema:read", write: "schema:write" });
        reloadRouter.post("/", async (c) => {
            const result = await reloadSchema();
            return c.json({ status: "reloaded", ...result });
        });
        schemaReloadSurface = reloadRouter;

        if (defaultSqlAdmin && baasCatalogReady) {
            const dbRouter = new Hono<HonoEnv>();
            applyAdminGate(dbRouter, "Database DDL admin", { read: "database:read", write: "database:write" });
            dbRouter.route("/", createDbAdminRoutes({
                admin: defaultSqlAdmin,
                getServedTables: () => tableRegistry.list(),
                reloadSchema
            }));
            // The Database view's health, advice and catalog, under the same
            // gate, for the default database and every declared SQL one
            // (`database("analytics")`), keyed as `corabase.sql({ database })` keys them.
            const dbSqlSources = (): DbSqlSource[] => bootstrappers.flatMap(bootstrapper => {
                if (bootstrapper === defaultBootstrapper) return [];
                const result = driverResults.get(bootstrapper);
                const admin = result ? bootstrapper.getAdmin?.(result) : undefined;
                return isSQLAdmin(admin) ? [{ key: bootstrapper.id || bootstrapper.type, admin }] : [];
            });
            dbRouter.route("/insights", createDbInsightsRoutes({
                admin: defaultSqlAdmin,
                sources: dbSqlSources,
                getServedTables: () => tableRegistry.list()
            }));
            dbRouter.route("/catalog", createDbCatalogRoutes({
                admin: defaultSqlAdmin,
                sources: dbSqlSources,
                reloadSchema
            }));
            dbAdminSurface = dbRouter;

            if (rolesStore) {
                const rRouter = new Hono<HonoEnv>();
                applyAdminGate(rRouter, "Roles", { read: "users:read", write: "users:write" });
                rRouter.route("/", createRolesAdminRoutes(rolesStore, {
                    onChanged: syncRolesIntoAccessModel,
                    getAccessModel: () => liveAccessModel,
                    getCodeModel: () => accessModel,
                    codeDefaultRole
                }));
                rolesSurface = rRouter;
            }
        }
    }

    // ── OpenAPI / Swagger ─────────────────────────────────────────────────
    // Always load when the data surface is enabled so zero-code servers that
    // boot with 0 tables immediately document new tables after live DDL reload.
    const openApiGenerator: OpenApiGenerator | undefined = surfaces.data
        ? await loadOpenApiGenerator()
        : undefined;

    // ─── Server-side singleton ────────────────────────────────────────────
    // Build the CorabaseClient for control-plane APIs (auth, admin, storage,
    // functions, cron). These route through this backend's own routes because
    // they genuinely need route dispatch + middleware — the in-process app
    // `fetch` serves, not the application's, so they answer the same wherever
    // (or whether) the application mounted anything.
    // `corabase.data` is replaced below with a native driver-backed data plane.
    const serverClient = createCorabaseClient({
        baseUrl: "http://localhost",
        apiPath: IN_PROCESS_BASE_PATH,
        // `realtime: false`, not `websocketUrl: ""`.
        //
        // Both leave the client without a socket, but only one of them says so.
        // The empty string reached `options.websocketUrl ?? derive(baseUrl)`,
        // which `??` passes through unchanged, and the client then reported
        // "Realtime is enabled but no WebSocket URL could be derived from
        // baseUrl \"http://localhost\" … pass `realtime: false` to say this was
        // intended" — on every boot, a framework telling its own operator to
        // fix the framework's construction of its own client. This singleton
        // dispatches control-plane calls straight into the Hono app; there is
        // no socket for it to open and never was.
        realtime: false,
        token: internalServiceKey,
        // As this backend: a call from a script that never mounted it is the
        // library talking to itself, and its request log is not written.
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            return await announcements.run(() => inProcessApp().request(input as string | Request | URL, init));
        }
    });

    // ─── Native data plane ────────────────────────────────────────────────
    // Replace the HTTP-transport data layer with a driver-backed CorabaseData.
    // This eliminates JSON serialize → Hono dispatch → auth → deserialize for
    // every corabase.data call. RLS semantics are preserved: the driver is scoped
    // once as SERVICE_IDENTITY, matching the identity the service-key HTTP path
    // produced.
    //
    // "Preserved" is the operative word, and it is what the docblocks on this
    // accessor used to deny: `dataAsAdmin` is admin-scoped, NOT RLS-bypassing.
    // See SERVICE_IDENTITY for what that costs you (`policy.serverContext()` is
    // false for it) and `corabase.sql()` for the accessor that really does bypass.
    const serviceIdentity = SERVICE_IDENTITY;

    const scopedDefaultDriver = await scopeDataDriver(defaultDriver, serviceIdentity);
    // `corabase.dataAsAdmin.myNotes` is the collection whose generated accessor
    // is `myNotes`, whatever its slug's snake_case or its table is.
    const resolveAccessor = createAccessorSlugResolver(() => tableRegistry.list());
    const defaultData = buildSdkData(scopedDefaultDriver, { resolveAccessor });

    // Hand the storage authorize hook its trusted reader: the unscoped driver,
    // on the owner connection, so row-level security does not apply — what
    // `StorageAuthorizeContext.data` and the scaffold have always promised.
    // It was the service identity, which policies DO apply to: on a table whose
    // only policy is `owner_id = cora.uid()` (what introspecting a Supabase
    // schema produces) every ownership lookup found nothing, and every upload
    // was refused with a bare 403. Read-only by construction: only `find` and
    // `findById` are reachable through it.
    storageAuthorizeData.current = readOnlyAuthorizeData(
        buildSdkData(defaultDriver, { resolveAccessor }) as import("@corabase/types").StorageAuthorizeData
    );

    // Multi-database: scope and wrap each non-default delegate so
    // corabase.data on a collection routed to another database reaches its driver.
    const dataSourcesByKey: Record<string, import("@corabase/types").CorabaseSdkData> = {};
    for (const driverKey of driverRegistry.list()) {
        if (driverKey === DEFAULT_DRIVER_ID) continue;
        const delegate = driverRegistry.get(driverKey);
        if (!delegate) continue;
        const scopedDelegate = await scopeDataDriver(delegate, serviceIdentity);
        dataSourcesByKey[driverKey] = buildSdkData(scopedDelegate, { resolveAccessor });
    }

    const serverData = buildRoutedSdkData({
        defaultData,
        sources: dataSourcesByKey,
        resolveKey: (slugOrPath: string) => keyForCollectionPath(slugOrPath),
        resolveAccessor
    });

    // Overwrite the HTTP-transport data proxy with the native driver-backed one.
    // The rest of the client (auth, admin, cron, functions, storage) keeps using
    // the HTTP transport, which is fine — they are low-frequency control-plane ops.
    //
    // `dataAsAdmin` is the admin accessor, and the only one `CorabaseServerClient`
    // declares — `data` is `Omit`ted from the type so the privilege has to be
    // named at the call site.
    //
    // `data` is deleted rather than re-pointed. `createCorabaseClient` above put an
    // HTTP-transport `data` on this object, and for a while the fix was to
    // overwrite it with the native plane — so `corabase.data` kept working in plain
    // JavaScript as a second name for the admin-scoped accessor. That is the
    // thing the type change was for: one name for a privileged plane, visible at
    // the call site. A hidden alias means untyped code can still reach it by the
    // name that reads user-scoped everywhere else. Removed, so `corabase.data` is
    // `undefined` in JavaScript as it is absent in TypeScript.
    Object.assign(serverClient, { dataAsAdmin: serverData });
    // `corabase.sqlAsAdmin`: one statement as the same service identity, under
    // the same policies — what a function needs for SQL over admin-only
    // tables without the owner's DDL and auth-schema reach. Absent from a
    // driver with no row-level security, and then refused by name.
    Object.assign(serverClient, {
        sqlAsAdmin: async (query: string, sqlOptions?: import("@corabase/types").CallerSqlOptions) => {
            if (!scopedDefaultDriver.sql) {
                throw new Error(
                    `corabase.sqlAsAdmin: the "${scopedDefaultDriver.key}" driver cannot run SQL under row-level security. ` +
                    "Use corabase.dataAsAdmin, or corabase.sql for owner-level SQL."
                );
            }
            return scopedDefaultDriver.sql(query, sqlOptions);
        }
    });
    delete (serverClient as { data?: unknown }).data;
    logger.debug("Native data plane attached to singleton (bypasses HTTP loop)");

    // Same treatment for storage: server-side `corabase.storage` must talk to the
    // controller directly, not loop back through `POST /api/storage/upload`. The
    // loopback carried the service key but still 403'd (the storage route's auth
    // is written for real user/session requests, not the internal self-call), so
    // every backend-initiated write — e.g. the deploy build-context upload —
    // failed at ~2ms with "Request failed with status 403". The controller
    // exposes the same StorageSource surface (putObject/getObject/…).
    if (storageController) {
        Object.assign(serverClient, { storage: storageController });
        logger.debug("Native storage attached to singleton (bypasses HTTP loop)");
    }
    // `corabase.bucket(media)`: the source a declared bucket names, by handle or
    // by key, straight to its controller. Refuses an unknown source by name
    // rather than handing back the default — a write that lands in the wrong
    // bucket is the failure that looks like success.
    // Installed unconditionally, like `email`: a backend with no storage at all
    // refuses by name instead of leaving the property undefined, where the
    // first sign of trouble is `corabase.bucket is not a function` at the call.
    Object.assign(serverClient, {
        bucket: (source: import("@corabase/types").ResourceRef) => {
            const key = resourceKeyOf(source);
            if (storageRegistry) {
                const found = storageRegistry.get(key);
                if (found) return found;
                throw new Error(
                    `No storage source "${key}" is configured on this backend. ` +
                    `Configured: ${storageRegistry.list().map(k => `"${k}"`).join(", ") || "(none)"}. ` +
                    "Declare it in config/resources.ts and bind it — `cora status` shows which variable."
                );
            }
            if (storageController && key === DEFAULT_STORAGE_ID) return storageController;
            if (storageController) {
                throw new Error(`No storage source "${key}" is configured on this backend; only the default is.`);
            }
            throw new Error(
                `No storage source "${key}" is configured: this backend has no storage at all. ` +
                "Declare a bucket in config/resources.ts and bind it — `cora status` shows which variable."
            );
        }
    });

    // Attach email service to the server client when configured.
    // The email service may come from the auth bootstrapper or from the auth config directly.
    let emailService: EmailService | undefined;
    if (authConfigResult?.emailService) {
        emailService = authConfigResult.emailService as EmailService;
    } else if (config.auth && !isAuthAdapter(config.auth) && (config.auth as CorabaseAuthConfig).email) {
        emailService = createEmailService((config.auth as CorabaseAuthConfig).email!);
    }

    // `CorabaseServerClient` declares `email` as always present, so it has to be.
    // Left absent, a cron or a custom function calling `corabase.email.send` on a
    // backend without SMTP died on "Cannot read properties of undefined" — a
    // stack trace about a language feature rather than about the thing nobody
    // configured. The stand-in throws a sentence that names the fix, and reports
    // `isConfigured() === false`, so the auth routes that already check that keep
    // answering 503 rather than reaching it.
    {
        const attached = emailService ?? createUnconfiguredEmailService();
        Object.assign(serverClient, { email: attached });
        logger.debug("Email service attached to singleton", { configured: attached.isConfigured() });
    }

    // Web Push. Always attached, like `email`: off or without keys, it is the
    // stand-in that throws the reason, never `undefined`.
    const pushSetUp = await setUpPush({ push: config.push, driver: defaultDriver, provision: provision.database });
    Object.assign(serverClient, { push: pushSetUp.service });
    let pushSurface: Hono<HonoEnv> | undefined;
    if (pushSetUp.enabled) {
        pushSurface = createPushRoutes({
            service: pushSetUp.service,
            store: pushSetUp.store,
            unconfiguredReason: pushSetUp.reason,
            allowedHosts: pushSetUp.allowedHosts,
            // The data plane's authentication, so an external auth adapter
            // signs callers in here as it does there — but required whatever
            // `auth.requireAuth` says: a subscription is a signed-in person's.
            auth: authAdapter
                ? createAdapterAuthMiddleware({ adapter: authAdapter, driver: defaultDriver, requireAuth: true, apiKeyStore })
                : createAuthMiddleware({ driver: defaultDriver, requireAuth: true, serviceKey: internalServiceKey, apiKeyStore }),
            after: rateLimitConfig ? [createDataRateLimiter(rateLimitConfig)] : []
        });
    }

    // Attach raw SQL capability when the driver supports it. Postgres does; a
    // custom test driver may not.
    const driverAdmin = defaultBootstrapper.getAdmin?.(defaultDriverResult);
    if (isSQLAdmin(driverAdmin)) {
        // `{ database }` names a declared data source — `database("analytics")`
        // or its key — and the query runs on THAT source's own connection, as
        // `corabase.dataAsAdmin` does for a collection routed there. It used to be
        // handed to the default admin as a Postgres database name, which opened
        // `<default host>/analytics`: "database does not exist" when the source
        // lives on another server, and the wrong database, silently, wherever
        // the name resolved anyway (PGlite ignores it).
        const sqlAdminFor = (key: string): import("@corabase/types").SQLAdmin => {
            if (key === DEFAULT_DRIVER_ID || key === defaultDriverId) return driverAdmin;
            const source = bootstrappers.find(b => (b.id || b.type) === key);
            if (!source) {
                const known = bootstrappers.map(b => `"${b.id || b.type}"`).join(", ");
                throw new Error(
                    `corabase.sql: no data source "${key}" is configured on this backend. ` +
                    `Configured: ${known}. Declare it with database("${key}") in config/resources.ts ` +
                    "and bind it — `cora status` shows which variable."
                );
            }
            const result = driverResults.get(source);
            const admin = result ? source.getAdmin?.(result) : undefined;
            if (!isSQLAdmin(admin)) {
                throw new Error(`corabase.sql: data source "${key}" is not a SQL database, so it cannot run raw SQL.`);
            }
            return admin;
        };
        Object.assign(serverClient, {
            sql: async (rawQuery: string, sqlOptions?: { database?: import("@corabase/types").ResourceRef; role?: string; params?: unknown[] }) => {
                const query = inCurrentSchema(rawQuery, message => logger.warn(message));
                // Application tables are collections: a table made here has no rules, callbacks or admin view (see warnOnTableDdl).
                warnOnTableDdl(query, message => logger.warn(message));
                const admin = sqlOptions?.database !== undefined ? sqlAdminFor(resourceKeyOf(sqlOptions.database)) : driverAdmin;
                return admin.executeSql(query, sqlOptions && { role: sqlOptions.role, params: sqlOptions.params });
            }
        });
        logger.debug("SQL capability attached to singleton");
    }

    // The server client is assembled dynamically above (native data plane,
    // dataAsAdmin, email, sql attached via Object.assign), so TS can't see the
    // full CorabaseServerClient shape statically — assert once, here.
    //
    // Named rather than cast inline because there are two consumers, and while
    // each cast separately they could disagree about what they were receiving:
    // the cron scheduler took a `CorabaseClient`, which re-exposed the `data`
    // alias that `CorabaseServerClient` deliberately omits so the RLS-bypassing
    // plane has exactly one name. Both now take this value, so "the singleton"
    // means one type in one place.
    const serverSingleton = serverClient as unknown as import("@corabase/types").CorabaseServerClient;
    // What `corabase` is inside this backend's scope: every request its groups
    // answer, every cron run and job it executes. Not the process's — that is
    // whichever backend `setDefaultBackend` installed.
    const ownScope: BackendScope = { corabase: serverSingleton };
    // The refetches a change schedules run on timers armed by whatever
    // announced it — change capture's LISTEN connection among them, which is
    // no backend's — so each provider is told which backend it reads for.
    const runInOwnScope = <T>(fn: () => T): T => runInBackendScope(ownScope, fn);
    const realtimeProviders = new Set(Object.values(realtimeServices));
    if (defaultRealtimeService) realtimeProviders.add(defaultRealtimeService);
    for (const provider of realtimeProviders) provider.setScopeRunner?.(runInOwnScope);

    // Retroactively inject the server client into every source's driver so that
    // entity callbacks receive `context.client` at runtime — see
    // injectCallbackClient for why "every" and not only the default's.
    injectCallbackClient(driverResults.values(), serverClient);

    // 5. Custom Functions
    //
    // The functions group: this process's own functions, or the forwarder to
    // the process that serves them.
    let functionsSurface: Hono<HonoEnv> | undefined;
    /** Function and cron files that failed to import, for `requireFilesLoaded`. */
    const loadFailures: string[] = [];
    // Gated on the surface before the loader runs, not after: importing a
    // project's function modules has side effects the author chose (a client
    // constructed at module scope, a connection opened), and a process that will
    // never serve them should not be paying for or triggering any of it.
    if ((config.functionsDir || config.functions) && surfaces.functions) {
        const { functionList, readFunctionsDirectory } = await import("../functions/function-loader");
        const { createFunctionRoutes } = await import("../functions/function-routes");
        const { createFunctionsRequestTimeout, resolveFunctionsMaxTimeout, resolveFunctionsTimeout } = await import("../functions/request-timeout");

        // Values, or a directory read into exactly those values. Only the
        // directory can have files that failed to load.
        const { functions: functionRecord, problems, failed } = config.functions
            ? { functions: config.functions, problems: [], failed: [] }
            : await readFunctionsDirectory(config.functionsDir!);
        loadFailures.push(...failed);
        const allFunctions = functionList(functionRecord);

        // A subset, when this process was told to serve one. Applied after the
        // load rather than before it so an unknown name can be reported against
        // what the bundle actually contains — the list is the whole value of
        // that error message.
        const { selectFunctions } = await import("../functions/selection");
        const loadedFunctions = selectFunctions(allFunctions, config.functionsSelection);
        servedFunctionNames = loadedFunctions.map(fn => fn.name);
        if (loadedFunctions.length !== allFunctions.length) {
            logger.info("Serving a subset of this bundle's functions", {
                serving: loadedFunctions.map(fn => fn.name),
                notServing: allFunctions
                    .filter(fn => !loadedFunctions.includes(fn))
                    .map(fn => fn.name)
            });
        }

        // Mounted for the directory, not for the functions in it — the same
        // correction the cron router carries ninety lines down, which was never
        // swept back here. Three function files that all `import` a module
        // throwing on a missing env var is one deploy, not three bugs: every
        // import failed, the list came back empty, `/api/functions` 404ed, and
        // `cora cloud debug` read that 404 as "this build shipped no
        // functions". An empty list is the honest answer and a debuggable one.
        const functionsRouter = new Hono<HonoEnv>();
        functionsRouter.onError(errorHandler);
        // Where the group is mounted, for the scope guard and the listing.
        functionsRouter.use("/*", recordMountPath());

        // A ceiling on how long one function request may hold a socket and a
        // request object. First in the chain on purpose: it covers the auth
        // middleware too, so a wedged driver answers 504 rather than hanging.
        // Mounted even when the server-wide ceiling is off (`0`): a function
        // that declares its own timeout (`defineFunction(…, { timeoutMs })`)
        // declares it to this middleware, capped by the server's maximum.
        const functionsTimeout = resolveFunctionsTimeout(config.functionsTimeoutMs);
        const functionsMaxTimeout = resolveFunctionsMaxTimeout();
        const functionsTimeoutMs = functionsTimeout.ms;
        functionsRouter.use("/*", createFunctionsRequestTimeout(functionsTimeout, functionsMaxTimeout));

        // Custom functions do NOT require authentication at the global level by default.
        // This allows custom functions to define public endpoints (like webhooks).
        // Per-route auth can be further refined inside individual functions using `requireAuth`.
        const functionsRequireAuth = false;

        // Use adapter middleware when available, fallback to built-in
        if (authAdapter) {
            functionsRouter.use("/*", createAdapterAuthMiddleware({
                adapter: authAdapter,
                driver: defaultDriver,
                requireAuth: functionsRequireAuth,
                apiKeyStore
            }));
        } else {
            functionsRouter.use("/*", createAuthMiddleware({
                driver: defaultDriver,
                requireAuth: functionsRequireAuth,
                serviceKey: internalServiceKey,
                apiKeyStore
            }));
        }

        // A narrowed credential must hold `functions:invoke` — unqualified, or
        // on the function it calls. Without this, any valid key, however
        // narrowly scoped, could invoke every custom function.
        functionsRouter.use("/*", createFunctionScopeGuard());

        // What the caller holds, resolved for the handler: `getScopes(c)`,
        // `hasScope(c, …)` and `requireScope(…)` from
        // `@corabase/server/functions` read it without importing the access
        // model, which that portable surface cannot.
        functionsRouter.use("/*", async (c, next) => {
            if (c.get("user") && !c.get("scopes")) c.set("scopes", callerScopes(c));
            return next();
        });

        // The caller's account as it is now — display name, photo, linked
        // providers — for `getUserProfile(c)`. Only where this backend keeps
        // the accounts: an adapter's users live with the adapter's provider.
        if (typeof adminIdentityRepo?.getUserById === "function" && typeof adminIdentityRepo.getUserIdentities === "function") {
            const { createUserProfileLoader } = await import("../auth/user-profile");
            functionsRouter.use("/*", createUserProfileLoader(adminIdentityRepo));
        }

        // Same per-caller rate limiting as the data API, sharing its
        // store so one caller has one budget. Previously only /api/data
        // was limited, so a key's rate_limit did not bound its function
        // traffic at all.
        //
        // The anonymous bucket gets its own, much looser allowance rather than
        // being switched off: functions default to public access precisely for
        // webhook receivers (Stripe, GitHub), whose bursts come from a handful
        // of provider IPs and would trip the data API's 300/window cap. That
        // argument bounds the value, not the existence of a limit — and this is
        // the one router that invites anonymous callers, so it is the last one
        // that should have no ceiling. `rateLimit.anonymousFunctions` overrides
        // it; `null` disables it, deliberately.
        if (rateLimitConfig) {
            functionsRouter.use("/*", createDataRateLimiter({
                ...rateLimitConfig,
                anonymous: rateLimitConfig.anonymousFunctions !== undefined
                    ? rateLimitConfig.anonymousFunctions
                    : DEFAULT_FUNCTIONS_ANONYMOUS_LIMIT
            }));
        }

        const fnRoutes = createFunctionRoutes(loadedFunctions, problems);
        functionsRouter.route("/", fnRoutes);
        functionsSurface = functionsRouter;

        if (loadedFunctions.length > 0) {
            logger.info("Loaded custom functions", {
                count: loadedFunctions.length,
                timeoutMs: functionsTimeoutMs,
                maxTimeoutMs: functionsMaxTimeout.ms
            });
        } else {
            logger.warn(
                "Function routes are served, but no functions loaded from " +
                `${config.functionsDir ?? "the `functions` option"}. ` +
                (problems.length > 0
                    ? `${problems.length} file(s) were skipped — see the messages above.`
                    : "The directory holds no .ts/.js function files.")
            );
        }
    }

    // 5a. Or forward them, when another process serves them.
    //
    // A process that serves no HTTP surface of its own — the `worker` shape —
    // forwards only its own in-process calls: the upstream is how a cron job's
    // `corabase.functions.invoke(...)` reaches the functions process, and it
    // does not turn the worker's port into another door to `/api/functions`.
    const forwardsFunctionsOnlyInProcess = !surfaces.functions
        && !surfaces.auth && !surfaces.data && !surfaces.storage && !surfaces.admin && !surfaces.meta;
    //
    // Mutually exclusive with mounting: a process either serves these routes or
    // hands them on, and a deployment that configured both would have the local
    // copy silently win. The `surfaces.functions` check is what makes that
    // impossible rather than merely unlikely.
    if (config.functionsUpstream && !surfaces.functions) {
        const { createFunctionsProxy } = await import("../functions/proxy");
        // No `basePath`: the forwarder asks the upstream for the path it was
        // asked for, wherever the group is mounted.
        functionsSurface = createFunctionsProxy({ upstream: config.functionsUpstream });
        logger.info(forwardsFunctionsOnlyInProcess
            ? "Forwarding this process's own function calls (corabase.functions) to another process"
            : "Forwarding custom functions to another process", {
            upstream: config.functionsUpstream
        });
    }

    // 6. Cron Jobs
    //
    // Two independent questions, and this block answers both: whether the cron
    // *admin surface* is served (`surfaces.cron`), and whether this process is
    // one of the ones whose timers fire (`ownership.cronScheduler`). A process
    // that is neither does not even load the job files — importing them runs
    // whatever the author put at module scope.
    let cronScheduler: CronScheduler | undefined;
    let cronSurface: Hono<HonoEnv> | undefined;
    /** How many code cron jobs (and sweeps) `start()` schedules in this process. */
    let cronJobsToSchedule = 0;
    /** Whether `start()` starts the scheduler for `corabase.cron_jobs`, even with no code jobs. */
    let schedulerRunsDbJobs = false;
    // Whether the surface is *served* does not depend on there being a
    // directory to serve from. `cronsDir` resolves only if the directory
    // exists, and a scaffold ships `backend/functions/` and no `backend/crons/`
    // — so the whole surface was never mounted, `GET /api/cron` answered 404,
    // and Studio's Cron Jobs pane dead-ended on "Not Found" with a "Try again"
    // that could never succeed. The argument three paragraphs down — mounted
    // for the directory, not for the jobs in it, because an empty list is the
    // honest answer — just stopped one level too early.
    //
    // The database's own jobs (`corabase.cron_jobs`: Studio → Scheduled jobs →
    // Database jobs, the API, MCP) count as something to schedule. They were
    // registered on the scheduler but never armed when no code job or sweep
    // had loaded — the fresh-scaffold project — because only those started it:
    // a job created in Studio read "Enabled" and never ran. And a worker that
    // owns the scheduler but has no `cronsDir` never built the store at all.
    const schedulesDbJobs = Boolean(defaultSqlAdmin && baasCatalogReady);
    if (surfaces.cron || ((config.cronsDir || config.crons || storageSweepJobs.length > 0 || schedulesDbJobs) && ownership.cronScheduler)) {
        const { cronJobsFrom, readCronsDirectory, withHiddenPropertiesOf } = await import("../cron/cron-loader");
        const { CronScheduler } = await import("../cron/cron-scheduler");
        const { createCronRoutes } = await import("../cron/cron-routes");
        const { createCronStore } = await import("../cron/cron-store");

        const { crons: cronRecord, problems: cronProblems, failed: cronFailures } = config.crons
            ? { crons: config.crons, problems: [], failed: [] }
            : config.cronsDir
                ? await readCronsDirectory(config.cronsDir)
                : { crons: {}, problems: [], failed: [] };
        loadFailures.push(...cronFailures);
        // Each run in this backend's scope, so a handler that imports `corabase`
        // gets this backend's client — the one `ctx.corabase` is.
        const loadedCronJobs = [
            ...cronJobsFrom(cronRecord).map(job => ({
                ...job,
                // The definition's hidden marks too — see `withHiddenPropertiesOf`.
                definition: withHiddenPropertiesOf(job.definition, {
                    ...job.definition,
                    handler: (ctx: Parameters<typeof job.definition.handler>[0]) =>
                        runInBackendScope(ownScope, () => job.definition.handler(ctx))
                })
            })),
            ...storageSweepJobs
        ];

        cronScheduler = new CronScheduler();

        // The cron scheduler gets this backend's client, so `ctx.corabase` inside a
        // cron handler IS the `corabase` it would import — same object, same type,
        // same `dataAsAdmin` spelling for the admin-scoped plane.
        cronScheduler.setClient(serverSingleton);

        if (loadedCronJobs.length > 0) cronScheduler.registerJobs(loadedCronJobs);

        // Database jobs run here too, so they need the same coordination: with
        // no store every replica runs every slot.
        if (loadedCronJobs.length > 0 || (schedulesDbJobs && ownership.cronScheduler)) {
            // Attach database persistence if the driver supports SQL and persistence is enabled
            const admin = defaultBootstrapper.getAdmin?.(defaultDriverResult);
            const store = (admin && config.cronPersistence !== false)
                ? createCronStore(defaultDriver, { provision: provision.database })
                : undefined;
            if (store) {
                // Run by a backend that provisions nothing too: it then only
                // reads, and says which capability each missing table costs.
                await store.ensureTable();
                cronScheduler.setStore(store);
            }
        }

        // Mounted for the directory, not for the jobs in it. Mounting only when
        // something loaded meant a single unparseable file — a syntax error, an
        // import that throws, a module the loader could not read — took the
        // whole cron surface with it: `/api/cron` 404ed, the Studio panel broke,
        // and the only trace was one line in the boot log. An empty list is the
        // honest answer, and it is a debuggable one.
        const cronRouter = new Hono<HonoEnv>();

        // Cron admin routes require authentication + admin role
        applyAdminGate(cronRouter, "Cron", { read: "cron:read", write: "cron:write" }, "cron");

        // `/jobs` first: the scheduler's own routes answer `GET /:id`, which
        // took `GET /jobs` as a job named "jobs" and listed nothing.
        if (defaultSqlAdmin && schedulesDbJobs) {
            cronJobsStore = createCronJobsStore(defaultSqlAdmin);
            await cronJobsStore.syncToScheduler(cronScheduler);
            cronRouter.route("/jobs", createCronJobsAdminRoutes(cronJobsStore));
        }
        cronRouter.route("/", createCronRoutes(cronScheduler, cronProblems.length));
        cronSurface = cronRouter;

        if (loadedCronJobs.length > 0 && !ownership.cronScheduler) {
            // Registered but not started. The admin surface still lists the jobs
            // and can trigger one by hand — which is the point of serving `/cron`
            // from a process that does not schedule: a person looking at the
            // Studio panel sees the same jobs the worker is running.
            logger.info("Cron jobs registered but NOT scheduled in this process", {
                count: loadedCronJobs.length,
                reason: "this process does not own the cron scheduler"
            });
        } else if (loadedCronJobs.length > 0) {
            // Scheduled by `start()`, not here: building a backend starts no timer.
            cronJobsToSchedule = loadedCronJobs.length;
            logger.info("Loaded cron jobs", { count: loadedCronJobs.length });
        } else if (config.cronsDir && !config.crons) {
            logger.warn(
                `Cron routes are served, but no jobs loaded from ${config.cronsDir}. ` +
                (cronProblems.length > 0
                    ? `Nothing is scheduled — ${cronProblems.length} file(s) were skipped, see the messages above.`
                    : "The directory holds no .ts/.js cron files, so nothing is scheduled.")
            );
        } else {
            // Not a warning: a project with no cron jobs is an ordinary
            // project, and it is the common one on a fresh scaffold.
            logger.debug("Cron routes are served. This project has no cron jobs, so the list is empty.");
        }

        // Started for the database's jobs whether or not any exist yet: one
        // created later is armed by `registerJobs` only on a started scheduler.
        if (cronJobsStore && ownership.cronScheduler) schedulerRunsDbJobs = true;
    }

    // After both loaders, so one failed function does not hide a failed cron.
    if (config.requireFilesLoaded && loadFailures.length > 0) {
        throw new FilesFailedToLoadError(loadFailures);
    }

    // 6a. The durable job queue.
    //
    // After cron on purpose: both create tables in `rebase`, and cron's
    // bootstrap is the older and better-exercised of the two.
    //
    // A project that declares a topic gets the queue whether or not it asked
    // for one. Topics are delivered as job rows, so `jobs.enabled: false` with
    // a topic declared is a backend where every publish throws — and requiring
    // somebody to turn on a subsystem they never named, to make a feature they
    // did name work, is the kind of second step this model exists to remove.
    const declaredTopics = graphTopics(buildResourceGraph());
    const declaredQueues = graphQueues(buildResourceGraph());
    const topicTasks = declaredTopics.length > 0 ? topicJobHandlers() : {};
    const queueTasks = declaredQueues.length > 0 ? queueJobHandlers() : {};
    let jobsOptions = config.jobs;
    if (declaredTopics.length > 0 || declaredQueues.length > 0) {
        jobsOptions = {
            ...config.jobs,
            enabled: true,
            tasks: { ...(config.jobs?.tasks ?? {}), ...topicTasks, ...queueTasks }
        };
        logger.debug(
            `[topics] ${declaredTopics.length} topic(s), ${Object.keys(topicTasks).length} subscription(s); ` +
            `[queues] ${declaredQueues.length} queue(s), ${Object.keys(queueTasks).length} handler(s) ` +
            "wired onto the job queue"
        );
    }

    // A little history for the metrics this process already keeps, in this
    // project's own database. Beside the job store because it is the same kind
    // of thing — a framework-owned table, created and swept at boot — and for
    // the same reason: this is the moment the schema is reachable and nobody is
    // mid-request.
    //
    // Undefined on a driver with no SQL admin, which the route reports as a
    // named 501. An empty chart and "this deployment keeps no history" must not
    // look alike.
    //
    // The table is made here; the sampler that writes to it is started by
    // `start()`.
    let metricsHistory: MetricsHistory | undefined;
    try {
        const { createMetricsHistory } = await import("../metrics/history-recorder.js");
        metricsHistory = createMetricsHistory(defaultDriver, { provision: provision.database });
        // Without provisioning this reads the table rather than making it, and
        // a missing one lands in the catch below like a create that failed.
        if (metricsHistory) await metricsHistory.ensure();
    } catch (err) {
        // A backend that serves is worth more than one that charts. This is the
        // only subsystem here whose absence costs nothing but a graph.
        logger.warn("[metrics] history is unavailable; the runtime is otherwise unaffected.", { err });
        metricsHistory = undefined;
    }

    let jobQueue: JobQueue | undefined;
    if (jobsOptions?.enabled) {
        const { createJobStore, createJobQueue } = await import("../jobs");
        const store = createJobStore(defaultDriver, { provision: provision.database });

        if (store) {
            // Without provisioning this creates nothing and still finds out
            // whether the queue's enqueue function is there to ride a write's
            // transaction.
            await store.ensureTable();
            // Each job runs in this backend's scope, so a handler that imports
            // `corabase`, or publishes to a topic, reaches this backend.
            const tasks = Object.fromEntries(Object.entries(jobsOptions.tasks ?? {}).map(([task, handler]) => [
                task,
                (ctx: Parameters<typeof handler>[0]) => runInBackendScope(ownScope, () => handler(ctx))
            ]));
            jobQueue = createJobQueue(store, { ...jobsOptions, tasks });
            // `cora storage orphans`: a scan too long for one request runs as
            // a job, wherever this backend's workers run.
            if (orphanScans) {
                const scans = orphanScans;
                jobQueue.register<OrphanScanTaskPayload>(STORAGE_ORPHANS_TASK, (ctx) =>
                    runInBackendScope(ownScope, () => scans.runTask(ctx.payload, ctx.signal)));
            }
            // Topics publish through the queue, in every process — enqueueing is
            // a write, so an api pod that runs no workers still publishes. The
            // handlers only *run* where the workers do, which is the same split
            // the queue already makes. This backend's own runtimes: a publish
            // from code it runs lands in its queue, not another backend's.
            if (declaredTopics.length > 0) {
                ownScope.topics = createTopicRuntime({ queue: jobQueue, topics: declaredTopics });
                services.topics = ownScope.topics;
            }
            if (declaredQueues.length > 0) {
                ownScope.queues = createQueueRuntime({ queue: jobQueue, queues: declaredQueues });
                services.queues = ownScope.queues;
            }
            // Constructed either way, started (by `start()`) only where this
            // process owns the workers: `jobQueue.enqueue` must keep working in
            // a process that runs none of them. Enqueueing is a write to a
            // table; running is a poll loop, and only the second is what
            // "owning" means here.
            if (!ownership.jobWorkers) {
                logger.info("Job queue available for enqueue, workers NOT started in this process", {
                    tasks: Object.keys(jobsOptions.tasks ?? {}).length
                });
            }
        } else if (declaredTopics.length > 0 || declaredQueues.length > 0) {
            // A warning would be wrong here. Webhooks have an in-memory
            // fallback; topics and queues have none, so every publish would
            // throw at the first event — in production, at whatever hour the
            // first one arrives. A driver that cannot carry the job queue
            // cannot carry either, and the honest place to say so is boot.
            const named = [
                ...declaredTopics.map(t => `topic ${t.key}`),
                ...declaredQueues.map(q => `queue ${q.key}`)
            ].join(", ");
            throw new Error(
                `This project declares ${named}, but the durable job queue is not ` +
                "available on this database driver, and topics and queues are delivered as job rows.\n\n" +
                "Use a driver that supports the job queue, or remove the declarations. " +
                "Refusing to boot rather than starting a backend where every publish throws."
            );
        } else {
            // `createJobStore` already said why. What it cannot say is what the
            // caller should expect instead, which depends on who asked.
            logger.warn(
                "Job queue requested but unavailable on this driver — the backend's `jobQueue` is undefined, " +
                "and webhook deliveries fall back to the in-memory queue."
            );
        }
    }

    // History and the job queue made their functions (`cora.record_history`,
    // `cora.enqueue_job`) after the driver's own provisioning: what the
    // database derives from the schema's functions follows them on this boot,
    // not the next one.
    if (provision.database && defaultSqlAdmin?.syncCompatibilitySchema) {
        await defaultSqlAdmin.syncCompatibilitySchema().catch((err: unknown) => {
            logger.warn(`⚠️ Could not bring the compatibility schema in step: ${err instanceof Error ? err.message : String(err)}`);
        });
    }

    if (defaultSqlAdmin && baasCatalogReady) {
        const dispatcher = new WebhookDispatcher({
            jobQueue
        });
        activeWebhookDispatcher = dispatcher;
        if (jobQueue) {
            jobQueue.register<QueuedWebhookDelivery>(WEBHOOK_DELIVERY_TASK, (ctx) =>
                dispatcher.deliverQueuedJob(ctx.payload, ctx));
            // Deliveries queued before the rename to Corabase, under the old task name.
            jobQueue.register<QueuedWebhookDelivery>(LEGACY_WEBHOOK_DELIVERY_TASK, (ctx) =>
                dispatcher.deliverQueuedJob(ctx.payload, ctx));
        }
        webhooksStore = createWebhooksStore(defaultSqlAdmin, dispatcher);
        await webhooksStore.reload();
        if (surfaces.admin) {
            const whRouter = new Hono<HonoEnv>();
            applyAdminGate(whRouter, "Webhooks", { read: "database:read", write: "database:write" });
            whRouter.route("/", createWebhookAdminRoutes(webhooksStore, dispatcher));
            webhooksSurface = whRouter;
        }
    }

    // Assigned by `start()`; the admin route below closes over this binding
    // rather than its value.
    let rlsAudit: RlsAudit | undefined;

    // Aborted by this backend's shutdown, ending every response that would
    // otherwise stay open until its client left — see `createShutdown`.
    const longLivedResponses = new AbortController();

    // The rest of the admin group, each a surface of its own.
    let backupSurface: Hono<HonoEnv> | undefined;
    let rlsAuditSurface: Hono<HonoEnv> | undefined;
    let sqlExportSurface: Hono<HonoEnv> | undefined;
    let sqlSnippetsSurface: Hono<HonoEnv> | undefined;
    let branchSurface: Hono<HonoEnv> | undefined;
    let devMailSurface: Hono<HonoEnv> | undefined;
    let logsSurface: Hono<HonoEnv> | undefined;
    let metaSurface: Hono<HonoEnv> | undefined;
    let schemaTablesSurface: Hono<HonoEnv> | undefined;
    /** Who `/api/docs` is served to by default: the schema endpoint's callers (see `init/docs`). */
    let docsAudience: OpenApiDocsAudience | undefined;

    // 6b. Backup admin routes (for the Studio Backups panel).
    // Read the destination lazily from env so config changes don't need a
    // rebuild. Only enabled when BACKUP_DESTINATION is set. An object-storage
    // destination is read through a controller for its own bucket, built from
    // the S3_* environment as the backup cron builds its own — not through the
    // app's file storage, which is another bucket, a local directory, or none.
    if (surfaces.admin) {
        const { createBackupRoutes, backupDestinationFromEnv, readBackupSchedule } = await import("../backup");
        const backupRouter = new Hono<HonoEnv>();

        applyAdminGate(backupRouter, "Backup", "backups:read");

        // The scheduler, when this process has one, is what knows whether the
        // nightly backup ran — on the `api` role too, which registers the jobs
        // without starting them and reads their runs from `cron_logs`.
        const scheduler = cronScheduler;
        backupRouter.route("/", createBackupRoutes({
            getDestination: () => backupDestinationFromEnv(process.env),
            getSchedule: scheduler ? () => readBackupSchedule(scheduler) : undefined,
            scheduledElsewhere: !ownership.cronScheduler
        }));
        backupSurface = backupRouter;
    }

    // 6b-ii. The scheduled RLS audit's latest result.
    //
    // Declared here and assigned below: the handler reads through the binding at
    // request time, so the order of mounting and starting does not matter, and
    // the route can sit with the other admin surfaces where it belongs.
    if (surfaces.admin) {
        const rlsAuditRouter = new Hono<HonoEnv>();
        applyAdminGate(rlsAuditRouter, "RLS audit", "schema:read");
        rlsAuditRouter.get("/", (c) => c.json(
            rlsAudit
                ? rlsAudit.status()
                : {
                    enabled: false,
                    reason: config.rlsAudit?.enabled
                        ? "This process serves the admin surface but does not own the RLS audit."
                        : "The scheduled RLS audit is off. Set `rlsAudit.enabled` to turn it on."
                }
        ));
        rlsAuditSurface = rlsAuditRouter;
    }

    // 6b-ii-b. The RLS simulator's overview: what can be simulated, and each
    // collection as a simulated role, user or key reaches it. The gate admits
    // `schema:read`; the route itself admits only an administrator's own
    // session, the rule the data API's simulation headers follow.
    let rlsSimulatorSurface: Hono<HonoEnv> | undefined;
    if (surfaces.admin) {
        const { createRlsSimulatorRoutes } = await import("../auth/rls-simulator-routes");
        const rlsSimulatorRouter = new Hono<HonoEnv>();
        applyAdminGate(rlsSimulatorRouter, "RLS simulator", "schema:read");
        rlsSimulatorRouter.route("/", createRlsSimulatorRoutes({
            tables: () => tableRegistry.list(),
            driverFor: table => unscopedDriverServing(table) ?? defaultDriver,
            resolveUser: authAdapter?.resolveUser ? authAdapter.resolveUser.bind(authAdapter) : undefined,
            apiKeyStore
        }));
        rlsSimulatorSurface = rlsSimulatorRouter;
    }

    // 6b-ii-a. The SQL console's "Download full result as CSV".
    //
    // `database:write`: the scope the socket's `EXECUTE_SQL` asks of the same
    // console, so whoever may run the query may download its whole result,
    // and nobody else.
    if (surfaces.admin) {
        const { createSqlExportRoutes } = await import("../api/sql-export-routes");
        const sqlExportRouter = new Hono<HonoEnv>();
        applyAdminGate(sqlExportRouter, "SQL export", "database:write");
        sqlExportRouter.route("/", createSqlExportRoutes({ getAdmin: () => defaultDriver.admin }));
        sqlExportSurface = sqlExportRouter;
    }

    // 6b-ii-a'. The SQL console's saved snippets: `database:read` to list
    // them, `database:write` to save, change or delete one.
    if (surfaces.admin) {
        const { createSqlSnippetRoutes } = await import("../api/sql-snippet-routes");
        const sqlSnippetsRouter = new Hono<HonoEnv>();
        applyAdminGate(sqlSnippetsRouter, "SQL snippets", { read: "database:read", write: "database:write" });
        sqlSnippetsRouter.route("/", createSqlSnippetRoutes({ getDriver: () => defaultDriver }));
        sqlSnippetsSurface = sqlSnippetsRouter;
    }

    // 6b-ii-b. Studio's branch review: a branch's diff, and merging it.
    //
    // `database:write` for both. The diff's samples are whole rows of both
    // databases — `before` values from the main one, every row of a table the
    // branch dropped, `corabase.users` among them — read as the database owner,
    // outside row-level security. That is what `database:write` ("Run SQL as
    // the database owner") already reaches; `database:read` lists databases
    // and branches and reads no rows.
    if (surfaces.admin) {
        const { createBranchRoutes } = await import("../api/branch-routes");
        const branchRouter = new Hono<HonoEnv>();
        applyAdminGate(branchRouter, "Branch review", "database:write");
        branchRouter.route("/", createBranchRoutes({ getAdmin: () => defaultDriver.admin }));
        branchSurface = branchRouter;
    }

    // 6b-iii. The development mailbox.
    //
    // When no SMTP is configured outside production, auth mail is captured
    // rather than sent (see `email/dev-sink.ts`). The links were printed to the
    // log, which works and asks the reader to be looking at a terminal — so a
    // magic link on a machine whose logs are in another window, or in Docker, or
    // scrolled past, is a flow that still cannot be completed. This serves the
    // same capture over HTTP so the panel can open it.
    //
    // Three independent gates, because what this hands out is a working
    // credential — a password-reset token is a login:
    //
    //  1. `applyAdminGate` — authenticated, and holding `users:write`;
    //  2. there must be a registered sink, which `registerDevEmailSink` refuses
    //     to create under `NODE_ENV=production`;
    //  3. this handler re-checks `NODE_ENV` at request time, so a sink
    //     registered by hand before the environment was set is still not
    //     readable.
    //
    // Any of them failing answers 501 with the reason rather than 404: a route
    // the panel just called returning "not found" reads as a broken deploy.
    if (surfaces.admin) {
        const devMailRouter = new Hono<HonoEnv>();
        // `users:write`, not a read scope: a captured message carries a working
        // sign-in or reset link, which is an account to whoever reads it.
        applyAdminGate(devMailRouter, "Development mailbox", "users:write");

        const unavailable = {
            error: {
                code: "DEV_MAILBOX_UNAVAILABLE",
                message:
                    "No development mailbox is active. Mail is captured only when SMTP_HOST is " +
                    "unset and NODE_ENV is not production; with a mail server configured, messages " +
                    "are delivered rather than held here."
            }
        } as const;

        // The mailbox this backend was given: the sink its own
        // `auth.email.sendEmail` came from. Only a backend configured with no
        // mail at all falls back to the process's registered one — one with a
        // mail server, or a sender of its own, has nothing captured to show,
        // and the process's mailbox would be another backend's.
        const ownEmail = config.auth && !isAuthAdapter(config.auth) ? config.auth.email : undefined;
        const devMailbox = () => ownEmail ? devEmailSinkFor(ownEmail.sendEmail) : activeDevEmailSink();

        devMailRouter.get("/", (c) => {
            const sink = devMailbox();
            if (!sink) return c.json(unavailable, 501);
            return c.json({ enabled: true, messages: sink.list() });
        });

        // A mailbox that only grows is a mailbox nobody can find the newest
        // message in. DELETE rather than POST /clear: it removes a collection
        // of things, which is what DELETE means.
        devMailRouter.delete("/", (c) => {
            const sink = devMailbox();
            if (!sink) return c.json(unavailable, 501);
            sink.clear();
            return c.json({ cleared: true });
        });

        devMailSurface = devMailRouter;
    }

    // 6c. Logs routes (for the Studio Logs Explorer). Request logs expose
    // paths, status codes and correlation IDs, so they are admin-only — the same
    // posture as the cron and backup admin routes above.
    if (surfaces.admin) {
        const { createLogsRoutes } = await import("../api/logs-routes");
        const logsRouter = new Hono<HonoEnv>();

        applyAdminGate(logsRouter, "Logs", "logs:read");

        // Per backend, not the module's shared instance: its streams end when
        // this backend shuts down (see `closeLongLivedResponses` below).
        logsRouter.route("/", createLogsRoutes({}, { closeSignal: longLivedResponses.signal }));
        logsSurface = logsRouter;
    }

    // 6d. The project contract — what lets a repository that does *not*
    // contain the collections still generate a typed client against them. This
    // is the backbone of frontends, second web apps and mobile apps living in
    // their own repositories.
    //
    // Built here rather than by the bundle runtime so a project with a
    // hand-written entrypoint gets it too: ejecting should cost you the stock
    // runtime, not the API surface.
    if (surfaces.meta) {
        const { createContractRoutes } = await import("../api/contract-routes");
        const contractRouter = new Hono<HonoEnv>();

        // Only `/contract` is gated: it is a full map of the schema, including
        // tables no security rule would ever expose. Its sibling
        // `/schema-version` returns a bare version string that stands for the
        // schema without describing it, and is deliberately reachable by a CI
        // job holding no credentials.
        //
        // With no way to gate it, `/contract` is not served at all — the same
        // answer `applyAdminGate` gives the other admin surfaces, which refuse
        // rather than open when there is no credential to check. It differs only
        // in status: this one is 404 because it is not an operation someone
        // tried to perform, it is a document that is not there. Configure auth
        // and it returns.
        if (adminSurfacesGated) {
            contractRouter.use("/contract", ...adminGate("schema:read"));
        } else {
            contractRouter.all("/contract", (c) => c.json({
                error: {
                    code: "CONTRACT_UNAVAILABLE",
                    message: "The project contract is only served when authentication is configured, " +
                        "because it describes every table and relation in the project."
                }
            }, 404));
            warnOnMount(
                "meta",
                "Contract endpoint disabled: no auth is configured (no adapter or no jwtSecret), " +
                "and it would otherwise expose the full schema to anyone. " +
                "`/api/meta/schema-version` is still served."
            );
        }

        // One cache of the descriptors, the schema version and the compiled
        // policies, per registry revision, behind both routes: the contract
        // and `GET /schema/tables` serve the same serializer, and a change to
        // the registry reaches both.
        const { createSchemaTablesService, createSchemaTablesRoutes } = await import("../api/schema-tables-routes");
        const schemaTables = createSchemaTablesService({
            tableRegistry,
            policySource: () => servedPolicyTables,
            schemaVersion: config.schemaVersion
        });

        contractRouter.route("/", createContractRoutes({
            schemaTables,
            runtimeVersion: config.runtimeVersion
        }));

        metaSurface = contractRouter;

        // `GET /schema/tables` — part of the meta surface, mounted beside it
        // at `/schema`. Any authenticated caller, redacted per caller; with no
        // auth configured there is no caller to redact for, so it answers 404
        // SCHEMA_UNAVAILABLE (which the client and the CMS read as "no tables
        // served"). `auth.requireAuth: false` does not open it.
        const publicTables = config.schemaTables?.public === true;
        if (publicTables && adminSurfacesGated) {
            logger.info(
                "schemaTables.public is on: GET /schema/tables describes the tables with a public select rule " +
                "to anonymous callers (columns and relations with an access.read list, raw SQL and policies withheld)."
            );
        }
        const schemaAuthenticate: MiddlewareHandler<HonoEnv>[] = [
            provideServices,
            ...(apiKeyPreAuth ? [apiKeyPreAuth] : []),
            platformTokenPreAuth,
            // A credential the pre-auths already resolved, or none at all, is
            // let through; anything else is the adapter's to recognise, and a
            // credential it does not is refused — never read as anonymous.
            ...(callerResolution ? [callerResolution.identify] : [])
        ];
        schemaTablesSurface = createSchemaTablesRoutes({
            service: schemaTables,
            available: adminSurfacesGated,
            publicTables,
            persons: config.schemaTables?.persons ?? "granted",
            authenticate: schemaAuthenticate
        });
        // The OpenAPI document describes the same tables, so by default it is
        // served to the same callers, each the tables they are described.
        docsAudience = {
            authenticate: schemaAuthenticate,
            available: adminSurfacesGated,
            publicTables,
            persons: config.schemaTables?.persons ?? "granted"
        };
        if (!adminSurfacesGated) {
            warnOnMount(
                "schema",
                "GET /schema/tables answers 404 SCHEMA_UNAVAILABLE: no auth is configured (no adapter or no " +
                "jwtSecret), so there is no caller to describe the tables to."
            );
        }
    }

    // With several databases, route subscriptions to the provider owning each
    // collection (the realtime counterpart of the data router). The single
    // WebSocket server is driven by this composite. Single-database setups use
    // the default provider unchanged.
    const effectiveRealtimeService: RealtimeProvider = Object.keys(realtimeServices).length > 1
        ? createRoutedRealtimeService({
            providers: realtimeServices,
            defaultKey: defaultDriverId,
            resolveKey: keyForCollectionPath
        })
        : defaultRealtimeService as RealtimeProvider;

    // ── Deep Health Check ─────────────────────────────────────────────────
    // The auth probe is only available when a driver bootstrapped auth — an
    // AuthAdapter or a deployment without auth leaves it undefined, and the
    // health check falls back to the database probe alone.
    const authSchemaCheck = authConfigResult?.schemaHealthCheck;
    const healthCheck = createHealthCheck(
        defaultDriver,
        authSchemaCheck ? () => authSchemaCheck.call(authConfigResult) : undefined,
        Object.values(realtimeServices)
    );

    /**
     * Every driver registry that runs table hooks. Each driver runs hooks from
     * its own registry, so hooks attached at runtime are handed to all of them.
     */
    const hookTargets = (): Array<{ setTableHooks(slug: string, hooks: TableHooks): boolean }> => {
        const targets: Array<{ setTableHooks(slug: string, hooks: TableHooks): boolean }> = [];
        for (const key of [DEFAULT_DRIVER_ID, ...driverRegistry.list()]) {
            const registry = hookRegistryOf(driverRegistry.get(key));
            if (registry && !targets.includes(registry)) {
                targets.push(registry);
            }
        }
        return targets;
    };

    const setTableHooks = (slug: string, hooks: TableHooks): void => {
        runtimeHookSlugs.add(slug);
        // Assignment, not a merge — attaching hooks REPLACES whatever the
        // table declared. That is the right semantics (the caller is taking
        // ownership, and the cloud relies on it) and a silent one: a
        // `beforeSave` on the table definition simply stops running, and a
        // guard that is gone looks exactly like a guard that passed. It has
        // already cost a duplicate-membership check in the control plane. So
        // the replacement is said out loud, naming what is being dropped and
        // the one call that keeps it.
        const previous = tableRegistry.table(slug)?.hooks;
        const replaced = previous
            ? Object.entries(previous)
                .filter(([name, value]) => typeof value === "function" && typeof Reflect.get(hooks, name) !== "function")
                .map(([name]) => name)
            : [];
        let attached = 0;
        // The drivers' copies: the hooks they run, native, on every door.
        for (const registry of hookTargets()) {
            if (registry.setTableHooks(slug, hooks)) attached++;
        }
        if (replaced.length > 0) {
            logger.warn(
                `[hooks] Attaching hooks to "${slug}" replaced ${replaced.map(n => `'${n}'`).join(", ")} ` +
                "declared on the table itself, which will no longer run. Hooks are assigned, not merged. " +
                "To keep the table's own, attach a hooks object that also calls them (`definition.config.hooks`)."
            );
        }
        // The table model's copy: what storage's read-hook check and every
        // other table-model reader see. The descriptor stays as compiled.
        if (tableRegistry.setHooks(slug, hooks)) attached++;
        if (attached === 0) {
            logger.warn(`[hooks] Table "${slug}" not found in any registry — hooks not attached.`);
        }
    };

    // ── Route groups ──────────────────────────────────────────────────────
    //
    // Everything above built routers; this is where they are put together into
    // the groups an application mounts. Each group is composed on request, over
    // the same handlers, so a caller can mount one in several places and cannot
    // add routes to the copy `mount()` and the in-process client use.

    /**
     * A group: this backend's services on every request first, then a fresh
     * router over `router`'s handlers.
     *
     * Each group also answers the impersonation and simulation headers itself,
     * so one mounted on its own (`backend.routes.storage()` at `/v2/storage`)
     * keeps the rule `mount()` installs on its base path. A group that does
     * not run requests as someone else refuses them; the data and functions
     * groups (`"honoured"`), whose auth middleware applies them, report what a
     * simulated request ran as. Without this a custom server's storage or
     * admin group answered `x-corabase-impersonate: <B>` as the administrator
     * who sent it, under B's label.
     */
    const group = (router?: Hono<HonoEnv>, identitySwap: "refused" | "honoured" = "refused"): Hono<HonoEnv> => {
        const composed = new Hono<HonoEnv>();
        composed.use("/*", provideServices);
        composed.use("/*", identitySwap === "honoured" ? reportSimulatedContext() : refuseUnhonouredImpersonation([]));
        return router ? composed.route("/", router) : composed;
    };

    const requireSurface = (surface: RuntimeSurface): void => {
        if (surfaces[surface]) return;
        throw new Error(
            `routes.${surface}(): this backend was created with \`surfaces: { ${surface}: false }\`, so it built ` +
            `no ${surface} routes. Create it with the ${surface} surface on to mount them.`
        );
    };

    /** The groups as they are built. `mountInto` and the public {@link routes} below compose from these. */
    const groups: CorabaseRoutes = {
        auth: () => {
            requireSurface("auth");
            const authGroup = group();
            // The caller's own keys and the scope catalogue first: the adapter's
            // auth router is mounted on the group's root and would otherwise
            // see these requests first.
            if (personalKeyRouter) authGroup.route("/keys", personalKeyRouter);
            authGroup.route("/scopes", scopeRouter);
            if (config.auth) authGroup.get("/config", authConfigLimiter, authConfigHandler);
            if (adapterAuthRouter) authGroup.route("/", adapterAuthRouter);
            return authGroup;
        },
        data: () => {
            requireSurface("data");
            return group(dataSurface, "honoured");
        },
        rpc: () => {
            requireSurface("data");
            if (!rpcSurface) throw new Error("routes.rpc(): this backend built no RPC routes.");
            return group(rpcSurface, "honoured");
        },
        storage: () => {
            requireSurface("storage");
            return group(storageSurface);
        },
        functions: () => {
            if (!functionsSurface) {
                throw new Error(
                    "routes.functions(): this backend serves no functions. Pass `functions` (or `functionsDir`) " +
                    "with the functions surface on, or `functionsUpstream` with it off to forward them."
                );
            }
            return group(functionsSurface, "honoured");
        },
        admin: () => {
            requireSurface("admin");
            const adminGroup = group();
            // Order is load-bearing here. Hono runs matching handlers in
            // registration order, and the auth adapter's admin router
            // authenticates everything under the group's root: the credentials
            // it does not know (`rk_` keys, `rpt_` platform tokens) are resolved
            // ahead of it, and the backup download link — which stands in for a
            // credential — is answered before it.
            if (apiKeyPreAuth) adminGroup.use("/*", apiKeyPreAuth);
            adminGroup.use("/*", platformTokenPreAuth);
            if (backupLinkRouter) adminGroup.route("/backups", backupLinkRouter);
            if (apiKeyRouter) adminGroup.route("/api-keys", apiKeyRouter);
            // Mounted ahead of `adapterAdminRouter` so `GET /roles` serves the
            // unified built-in + code + `corabase.roles` view rather than being
            // shadowed by `createAdminRolesRoute`'s read-only `GET /roles`.
            if (rolesSurface) adminGroup.route("/roles", rolesSurface);
            if (adapterAdminRouter) adminGroup.route("/", adapterAdminRouter);
            // `/schema/reload` is mounted on its own subpath so its admin gate
            // never runs ahead of `liveSchemaSurface`'s `/schema/*` routes.
            if (schemaReloadSurface) adminGroup.route("/schema/reload", schemaReloadSurface);
            if (liveSchemaSurface) adminGroup.route("/schema", liveSchemaSurface);
            if (dbAdminSurface) adminGroup.route("/db", dbAdminSurface);
            if (schemaEditorSurface) adminGroup.route("/schema-editor", schemaEditorSurface);
            if (uiConfigSurface) adminGroup.route("/ui-config", uiConfigSurface);
            if (storagePoliciesSurface) adminGroup.route("/storage/policies", storagePoliciesSurface);
            if (storageMaintenanceSurface) adminGroup.route("/storage", storageMaintenanceSurface);
            if (webhooksSurface) adminGroup.route("/webhooks", webhooksSurface);
            if (backupSurface) adminGroup.route("/backups", backupSurface);
            if (rlsAuditSurface) adminGroup.route("/rls-audit", rlsAuditSurface);
            if (rlsSimulatorSurface) adminGroup.route("/rls-simulator", rlsSimulatorSurface);
            // Ahead of `/sql`, whose `database:write` gate covers `/sql/*`:
            // a `database:read` caller lists snippets without reaching it.
            if (sqlSnippetsSurface) adminGroup.route("/sql/snippets", sqlSnippetsSurface);
            if (sqlExportSurface) adminGroup.route("/sql", sqlExportSurface);
            if (branchSurface) adminGroup.route("/branches", branchSurface);
            if (devMailSurface) adminGroup.route("/dev/emails", devMailSurface);
            if (logsSurface) adminGroup.route("/logs", logsSurface);
            return adminGroup;
        },
        cron: () => {
            requireSurface("cron");
            return group(cronSurface!);
        },
        meta: () => {
            requireSurface("meta");
            return group(metaSurface!);
        },
        schema: () => {
            requireSurface("meta");
            // The JSON error envelope of its own: mounted alone, on an
            // application without Corabase's root handler, a refusal
            // (401, 403, 404) must still answer as one.
            const schemaGroup = group(schemaTablesSurface!);
            schemaGroup.onError(errorHandler);
            return schemaGroup;
        },
        push: () => {
            if (!pushSurface) {
                throw new Error("routes.push(): this backend was created without `push`. Pass `push: true` to serve push subscriptions.");
            }
            return group(pushSurface);
        }
    };

    /**
     * The groups an application mounts one by one. Asking for one is serving:
     * what the build said is written, and the group's own warnings with it.
     */
    const servedGroup = (name: MountGroup) => (): Hono<HonoEnv> => {
        const router = groups[name]();
        announcements.serve();
        sayMountWarnings(new Set([name]));
        return router;
    };
    const routes: CorabaseRoutes = {
        auth: servedGroup("auth"),
        data: servedGroup("data"),
        rpc: servedGroup("rpc"),
        storage: servedGroup("storage"),
        functions: servedGroup("functions"),
        admin: servedGroup("admin"),
        cron: servedGroup("cron"),
        meta: servedGroup("meta"),
        schema: servedGroup("schema"),
        push: servedGroup("push")
    };

    /** The base path the application last mounted at — where the SDK's socket dials by default. */
    let mountedBasePath: string | undefined;

    /**
     * Mount everything onto `app` under `basePath`.
     *
     * The process-wide middleware first, then the groups. Their prefixes do not
     * overlap, so their order among themselves does not change what answers;
     * the order *inside* each group is the one that matters, and the groups
     * keep it. `announce` is off for the in-process app, which would otherwise
     * repeat every boot line.
     */
    const mountInto = (app: Hono<HonoEnv>, basePathOption: string | undefined, announce: boolean): void => {
        const basePath = basePathOption || "/api";

        if (announce) {
            // Serving: the build's lines first, as the boot has always opened,
            // then what the groups mounted below owe whoever mounts them.
            announcements.serve();
            const mounted = new Set<MountGroup>();
            if (surfaces.admin) mounted.add("admin");
            if (surfaces.cron && cronSurface) mounted.add("cron");
            if (surfaces.meta && metaSurface) mounted.add("meta");
            if (surfaces.meta && schemaTablesSurface) mounted.add("schema");
            sayMountWarnings(mounted);
        }

        // The JSON envelope, on the root app, before any middleware is added —
        // so that a throw *in* a middleware is caught too. It used to live on
        // the data and functions routers alone, so everything else (auth,
        // storage, admin, a project's own routes) answered Hono's default `500
        // Internal Server Error` as `text/plain`: no `code`, and a JSON parse
        // failure for any client that reads one. An app that already has its
        // own handler keeps it — see `installRootErrorHandler`.
        installRootErrorHandler(app);

        // The other half of it: a path under `basePath` that matches no route is
        // not a throw, so `onError` never sees it and it came back `404 Not
        // Found` as `text/plain` — the one shape no caller handles, on the 404 a
        // typo'd collection or function name produces.
        installUnmatchedApiEnvelope(app, basePath);

        // Request ID, compression, body limit, CSRF, the CORS warning, logging.
        // The in-process app is never reached by a browser, so it has no
        // origin policy to warn about.
        const middlewares = configureMiddlewares(app, basePath, isProduction, announce ? config : { ...config, corsHandled: true });

        // Before any route is mounted, so it runs ahead of all of them, and
        // after the request id and the request logger, so a refusal is logged
        // like any other: a request asking to act as another user is honoured
        // by the data and functions auth middlewares and refused everywhere
        // else, never answered as the administrator who sent it. See
        // `auth/impersonation.ts`.
        app.use(`${basePath}/*`, refuseUnhonouredImpersonation([`${basePath}/data`, `${basePath}/functions`, `${basePath}/rpc`]));
        // The other end of the RLS simulator — a simulated request's response
        // naming what it ran as — is installed by the data and functions
        // groups themselves (see `group`), so it holds wherever they are mounted.

        // Ahead of the admin group, whose auth adapter router authenticates
        // everything under `/admin`: this endpoint takes platform tokens and
        // nothing else, and answers before that router is reached.
        if (surfaces.admin) mountPlatformMcp(app, basePath, announce);
        // Ahead of the admin group too: it authenticates its own session.
        if (surfaces.admin) mountAdminAppsMcp(app, basePath, announce);
        if (surfaces.admin) app.route(`${basePath}/admin`, groups.admin());
        else if (!announce) mountInProcessAdmin(app, basePath);
        if (surfaces.auth) app.route(`${basePath}/auth`, groups.auth());

        // ── JWKS ─────────────────────────────────────────────────────────
        // At the root, not under `basePath`: `/.well-known/` is where verifiers
        // look. Mounted whenever this backend mints its own tokens, and
        // answering an empty key set when none are asymmetric — "this issuer
        // publishes no public keys" is a fact a verifier can act on, where a
        // 404 is indistinguishable from a wrong URL. Gated with the auth
        // surface: a process that does not issue tokens has no key set to
        // publish, and serving an empty one from a functions-only replica would
        // tell a verifier the issuer has no public keys.
        if (jwt.isConfigured() && surfaces.auth) {
            app.route("/.well-known", createJwksRoutes(jwt));
            if (announce && jwt.hasAsymmetricSigningKey()) {
                logger.info("Access tokens are signed asymmetrically; public keys at /.well-known/jwks.json");
            }
        }

        mountMcp(app, basePath, announce);

        // `/api/schema-editor` is the shipped path and stays reachable, with a
        // `Deprecation` header, until a major. The same handlers as the
        // canonical `/admin/schema-editor`, so the two cannot drift.
        if (schemaEditorSurface) {
            app.route(`${basePath}/schema-editor`, deprecatedAlias(schemaEditorSurface, `${basePath}/admin/schema-editor`));
        }

        if (surfaces.storage) {
            app.route(`${basePath}/storage`, groups.storage());
            if (storageCarriesUploadLimit) {
                // Only the upload route. Every other path under `/storage` stays
                // on the global limit, TUS included: `PATCH /tus/:id` reads its
                // chunk into memory, and the global limit is the only cap on one
                // chunk.
                middlewares.exemptFromBodyLimit(`${basePath}/storage${STORAGE_UPLOAD_PATH}`);
            } else if (announce) {
                logger.info("Storage not configured — /storage/sources lists none, every other /storage route returns 501 STORAGE_NOT_CONFIGURED");
            }
        }

        if (surfaces.data) {
            app.route(`${basePath}/data`, groups.data());
            app.route(`${basePath}/rpc`, groups.rpc());
            if (announce && tableRegistry.list().length === 0) {
                logger.info("No tables to serve — /data returns 404 NO_TABLES");
            }
            // ── OpenAPI / Swagger ─────────────────────────────────────────
            // Follows the data surface: the document describes the collection
            // routes, so a process that does not serve them would publish a
            // spec for URLs it 404s.
            mountOpenApiDocs(app, basePath, {
                enableSwagger: config.enableSwagger,
                audience: docsAudience,
                serverTables: () => serverSlugs.flatMap(slug => tableRegistry.get(slug) ?? []),
                requireAuth: resolveRequireAuth(config.auth),
                adminGate: adminGate("schema:read"),
                generate: openApiGenerator,
                announce,
                unprotectedTables: () => unprotectedTables,
                revision: () => tableRegistry.revision
            });
        }

        // `announce` is off for the in-process app alone, which carries the
        // forwarder whatever the process serves on its port.
        if (functionsSurface && (!announce || !forwardsFunctionsOnlyInProcess)) {
            app.route(`${basePath}/functions`, groups.functions());
            if (announce) logger.debug("Function routes mounted", { path: `${basePath}/functions` });
        }

        if (surfaces.cron && cronSurface) {
            app.route(`${basePath}/admin/cron`, groups.cron());
            app.route(`${basePath}/cron`, deprecatedAlias(cronSurface, `${basePath}/admin/cron`));
        }

        if (logsSurface) {
            app.route(`${basePath}/logs`, deprecatedAlias(logsSurface, `${basePath}/admin/logs`));
        }

        if (surfaces.meta && metaSurface) app.route(`${basePath}/meta`, groups.meta());
        if (surfaces.meta && schemaTablesSurface) app.route(`${basePath}/schema`, groups.schema());

        // With the data surface: a browser subscribes where it reads data.
        if (pushSurface && surfaces.data) app.route(`${basePath}/push`, groups.push());

        if (announce) logger.debug("Corabase backend mounted", { basePath });
    };

    // What `corabase.admin` and `corabase.cron` reach in-process on a role that
    // serves no admin surface — a `worker`, where a cron job runs. The account
    // administration the auth adapter answers (users, roles, password resets)
    // and the cron controls, nothing else: those are built from this backend's
    // own configuration and load no user code, where the rest of the admin
    // group (backups, the schema editor, logs, SQL export, …) is built only
    // where it is served. A path outside them answers the named refusal below.
    // Only the service key this backend minted reaches them: nothing mounts
    // this on a port.
    const mountInProcessAdmin = (app: Hono<HonoEnv>, basePath: string): void => {
        if (adapterAdminRouter) {
            const adminGroup = group();
            adminGroup.route("/", adapterAdminRouter);
            app.route(`${basePath}/admin`, adminGroup);
        }
        if (cronSurface && !surfaces.cron) app.route(`${basePath}/admin/cron`, group(cronSurface));
    };

    // The app the in-process client and `fetch` dispatch into: everything,
    // laid out at `IN_PROCESS_BASE_PATH`, built on first use — a backend whose
    // control plane is never called in-process never builds it.
    let inProcess: Hono<HonoEnv> | undefined;
    const inProcessApp = (): Hono<HonoEnv> => {
        if (!inProcess) {
            inProcess = new Hono<HonoEnv>();
            mountInto(inProcess, IN_PROCESS_BASE_PATH, false);
            refuseSurfacesOffByName(inProcess);
        }
        return inProcess;
    };

    // What `backend.corabase.functions`, `.auth` and `.admin` reach on a process
    // whose role turned their surface off — a `worker` turns off every one.
    // There is no route to dispatch into, and the generic envelope ("No route
    // for POST /api/functions/send-digest on this backend.") named no surface,
    // no role and nothing to do: a cron job moved to a worker, as
    // docs/deployment/split-processes.md suggests, failed with it every night.
    // Same status and code; the message says which surface and what instead.
    const refuseSurfacesOffByName = (app: Hono<HonoEnv>): void => {
        const elsewhere = "Call it over HTTP on a process that serves it, or run this code on one.";
        const off: Array<{ path: string; surface: RuntimeSurface; consequence: string; roles: string; remedy: string }> = [];
        if (!functionsSurface) {
            off.push({
                path: "functions", surface: "functions", roles: "CORABASE_ROLE=worker and CORABASE_ROLE=api",
                consequence: "corabase.functions has nothing to call in this process",
                remedy: "Set CORABASE_FUNCTIONS_UPSTREAM to the functions process's URL on this process to forward " +
                    "these calls there, or call the function over HTTP on a process that serves it."
            });
        }
        if (!surfaces.auth) {
            off.push({
                path: "auth", surface: "auth", roles: "CORABASE_ROLE=worker and CORABASE_ROLE=functions",
                // Every `corabase.auth` call is a person's sign-in flow, behind the
                // rate limits and bot protection meant for public traffic; the
                // server's own account work is `corabase.admin`, which answers here.
                consequence: "corabase.auth has nothing to call in this process",
                remedy: `For account administration from server code use corabase.admin, which works here. ${elsewhere}`
            });
        }
        if (!surfaces.admin) {
            off.push({
                path: "admin", surface: "admin", roles: "CORABASE_ROLE=worker and CORABASE_ROLE=functions",
                consequence: adapterAdminRouter || cronSurface
                    ? "this process carries only the user and role administration (corabase.admin) and the cron controls (corabase.cron) in-process, and this is neither"
                    : "corabase.admin and corabase.cron have nothing to call in this process",
                remedy: elsewhere
            });
        }
        for (const { path, surface, consequence, roles, remedy } of off) {
            app.all(`${IN_PROCESS_BASE_PATH}/${path}/*`, (c) => errorHandler(new ApiError(
                404,
                "NOT_FOUND",
                `No route for ${c.req.method} ${c.req.path} on this backend: its ${surface} surface is off ` +
                `(${roles} turn it off), so ${consequence}. ${remedy}`,
                undefined,
                true
            ), c));
        }
    };

    // ── Realtime ──────────────────────────────────────────────────────────
    let realtimeAttached = false;
    const attachRealtime = async (server: Server, attachOptions: AttachRealtimeOptions = {}): Promise<void> => {
        // The websocket server is attached to the HTTP server rather than
        // mounted on a path, which is why it went on answering for roles that
        // mount no surfaces at all. A `worker` serves no HTTP a client can reach
        // and a `functions` process has no subscribers; upgrading a connection
        // for either is a listener nobody asked for on a port nobody routes to.
        // Attaching is serving, whether or not there is a socket to attach.
        announcements.serve();
        if (!surfaces.realtime || !defaultBootstrapper.initializeWebsockets || !effectiveRealtimeService) return;
        if (realtimeAttached) {
            throw new Error("attachRealtime(): this backend's websocket is already attached to a server.");
        }
        realtimeAttached = true;
        // The adapter as this backend sees it, in the place of the caller's
        // instance: the socket reads the service key off its auth config.
        const socketAuthConfig = config.auth && isAuthAdapter(config.auth) ? authAdapter : config.auth;
        await defaultBootstrapper.initializeWebsockets(server, effectiveRealtimeService, defaultDriver, socketAuthConfig, authAdapter, {
            // The socket is another door into the rows the data router serves,
            // and not under `${basePath}/*` where that router's body limit and
            // rate limiter are registered: it carries both itself — the same
            // body limit, and the same buckets in the same store, so a
            // person's frames and requests spend one allowance.
            maxPayload: config.maxBodySize,
            dataRateLimit: rateLimitConfig ? createDataRateLimitCheck(rateLimitConfig) : undefined,
            // An API key authenticates the socket as it does a request.
            resolveApiKey: apiKeyStore ? (token: string) => resolveApiKey(apiKeyStore, token, access) : undefined,
            // A session token, verified with this backend's keys, and the
            // roles it holds read from this backend's access model — for a
            // socket with no auth adapter to ask.
            verifyAccessToken: (token: string) => jwt.isConfigured() ? jwt.verifyAccessToken(token) : Promise.resolve(null),
            accessModel: access.model,
            // Its own path, so it shares the server with the application's
            // websockets instead of claiming every upgrade on it.
            path: attachOptions.path ?? realtimeSocketPath(mountedBasePath),
            // Every connection and frame in this backend's scope, as `group()`
            // puts every request: a hook a frame reaches sees this backend as
            // `corabase`, not the process default.
            runInScope: runInOwnScope
        });
    };

    // ── Timers ────────────────────────────────────────────────────────────
    let started = false;
    // Kept for the shutdown: the sampler's interval writes to the pool.
    let stopMetricsSampler: (() => void) | undefined;
    let authTokenSweep: { stop(): Promise<void> | void } | undefined;
    let historyRetentionSweep: { stop(): Promise<void> | void } | undefined;
    let stopSchemaChangeListener: (() => Promise<void>) | undefined;
    let schemaChangeListenPending: Promise<void> | undefined;
    let schemaChangeDebounce: ReturnType<typeof setTimeout> | undefined;
    let shuttingDown = false;

    const start = (): void => {
        // A process that only runs timers — a `worker` — serves too.
        announcements.serve();
        if (started) return;
        started = true;
        // Inside this backend's scope, so every timer started below — the cron
        // ticks, the job workers' polls, the sweeps — runs its callbacks with
        // this backend as `corabase`.
        runInBackendScope(ownScope, startTimers);
    };

    const startTimers = (): void => {
        // Whether the configured mail server answers — a warning now rather
        // than at the first password reset. A connection, so it waits for
        // `start()`: a script that only builds a backend should not open one.
        if (emailService?.isConfigured() && typeof emailService.verifyConnection === "function") {
            emailService.verifyConnection().then((success) => {
                if (!success) {
                    logger.warn("Warning: SMTP connection verification failed. Email delivery may fail.");
                } else {
                    logger.debug("SMTP connection verified successfully.");
                }
            }).catch((err) => {
                logger.warn("Warning: SMTP connection verification failed. Email delivery may fail.", { error: err });
            });
        }

        if (cronScheduler && (cronJobsToSchedule > 0 || schedulerRunsDbJobs)) {
            cronScheduler.start();
            logger.info("Cron jobs scheduled", { count: cronScheduler.listJobs().length });
        }

        if (metricsHistory) {
            try {
                stopMetricsSampler = metricsHistory.start();
            } catch (err) {
                // A backend that serves is worth more than one that charts.
                logger.warn("[metrics] history sampling did not start; the runtime is otherwise unaffected.", { err });
            }
        }

        if (jobQueue && ownership.jobWorkers) {
            jobQueue.start();
            logger.info("Job queue started", { tasks: Object.keys(jobsOptions?.tasks ?? {}).length });
        }

        // ── Scheduled RLS audit ───────────────────────────────────────────
        // Owned rather than served: `surfaces.admin` decides whether the
        // *result* is readable over HTTP, `ownership.rlsAudit` whether this
        // process is the one that runs the scan. A process that serves the
        // surface without owning the scan reports "not run here", which is the
        // truth.
        if (config.rlsAudit?.enabled && ownership.rlsAudit) {
            rlsAudit = createRlsAudit(config.rlsAudit);
            rlsAudit.start();
        }

        // ── Expired auth tokens ───────────────────────────────────────────
        // Housekeeping with a timer, so it runs where the timers do: once an
        // hour, on one instance of the fleet, claimed as a cron slot is.
        authTokenSweep = startExpiredTokenSweep({
            authRepo: adminIdentityRepo,
            driver: defaultDriver,
            ownsTimers: ownership.cronScheduler,
            persistClaims: config.cronPersistence !== false,
            provision: provision.database
        });

        // ── History retention ─────────────────────────────────────────────
        // The same kind of housekeeping: entries past `retention` deleted once
        // an hour, fleet-wide, so a row nobody writes again does not keep its
        // history for good. The inline prune after each write still caps a
        // busy row.
        historyRetentionSweep = startHistoryRetentionSweep({
            historyService: historyConfigResult?.historyService,
            driver: defaultDriver,
            ownsTimers: ownership.cronScheduler,
            persistClaims: config.cronPersistence !== false,
            provision: provision.database
        });

        // ── Cross-replica live catalog & DDL reload (PostgreSQL LISTEN/NOTIFY) ─
        // Subscribe to `cora_schema_changed` so DDL (in introspected mode)
        // and catalog mutations (storage policies, webhooks, roles, DB crons)
        // propagate across peer replicas without restarting.
        // Best-effort: silently skipped on embedded PGlite or pooled-only URLs.
        //
        // Only for a process that answers from what the reload refreshes: a
        // surface that reads the tables or the catalog, or the scheduler that
        // runs the database's cron jobs. A functions-only process has neither,
        // and the listener is a dedicated connection outside the pool, one per
        // replica.
        const readsLiveCatalog = surfaces.auth || surfaces.data || surfaces.storage || surfaces.admin
            || surfaces.cron || surfaces.meta || surfaces.realtime || surfaces.mcp
            || (cronJobsStore !== undefined && ownership.cronScheduler);
        if (readsLiveCatalog && baasCatalogReady && defaultSqlAdmin?.listen) {
            const scheduleReload = () => {
                if (shuttingDown) return;
                if (schemaChangeDebounce) clearTimeout(schemaChangeDebounce);
                schemaChangeDebounce = setTimeout(() => {
                    schemaChangeDebounce = undefined;
                    if (shuttingDown) return;
                    const task = introspectCollections ? reloadSchema() : reloadCatalogStores();
                    void task.catch((err) => {
                        if (shuttingDown) return;
                        logger.warn("[baas] Auto reload failed after LISTEN notification", {
                            error: err instanceof Error ? err.message : String(err)
                        });
                    });
                }, 150);
            };
            schemaChangeListenPending = defaultSqlAdmin.listen(SCHEMA_CHANGE_CHANNEL, () => {
                scheduleReload();
            }, {
                onReconnect: () => {
                    scheduleReload();
                }
            }).then(async (stop) => {
                if (shuttingDown) {
                    await stop().catch(() => undefined);
                    return;
                }
                stopSchemaChangeListener = stop;
                logger.debug(`[baas] Listening on PostgreSQL channel "${SCHEMA_CHANGE_CHANNEL}" for live DDL reloads`);
            }).catch((err: unknown) => {
                logger.debug(`[baas] Live DDL LISTEN skipped (${err instanceof Error ? err.message : String(err)})`);
            }).finally(() => {
                schemaChangeListenPending = undefined;
            });
        }
    };

    // ── Graceful Shutdown ─────────────────────────────────────────────────
    // Assembled when called, so it stops what `start()` actually started.
    //
    // As this backend: one that never served says nothing at info as it goes.
    const shutdown = (timeoutMs?: number, shutdownOptions: { server?: Server } = {}): Promise<void> =>
        announcements.run(async () => {
            shuttingDown = true;
            if (schemaChangeDebounce) {
                clearTimeout(schemaChangeDebounce);
                schemaChangeDebounce = undefined;
            }
            if (schemaChangeListenPending) {
                await schemaChangeListenPending.catch(() => undefined);
            }
            if (stopSchemaChangeListener) {
                const stop = stopSchemaChangeListener;
                stopSchemaChangeListener = undefined;
                await stop().catch(() => undefined);
            }
            await createShutdown({
                server: shutdownOptions.server,
                cronScheduler,
                jobQueue,
                rlsAudit,
                authTokenSweep,
                historyRetentionSweep,
                stopMetricsSampler,
                ownedRateLimitStore: config.rateLimit?.store ? undefined : sharedRateLimitStore,
                realtimeServices,
                closeLongLivedResponses: () => longLivedResponses.abort(),
                emailService
            })(timeoutMs);
        });

    logger.debug("Corabase Backend Initialized");

    return {
        corabase: serverSingleton,
        rebase: serverSingleton,
        services,
        // The verdict the routes reach: the same adapter, the same key store.
        verifyCredential: (token: string) => verifyCredentialAgainst(services, token),
        driverRegistry,
        driver: defaultDriver,
        realtimeServices,
        realtimeService: effectiveRealtimeService,
        auth: authConfigResult,
        history: historyConfigResult,
        metricsHistory,
        storageRegistry,
        storageController,
        cronScheduler,
        jobQueue,
        routes,
        // As this backend, for the same reason as the in-process client.
        fetch: async (request: Request) => await announcements.run(() => inProcessApp().fetch(request)),
        mount: (app: Hono<HonoEnv>, mountOptions: BackendMountOptions = {}) => {
            mountInto(app, mountOptions.basePath, true);
            mountedBasePath = mountOptions.basePath || "/api";
        },
        attachRealtime,
        start,
        reloadSchema,
        setTableHooks,
        getTableDescriptors: () => tableRegistry.list(),
        getTableDescriptor: (slug: string) => tableRegistry.get(slug),
        healthCheck,
        shutdown
    };
}

/** The path under `/storage` that carries its own body limit — the upload. */
const STORAGE_UPLOAD_PATH = "/upload";

/**
 * Where the SDK's socket dials for an API mounted at `basePath`.
 *
 * The client sends HTTP to `${baseUrl}/api` and opens the socket at `baseUrl`
 * itself, so the socket's path is the base path without its trailing `/api`:
 * `/api` → `/`, `/x/api` → `/x`. Any other base path gives `/`, the default an
 * SDK configured with that path as its `apiPath` dials.
 */
export function realtimeSocketPath(basePath: string | undefined): string {
    if (!basePath) return "/";
    const trimmed = basePath.replace(/\/+$/, "");
    if (!trimmed.endsWith("/api")) return "/";
    return trimmed.slice(0, -"/api".length) || "/";
}

/**
 * The MCP App views: the generic ones `@corabase/mcp-apps` builds, or the
 * project's own view where its admin build made one (`withProjectView`).
 * Imported on the first `/mcp` request that needs them — any client's first
 * `initialize` or `tools/list` — not at boot: the HTML is large, and a
 * backend no MCP client calls never loads it.
 */
/** The `mcp.skills` folder as the MCP endpoint reads it, resolved against the working directory. */
function mcpSkillsFrom(folder: string | undefined): McpSkillsSource | undefined {
    if (folder === undefined) return undefined;
    const root = nodePath.resolve(process.cwd(), folder);
    return async () => nodeSkillFiles(root);
}

async function loadMcpApps(): Promise<readonly McpAppResource[]> {
    const { MCP_APPS } = await import("@corabase/mcp-apps");
    const candidates = [
        ...(process.env.CORABASE_MCP_VIEW ? [process.env.CORABASE_MCP_VIEW] : []),
        ...servedFrontendPaths().flatMap(frontend => [
            nodePath.join(frontend, PROJECT_VIEW_FILE),
            nodePath.join(frontend, LEGACY_PROJECT_VIEW_FILE)
        ])
    ];
    return withProjectView(MCP_APPS, candidates, file => {
        try {
            return readFileSync(file, "utf8");
        } catch {
            return undefined;
        }
    });
}

/**
 * show_app's compiler, from the same module, on the first app: it holds an
 * app to the modules and names every view serves (`MCP_APP_MODULES`).
 */
async function loadAppCompiler(): Promise<McpAppCompiler> {
    const { compileApp } = await import("@corabase/mcp-apps");
    return source => compileApp(source, MCP_APP_MODULES);
}

/**
 * Whether an edit changed a table the data source `source` stores: one added,
 * removed or changed among the tables whose `database` names it.
 */
function storedTablesChanged(before: readonly CompiledTable[], after: readonly CompiledTable[], source: string): boolean {
    const stored = (tables: readonly CompiledTable[]) => JSON.stringify(
        tables.map(table => table.descriptor).filter(descriptor => (descriptor.database ?? DEFAULT_DRIVER_ID) === source));
    return stored(before) !== stored(after);
}

/** The collection registry a driver carries, if it has one: not part of `DataDriver`, so found by looking. */
function hookRegistryOf(driver: unknown): { setTableHooks(slug: string, hooks: TableHooks): boolean } | undefined {
    if (typeof driver !== "object" || driver === null || !("registry" in driver)) return undefined;
    const registry = driver.registry;
    return typeof registry === "object" && registry !== null && takesTableHooks(registry) ? registry : undefined;
}

function takesTableHooks(value: object): value is { setTableHooks(slug: string, hooks: TableHooks): boolean } {
    return "setTableHooks" in value && typeof value.setTableHooks === "function";
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseRoutes` in 0.39. */
export type { CorabaseRoutes as RebaseRoutes };
/** @deprecated Renamed to `CorabaseBackend` in 0.39. */
export type { CorabaseBackend as RebaseBackend };
/** @deprecated Renamed to `createCorabaseBackend` in 0.39. */
export { createCorabaseBackend as createRebaseBackend };
