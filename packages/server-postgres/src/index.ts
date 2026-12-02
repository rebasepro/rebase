// Listed, not `export *`: the pooled-transaction helpers in this module are
// the driver's own and stay out of the published surface.
export {
    poolMaxCeiling,
    cappedPoolMax,
    defaultPoolTimeouts,
    pinSearchPath,
    guardPoolAgainstDirtyRelease,
    createPostgresDatabaseConnection,
    createDirectDatabaseConnection,
    createReadReplicaConnection
} from "./connection";
export type { PostgresPoolConfig } from "./connection";
export * from "./interfaces";
export * from "./PostgresBackendDriver";
export * from "./databasePoolManager";
export * from "./schema/auth-schema";
export * from "./schema/generate-drizzle-schema-logic";
export * from "./schema/generate-drizzle-schema";
export * from "./utils/drizzle-conditions";
export * from "./services/realtimeService";
// The channel bus is a public extension point: a transport published as its own
// package implements `ChannelBus` (declared in @corabase/types and re-exported
// here) and is passed to `realtime.bus`. Without this export it would be one.
export * from "./services/channel-bus";
export * from "./websocket";
export * from "./model/PostgresTableRegistry";
export * from "./services/BranchService";
export { diffDatabaseBranch, mergeDatabaseBranch, DEFAULT_BRANCH_DIFF_SAMPLE_LIMIT, DEFAULT_BRANCH_DIFF_MAX_ROWS } from "./branching/branch-diff";
export * from "./backup";
export {
    describeSchemaDriftCause,
    resolveSourceUrls,
    isScaffoldedLocalDatabase,
    postgresDriverConfigFromEnv,
    openPostgresDriver,
    createPostgresBootstrapper
} from "./PostgresBootstrapper";
export type { PostgresDriverConfig, PostgresDriverInternals } from "./PostgresBootstrapper";
// The type of `PostgresDriverConfig.readRouting`.
export type { ReadRoutingOptions } from "./read-routing";
export * from "./PostgresAdapter";
export * from "./open-corabase";
export { assertDbCommandLine } from "./db-command-line";
/**
 * `cora db schema-rename [--revert] --database-url <url>`, run by the CLI's own
 * copy of this driver when there is no project to run it from: it needs
 * nothing from a project, and it is the rollback tool.
 */
export { schemaRenameCommand, parseSchemaRenameLine } from "./schema-rename-cli";
export type { SchemaRenameLine } from "./schema-rename-cli";

/**
 * `backend/sql/*.sql`: which files apply (drafts are `_`-prefixed), read with
 * their hashes — what `cora build` carries in a bundle and records in its
 * manifest — and the applier `cora db push` and a provisioning boot share.
 */
export { readSqlFiles, isDraftSqlFile, sqlFilesDir } from "./schema/sql-files";
export type { SqlFile, SqlFilesPlan } from "./schema/sql-files";
export { applySqlFilesOn, SqlFileError, SQL_FILES_LOCK_KEY } from "./schema/sql-files-apply";
export type { SqlFilesSession } from "./schema/sql-files-apply";

/**
 * Whether the migration files still build what the collections declare —
 * offline, without Atlas or a dev database. `cora verify` runs it after every
 * collection edit and in CI.
 */
export { findUnmigratedSchema } from "./schema/migration-freshness";
export type { UnmigratedChange } from "./schema/migration-freshness";

/**
 * Atlas's version order and the version a migration file records, for a
 * caller that reads `corabase.atlas_schema_revisions` itself — `cora verify
 * --live` counts a baselined database's earlier migrations as applied.
 */
export { compareMigrationVersions, migrationVersionOf } from "./schema/migrate-baseline";

/**
 * Whether a policy name is one Corabase generates from a collection's
 * `securityRules` — `cora verify --live` reads such a public-read policy as
 * what the rule says rather than as a hand-written hole.
 */
export { isGeneratedPolicyName } from "./security/policy-drift";

/**
 * Every policy a boot writes for the tables, as data — name, command, roles
 * and clauses. `cora verify` reads it to find a policy Postgres would refuse
 * to expand (42P17, "infinite recursion detected in policy").
 */
export { planPolicyDefinitions } from "./schema/generate-postgres-ddl-logic";
export type { PlannedPolicy, PolicyPlanOptions } from "./schema/generate-postgres-ddl-logic";

/**
 * Everything the schema pipeline emits for a collection set, as text — the
 * plan-golden corpus's renderer, and how `cora migrate collections-to-tables`
 * proves a migration produces byte-identical SQL.
 */
export {
    renderSchemaOutputs,
    toStableJson,
    withPinnedPlannerWorld,
    PLANNER_ENV_VARIABLES,
    type RenderSchemaOutputsOptions
} from "./schema/render-outputs";

/**
 * The app-role provisioning boot performs, for callers that restore a database
 * outside a boot.
 *
 * `cora db pull` writes a database nobody has booted yet: `pg_dump
 * --no-privileges` strips every GRANT, so the copy arrives with its policies
 * and its RLS intact and no privileges at all, and the first read as
 * `cora_user` fails with `permission denied`. It needs exactly what
 * `PostgresBootstrapper` and `cora db push` already do, and needs it to be
 * the same code rather than a second description of the same grants.
 */
export {
    ensureAppRole,
    ensureAppRoleGrants,
    detectConnectionPosture,
    findOtherRoleMembers,
    readRecordedRequestRoles,
    recordRequestRoles,
    CORABASE_USER_ROLE,
    type EnsureAppRoleOptions,
    type ManagedTable
} from "./security/rls-enforcement";
export {
    cliRlsSettings,
    resolveRlsSettings,
    rlsConfigFromEnv,
    type GrantsMode,
    type IdentityMode,
    type PolicyTargetMode,
    type PostgresRlsConfig,
    type ProvisionRoleMode,
    type RequestIdentity,
    type RequestRoleMap,
    type RlsSettings,
    type SharedRoleMode
} from "./security/rls-settings";

/**
 * Where this driver keeps Corabase's tables: `corabase`. A literal, not
 * `CORABASE_TABLE_SCHEMA`: on the managed runtime `@corabase/types` is the
 * image's copy, so only a constant of the driver's own says what the driver
 * itself does. The runtime reads it when it loads the driver: one that does not
 * export it (0.41 and earlier) keeps the tables in `cora`, and the image serves
 * them there (`@corabase/server`'s `boot/driver.ts`, `frameworkTableSchema`).
 */
export const DRIVER_TABLE_SCHEMA = "corabase";
