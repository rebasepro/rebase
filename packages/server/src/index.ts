/**
 * @corabase/server
 *
 * Database-Agnostic Backend Core for Corabase.
 * This package provides the core backend services, generic driver routing,
 * and API layers. Database implementations (e.g., PostgreSQL) are provided
 * by specialized driver packages like `@corabase/server-postgres`.
 */
// First: REBASE_* → CORABASE_* before any module reads a variable at import time.
import "./legacy-env";
export { aliasLegacyEnvironment, legacyEnvironmentConflicts, LEGACY_ENV_PREFIX, ENV_PREFIX } from "./legacy-env";

// =============================================================================
// Core Initialization
// =============================================================================
// The one-call boot, and the public steps it is made of: `createCorabaseBackend`
// builds a backend that has mounted and started nothing; its `routes`, `mount`,
// `attachRealtime`, `start` and `shutdown` are the rest.
export { initializeCorabaseBackend, initializeRebaseBackend } from "./init";
export {
    createCorabaseBackend, createRebaseBackend,
    isDatabaseAdapter,
    realtimeSocketPath
} from "./backend/create-backend";
export type {
    AttachRealtimeOptions,
    BackendMountOptions,
    CorabaseBackend, RebaseBackend,
    CorabaseRoutes, RebaseRoutes
} from "./backend/create-backend";
// A backend's own state — its JWT keys, access model, API-key store, rate
// limiters — as one value (`backend.services`), and the process default the
// module-level API (`corabase`, `verifyCredential`, `getAccessModel`, …)
// answers for: `initializeCorabaseBackend` installs its backend there, and
// `setDefaultBackend` installs one built by hand.
export { setDefaultBackend } from "./backend/default-backend";
export type { BackendServices } from "./backend/services";
export { createJwtService } from "./auth/jwt";
export type { JwtService, JwtConfig } from "./auth/jwt";
export type { AccessControl } from "./auth/access";
export type { AuthLimiters } from "./auth/rate-limiter";
export { isAuthAdapter } from "./auth/require-auth";
// The single answer to "does this server require an authenticated caller?".
// Exported because the drivers' realtime sockets are the other enforcement
// point, and while they computed it themselves they computed it differently —
// open where this is closed. See `auth/require-auth.ts`.
export { resolveRequireAuth } from "./auth/require-auth";
export type {
    CorabaseBackendConfig, RebaseBackendConfig,
    CorabaseBackendInstance, RebaseBackendInstance
} from "./init";
export type {
    CorabaseBackendOptions, RebaseBackendOptions,
    ProvisionOptions,
    CorabaseAuthConfig, RebaseAuthConfig,
    LiveSchemaConfig,
    // The type of the `baas` option, exported for the same reason
    // CorabaseAuthConfig is: a backend author cannot name the shape otherwise.
    BaasOptions,
    SchemaTablesOptions
} from "./backend/options";

// The Database and Tables views' API (`/api/admin/db`), for a backend that
// mounts it itself: on an `admin` of its choosing (a read-only connection, say)
// and behind its own gate. The server mounts them only once it could create the
// rebase.* catalog, which a database another tool owns may not allow.
export {
    createDbAdminRoutes,
    createDbInsightsRoutes,
    createDbCatalogRoutes
} from "./baas";
export type {
    DbAdminRoutesOptions,
    DbInsightsRoutesOptions,
    DbCatalogRoutesOptions
} from "./baas";

// =============================================================================
// Server-side singleton (import { corabase } from "@corabase/server")
// =============================================================================
export { corabase, rebase, _setCorabaseMock, _setRebaseMock, _resetCorabaseMock, _resetRebaseMock } from "./singleton";

// Collection callbacks are plain functions: one combines sets of them, the
// other builds the `context` one is called with, so a hook can be run from a
// test or a script without booting a driver.
export { createCallContext } from "@corabase/common";

// What a schema file imports: the table builders, `policy` and the authoring
// types — also served alone, loading no server code, as `@corabase/server/schema`.
export * from "./schema/index";

// The single definition of "the tables": boot, the stock runtime, `cora db
// generate`, the doctor and SDK generation all read backend/schema through
// this, so what is served and what is protected can never drift apart.
export {
    loadBackendSchema,
    compileLoadedSchema,
    compileSchemaDefs,
    SchemaLoadError,
    isSchemaLoadError,
    type LoadedSchema,
    type LoadBackendSchemaOptions,
    type SchemaModuleImporter,
    type CompiledSchema
} from "./schema/load-schema";

// The descriptors' registry and the boot-time resolution of what a backend
// serves, for code that builds a backend's parts by hand.
export { TableRegistry } from "./schema/table-registry";
export { resolveDeclaredTables, type DeclaredTables } from "./schema/declared-tables";

// =============================================================================
// DB Abstractions (for database driver implementations)
// =============================================================================
export * from "./db/interfaces";
// The shape a driver publishes for the write transaction it opened; the job
// store and the webhook dispatcher read it. A type only: the driver writes the
// slot directly (see the file), so no version of either package can fail to
// link against the other.
export type { AmbientTransaction } from "./db/ambient-transaction";

// =============================================================================
// Auth — curated public surface (NOT `export *`).
//
// `./auth` (auth/index.ts) intentionally exports its internal plumbing so
// server's own init/wiring can consume it: token generation & JWT config,
// password/token crypto, route mounters (`createAuthRoutes`, `mountMagicLink…`),
// rate limiters, and the low-level middleware factories. None of that is a
// backend-author API and none of it has external consumers, so it must not be
// republished at the package root. Below is the deliberate public list —
// driver-contract interfaces, custom-auth adapters, OAuth providers, route
// guards, password helpers, auth hooks, and API-key types. Add here on purpose.
// =============================================================================
// Driver contract: repositories + auth data types (implemented by the
// server-postgres driver).
export * from "./auth/interfaces";
export {
    // Route guards for custom functions/routes
    requireAuth,
    requireAdmin,
    optionalAuth,
    queryTokenAuth,
    fileTokenAuth,
    extractUserFromToken,
    // Password helpers (custom user creation / admin password reset)
    hashPassword,
    verifyPassword,
    validatePasswordStrength,
    generateSecurePassword,
    // Auth customization hooks
    resolveAuthHooks,
    // Pluggable auth adapters
    createBuiltinAuthAdapter,
    createCustomAuthAdapter,
    // Social login providers
    createGoogleProvider,
    createLinkedinProvider,
    createGitHubProvider,
    createMicrosoftProvider,
    createAppleProvider,
    createFacebookProvider,
    createTwitterProvider,
    createDiscordProvider,
    createGitLabProvider,
    createBitbucketProvider,
    createSlackProvider,
    createSpotifyProvider,
    // Shared OAuth machinery, for custom providers passed via `auth.providers`
    oauthCodeFlowSchema,
    pkceTokenParams,
    providerVerifiedEmail,
    verifyOidcIdToken,
    tryVerifyOidcIdToken,
    // API keys and scopes
    isApiKeyToken,
    validateApiKey,
    httpMethodToOperation,
    requireScope,
    hasScope,
    callerScopes,
    // Constant-time compare for static secrets — drivers checking a service key
    // must not fall back to ===.
    safeCompare,
    // The public keys that verify this issuer's access tokens, and the route
    // that serves them. Exported because a custom server builds its own Hono
    // app, and would otherwise have no way to publish a JWKS.
    getJwks,
    hasAsymmetricSigningKey,
    createJwksRoutes,
    // Exported because the documented fix for the dual-package hazard requires
    // it. Under pnpm with `--preserve-symlinks`, Node can resolve two module
    // instances of this package: the one `initializeCorabaseBackend` configures
    // and the one the request path reads, which surfaces as
    // "JWT secret not configured. Call configureJwt() first" on a backend that
    // plainly did configure it. `corabase-backend-postgres`'s SKILL.md tells you
    // to call `configureJwt` yourself before init — sound advice that could not
    // be followed, because the symbol was internal.
    configureJwt,
    // The same, for the access model: a server wired by hand — or a test that
    // drives a credential through `verifyCredential` without booting — installs
    // the app's roles and scopes the way `initializeCorabaseBackend` does.
    configureAccess,
    accessModelFromAuthTable
} from "./auth";
export type {
    // Named by `CorabaseAuthConfig.signingKeys`, so it has to be nameable.
    JwtSigningKeyConfig,
    JwtSigningAlgorithm,
    PublicJwk,
    AccessTokenPayload,
    PasswordValidationResult,
    AuthHooks,
    AuthMethod,
    ResolvedAuthHooks,
    BuiltinAuthAdapterConfig,
    GoogleProviderConfig,
    AuthMiddlewareOptions,
    AuthResult,
    ApiKey,
    ApiKeyKind,
    ApiKeyMasked,
    ApiKeyWithSecret,
    CreateApiKeyRequest,
    CreatePersonalKeyRequest,
    UpdateApiKeyRequest,
    ApiKeyStore,
    DataOperation
} from "./auth";
// The other request boundaries — the realtime socket and `/mcp` — resolve keys
// and person scopes with the same functions the HTTP middlewares use.
export { resolveApiKey, getAccessModel } from "./auth";
// The realtime socket runs a session as another user by the same decision the
// data API takes for `x-corabase-impersonate`.
export { decideImpersonation, refuseUnhonouredImpersonation } from "./auth/impersonation";
// For a server that composes its own routes: the guard every group carries.
export { reportSimulatedContext } from "./auth/simulation";
export type { ImpersonationCredential, ImpersonationDecision, ImpersonationRequest, ImpersonationUserResolver } from "./auth/impersonation";
// For an app's own socket or tunnel: a session token or an API key, as one
// identity with scopes.
export { verifyCredential } from "./auth/verify-credential";
export type { VerifiedCredential } from "./auth/verify-credential";
export type { ApiKeyIdentity, ApiKeyRefusal } from "./auth/api-keys";

// For a backend that serves its own tools on `/mcp` (the `mcp` option): the
// tool shape, the error a tool refuses with, and the data vocabulary to
// extend or replace.
export { McpToolError } from "./mcp/mcp-tools";
export type { McpToolDefinition, McpToolContext, McpCaller, McpToolAnnotations } from "./mcp/mcp-tools";
// What a tool context's `storage` holds: the storage tools' sources and rule.
export type { McpStorageAccess } from "./mcp/storage-tools";
// For a server that relays the view tools to an app's own `/mcp` (the hosted
// connector): the view they open, which they are, their arguments, and what
// show_app teaches about the code it runs — so the two never disagree.
export {
    MCP_APP_URI,
    MCP_VIEW_TOOLS,
    mcpViewToolInputSchema,
    SHOW_APP_CODE_GUIDE,
    SHOW_APP_ESSENTIALS,
    SHOW_APP_GUIDE_TOOL,
    showAppArtifactGuide
} from "./mcp/mcp-tools";
export type { McpViewToolName } from "./mcp/mcp-tools";
// The view's advertised address carries its document's version, so a host
// that caches per URI fetches a new build: the address of a document, and the
// base address any version of it names.
export { versionedMcpAppUri, mcpAppBaseUri } from "./mcp/mcp-apps";
export { DATA_SCOPE_VOCABULARY } from "./mcp/oauth-metadata";
export type { McpScopeVocabulary } from "./mcp/oauth-metadata";

// =============================================================================
// API Layer — public types + error surface only. The `RestApiGenerator`
// route builder (`./api/rest`) is internal framework wiring, not re-exported.
// =============================================================================
export * from "./api/types";
export * from "./api/errors";
// The one exception to "route builder stays internal": the sockets in the
// driver packages are the other request boundary, and this is the rule they
// have to apply to be that boundary rather than a way around it.
export { assertWriteRequestValid } from "./api/rest/write-validation";
// Its read-side twin: a filter, sort or projection over a field the caller may
// not read is refused at the socket for the reason it is refused at `GET` — it
// reads the withheld value one predicate at a time.
export { assertQueryFieldsReadable } from "./api/rest/field-access-query";
// And the scope twin of both: a narrowed credential's `data:*` scopes held
// against every table a request reaches through a relation, on the socket as
// on REST.
export { assertRelationReadScopes, assertRelationWriteScopes, tablesReachedByRead, tablesReachedByWrite, type RelationReach, type RelationReadRequest, type RelationWriteReach } from "./api/rest/relation-scopes";
// Same exception, same reason: a field operation arrives on the socket exactly
// as it arrives on `PATCH`, and the driver that compiles it to SQL needs the
// one definition of what the operators are rather than a second copy.
export {
    FIELD_OPERATORS,
    assertFieldOpsValid,
    assertNoFieldOpsOnCreate,
    hasFieldOps,
    looksLikeFieldOp,
    parseFieldOp,
    splitFieldOps
} from "./api/rest/field-ops";
export type { FieldOperator, ParsedFieldOp } from "./api/rest/field-ops";
// `$ref` resolution runs inside the driver's transaction, because that is the
// only place the rows earlier operations wrote exist.
export { BATCH_REF_KEY, resolveBatchRefs } from "./api/rest/batch";
export { declaredUniqueTargets, resolveConflictTarget } from "./api/rest/conflict-target";
// A write through a parent sets the parent's relation, or the parent's key on
// the child, which is not in the body the checks above read. The socket takes
// nested paths too, and asks the question REST's nested routes ask.
export { assertNestedWriteAllowed } from "./api/rest/nested-write-access";
export type { NestedWriteHop, NestedWriteKind } from "./api/rest/nested-write-access";
// A create on the auth table is a user creation, whichever door it comes
// through; the socket creates users through the same two steps REST does.
export { assertNoUserUpsert, assertUserCreationBodyValid, createUserThroughAuthTable, isAuthTable } from "./api/rest/auth-table-writes";
export { builtInTableClash, builtInTableClashMessage } from "./schema/built-in-tables";
// The seam between what the REST layer decides (the table's descriptor) and
// what the data driver is handed (its lowered collection), until slice B-R7.
export type { RestTables, ServedTable, TableLookup } from "./api/rest/served-table";
export { ETAG_HEADER, IF_MATCH_HEADER, assertIfMatch, rowETag, versionColumn } from "./api/rest/etag";

// =============================================================================
// Email
// =============================================================================
export * from "./email";
// Web Push: `push: true` in the backend options, `corabase.push` to send.
export type { PushOptions } from "./push/push-options";
export { generateVapidKeys } from "./push/web-push-crypto";
export type { VapidKeys } from "./push/web-push-crypto";
export { createWebPushSender } from "./push/web-push-sender";
export { subscriptionIdOf } from "./push/subscription-input";
export type {
    PushService,
    PushSender,
    PushPayload,
    PushPayloadInput,
    PushSendOptions,
    PushSendResult,
    PushSubscriptionInfo,
    PushTarget,
    PushDelivery
} from "@corabase/types";

// =============================================================================
// Storage
// =============================================================================
export * from "./storage";

// Declarative storage access control. It compiles to a plain
// `StorageAuthorize`, so a project can build one and pass it either way.
export { compileStoragePolicies, resolveStorageAccessControl, StoragePolicyError } from "./storage/policies";
export type { StoragePolicy, StoragePolicyContext, StoragePolicyPredicate } from "./storage/policies";
export { storageRuleProblems, storagePoliciesFromRules, storagePoliciesFromEnv } from "./storage/policy-rules";

// The scheduled RLS audit. The scanner itself is not re-exported — it is
// supplied by the caller, so this package never depends on it.
export { createRlsAudit, summarize as summarizeRlsScan } from "./rls-audit";
export type {
    RlsAudit,
    RlsAuditConfig,
    RlsAuditStatus,
    RlsScanner,
    RlsScanResult,
    RlsScanFinding,
    RlsSeverity
} from "./rls-audit";

// =============================================================================
// Entity History
// =============================================================================
export { createHistoryRoutes } from "./history";

// =============================================================================
// Custom Functions (auto-discovered Hono routes)
//
// The authoring surface has its own entry point — `@corabase/server/functions`
// — which is the one a function file should import, because this barrel reaches
// the whole framework and does not resolve on a runtime without Node built-ins.
// See `functions/index.ts` for why that mattered enough to split.
//
// Everything portable is re-exported here as well, so that importing from the
// root keeps working and so a Node-only project need not think about it. Two
// names are not: `requireAuth` and `requireAdmin` already exist on this barrel
// from `./auth`, exported for the data and admin routes, where the
// token-parsing versions are the ones that must run. Inside a function the two
// are equivalent — the identity is resolved before any handler — so a function
// importing them from here behaves identically to one importing them from the
// subpath.
// =============================================================================
// Functions are values — `{ [name]: app }` — and `loadFunctions` reads a
// directory into exactly that, so `functions: await loadFunctions(dir)` and
// `functionsDir: dir` serve the same routes. The two `load…` names before it
// are deprecated aliases that keep their old array shape.
export { loadFunctions, loadFunctionsFromDirectory, loadFunctionsWithDiagnostics, createFunctionRoutes } from "./functions/internal";
export type { FunctionApp, FunctionsRecord, LoadDirectoryOptions, LoadedFunction, LoadedFunctions } from "./functions/internal";
export { defineFunction } from "./functions";
export type { DefineFunctionOptions, CorabaseFunctionContext, RebaseFunctionContext } from "./functions";
export {
    // Request context
    getUser,
    getUserProfile,
    getUserId,
    getRoles,
    hasRole,
    isAdmin,
    isAuthenticated,
    getDriver,
    requireDriver,
    getSql,
    getApiKey,
    getRequestId,
    identityResolved,
    // Guards not already exported from ./auth above
    requireRole,
    // Configuration. `env` is deliberately NOT re-exported here: on the
    // subpath it sits beside `getEnv` and `requireEnv` and reads as one of
    // three, while on this barrel it would sit beside `loadEnv` — which reads
    // a `.env` file into the process — and the two would be indistinguishable
    // at the import line. Reach it through `@corabase/server/functions`.
    getEnv,
    requireEnv,
    runtimeKey,
    isNodeRuntime,
    lazyResource,
    // Background work
    waitUntil
} from "./functions";
export type { FunctionUser, UserProfile, BackgroundWork } from "./functions";
// Not on the portable surface: shutdown drains background work, and only the
// host has a shutdown.
export { drainBackgroundWork, pendingBackgroundWork } from "./functions/wait-until";

// =============================================================================
// Cron Jobs (auto-discovered scheduled tasks)
// =============================================================================
// Crons are values too — `{ [id]: definition }` — read from a directory by
// `loadCrons`. Loading declares nothing; `declareCrons` records them in the
// resource graph where a build step wants that. The two `loadCronJobs…` names
// are deprecated aliases that keep their old shape and side effect.
export { loadCrons, declareCrons, loadCronJobsFromDirectory, loadCronJobsWithDiagnostics, CronScheduler, validateCronExpression, createCronRoutes, createCronStore, defineCron } from "./cron";
export type { CronsRecord, LoadedCronJob, CronStore, CronJobPersistedState, CronRunLease, CronJobRunSummary, CronLogSweep } from "./cron";

// =============================================================================
// Backups (admin routes + storage-generic helpers)
// =============================================================================
export { createBackupRoutes, createBackupLinkRoutes, parseBackupDestination, parseBackupTimestamp, listBackupObjects, readBackupBytes, backupStorageFromEnv } from "./backup";
export type { BackupRoutesConfig, BackupDestination } from "./backup";

// =============================================================================
// SQL Helpers (for RLS policies)
// =============================================================================
export { authUid, authRoles, authJwt } from "./utils/sql";

// =============================================================================
// Logger
// =============================================================================
export { logger, rawQueryLoggingEnabled, setLogOutput } from "./utils/logger";
export type { Logger } from "./utils/logger";

// =============================================================================
// Environment Validation
// =============================================================================
export { loadEnv } from "./env";
export type { CorabaseEnv, RebaseEnv, LegacyCorabaseEnv } from "./env";
/**
 * The runtime's own Zod instance.
 *
 * `loadEnv({ extend })` composes the caller's schema with the framework's, so
 * the two schemas must come from the same copy of zod: a schema built against
 * a second, duplicated zod fails the framework's `instanceof` checks and the
 * extension is silently dropped. Importing `z` from here instead of from
 * `"zod"` makes that impossible to get wrong, whatever the installer resolved.
 */
export { z } from "zod";

// =============================================================================
// Driver Registry
// =============================================================================
export * from "./services/driver-registry";

// =============================================================================
// Webhooks
// =============================================================================
// The docs and the corabase-webhooks skill teach `WebhookDispatcher`. The package
// exports map is `{ ".": … }` only, so the deep import they used
// (`@corabase/server/services/webhook-service`) resolves in-repo and fails for
// every installed consumer. Exported from the root, where it is reachable.
export * from "./services/webhook-service";
// The destination guard the dispatcher runs on every connection. Exported on
// its own because a webhook is not the only outbound call whose URL comes from
// data — anything that fetches a stored address wants the same check. By name:
// the connect-time pieces the dispatcher uses (`guardedLookup`,
// `assertAllowedBeforeConnecting`) are internal.
export { BlockedUrlError, blockedAddressReason, assertAllowedOutboundUrl } from "./services/outbound-url-guard";
export type { OutboundUrlGuardOptions } from "./services/outbound-url-guard";

// =============================================================================
// Jobs — the durable queue. Application code both produces (`enqueue`) and
// consumes (`tasks`, `register`), so the whole surface is public.
// =============================================================================
export { createJobQueue, createJobStore, defaultBackoff, PermanentJobError } from "./jobs";
export type {
    JobQueue,
    JobStore,
    JobClaim,
    JobContext,
    JobHandler,
    JobRecord,
    JobStatus,
    JobQueueClient,
    JobQueueOptions,
    EnqueueOptions
} from "./jobs";

// =============================================================================
// @internal — dev-server / SPA-serving plumbing for the official app template.
// Not part of the stable public API; see the JSDoc on each symbol.
// =============================================================================
export { cleanupDevPortFile, listenWithPortRetry } from "./utils/dev-port";
export { serveSPA } from "./serve-spa";

// =============================================================================
// Graceful shutdown
// =============================================================================
export { installShutdownHandlers } from "./init/shutdown";
// The first of `initializeCorabaseBackend`'s steps: a floating promise in a
// function file is logged rather than ending the process. Process-wide, so a
// backend built with `createCorabaseBackend` leaves it to the caller that owns
// the process.
export { installUnhandledRejectionHandler } from "./init/process-safety";
export type { ShutdownHandlerOptions } from "./init/shutdown";

// =============================================================================
// Bundle runtime
//
// The entrypoint the official `rebasepro/server` image runs, and the same one a
// self-hosted deployment uses. `bootFromBundle` subsumes what every project
// used to hand-write in `backend/src/index.ts`.
// =============================================================================
export { bootFromBundle, runFromBundle } from "./boot/boot";
// The words a schema-version mismatch is described in — a `v1:` stamp from a
// runtime before 0.31 included — shared with the driver's doctor, so the two
// never explain the same stamp differently.
export { describeMismatch } from "./boot/schema-stamp";
export type { BootedRuntime, BootOptions, SchemaProvisioningOptions } from "./boot/boot";

// Concurrent-DDL classification, exported for the drivers.
//
// `CREATE … IF NOT EXISTS` reads the catalog and then writes to it, so instances
// booting together do collide — measured at 8 losses in 10 with five peers. A
// driver applying a schema plan needs the same classification the server's own
// bootstraps use, and a second copy of the SQLSTATE list in each driver is
// exactly how the two drift.
export {
    createDdlBootstrapper,
    isConcurrentDdlRace,
    isDuplicateObjectRace,
    CONCURRENT_DDL_SQLSTATES
} from "./boot/ddl-bootstrap";
export type { DdlBootstrapper, SqlExec } from "./boot/ddl-bootstrap";
export {
    BundleError,
    loadBundle,
    readBundleManifest,
    loadBundleProjectExports,
    createSourceBundle,
    createZeroCodeBundle,
    loadBundleSchema,
    resolveModulePath
} from "./boot/bundle";
export type { LoadedBundle, BundleProjectExports } from "./boot/bundle";
export { overridableSecurityHeaders, DEFAULT_REFERRER_POLICY } from "./boot/security-headers";
export { loadBootEnv, resolveCorsOrigin, isLocalhostOrigin, CORS_EXPOSED_HEADERS } from "./boot/env";
export type { CorabaseBootEnv, RebaseBootEnv, CorsOriginResolver } from "./boot/env";
export { resolveAuthOptions, resolveEmailOptions } from "./boot/options";
export {
    ACCOUNT_SCOPED_STORAGE_BASES,
    envSuffixForKey,
    assertDistinctSuffixes,
    resolveDataSources,
    resolveStorageSources,
    resolveStorageBackend
} from "./boot/sources";
export type { ResolvedDataSourceConfig, EnvBag, ResolveStorageOptions } from "./boot/sources";
export {
    registerResourceResolver,
    resourceResolver,
    resourceResolvers,
    assertEveryKindBindable,
    unbindableKinds,
    implicitDeclaration
} from "./boot/resource-resolvers";
export type { ResourceResolver, ResourceResolution, ResolveContext } from "./boot/resource-resolvers";
export { initializeDataSource, initializeDataSources } from "./boot/driver";
export type { InitializedDataSource, DriverConnection, BundleSchema } from "./boot/driver";

// =============================================================================
// Metrics + project contract
// =============================================================================
export {
    MetricsRegistry,
    createMetricsMiddleware,
    createMetricsRoutes,
    classifySurface,
    isErrorStatus,
    isUncountedPath
} from "./metrics";
export type { MetricSurface, MetricsHandle } from "./metrics";
export {
    PROBE_HEADER,
    LEGACY_PROBE_HEADER,
    PROBE_REQUESTS_METRIC,
    UPTIME_MONITOR_AGENTS,
    classifyProbe,
    matchUptimeMonitor
} from "./metrics/probes";
export type { ProbeKind } from "./metrics/probes";
export { SCHEDULED_JOBS_METRIC, BACKGROUND_WORKERS_METRIC } from "./metrics/scheduled-work";
export { createContractRoutes } from "./api/contract-routes";
export type { ContractRoutesConfig } from "./api/contract-routes";


// =============================================================================
// Deployment contract
// =============================================================================
// What the chart and the control plane must agree on about the pod. Exported so
// the control plane conforms by construction; the chart is held to it by
// `tooling/scripts/check-chart.mjs`, which cannot import TypeScript.
export {
    RUNTIME_HEALTH_PATH,
    RUNTIME_LIVENESS_PATH,
    RUNTIME_PROBE_PATHS,
    TOPOLOGY_ENV_VARS,
    isTopologyEnvVar,
    RUNTIME_PRESTOP_DRAIN_SECONDS,
    RUNTIME_STARTUP_BUDGET_SECONDS,
    RUNTIME_MIN_TERMINATION_GRACE_SECONDS,
    RUNTIME_BUNDLE_MOUNT,
    RUNTIME_DEFAULT_MAX_BODY_SIZE
} from "./deploy/pod-contract";
export type { TopologyEnvVar } from "./deploy/pod-contract";
