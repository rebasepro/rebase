import { DEFAULT_DATA_SOURCE_KEY } from "@corabase/types";
import type { BackendBootstrapper, CompiledTable, DataDriver, InitializedDriver, SqlFilesOutcome, TableDescriptor } from "@corabase/types";

import { createIdempotencyStore } from "../api/rest/idempotency";
import { resolveRateLimitStoreKind } from "../auth/resolve-rate-limit-store";
import { createSqlRateLimitStore } from "../auth/sql-rate-limit-store";
import { createCronStore } from "../cron/cron-store";
import { logger } from "../utils/logger";
import { schemaRecoveryGuidance } from "./version-skew";

/**
 * Boot-time provisioning of the declared tables and their RLS policies.
 *
 * This lives outside both boot paths on purpose. It used to live inside
 * `bootFromBundle`, which meant it ran for managed tenants and for nobody else:
 * an app that ships its own image (`runtimeMode: custom`) boots by calling
 * `initializeRebaseBackend` directly and never passes through the bundle path,
 * so its tables were never created. That app came up serving sign-in
 * — auth bootstraps its own tables — and 500ing every `/api/data/*` route, with
 * a green deploy and no failing check anywhere. It stayed that way for weeks.
 *
 * The fix is structural rather than a second copy of the logic in the other
 * path: `createRebaseBackend` is the one function every path goes through —
 * `initializeRebaseBackend` and the bundle boot are compositions of it — so
 * provisioning belongs there, under its `provision` option, and this module is
 * what it calls.
 */

/** How the process-wide provisioning attempt turned out. */
export type ProvisionOutcome =
    /** The hook ran. `applied` counts the statements it executed. */
    | { status: "applied"; applied: number }
    /** A gate declined, with the reason already logged. */
    | { status: "skipped"; reason: string };

/**
 * What ran, in this process, before the driver looked at the database.
 *
 * Handed to `initializeDriver` so a driver's drift check can say something true
 * about why tables are missing. Without it the Postgres driver could only guess,
 * and it guessed wrong in the one case that mattered: its warning told operators
 * to "redeploy with CORABASE_MIGRATE_ON_BOOT unset" and to suspect a stale driver,
 * when the real answer was that no provisioning step existed in that boot path
 * at all. Both suggestions were unactionable, and the second sent an
 * investigation after a driver that was current.
 */
export interface SchemaProvisioningReport {
    /** Whether the table-creation hook was invoked at all this boot. */
    attempted: boolean;
    /** Why it was not, when it was not — phrased to be printed verbatim. */
    reason?: string;
}

/** The subset of a bootstrapper this module needs, from either boot path. */
export interface ProvisionTarget {
    /**
     * The driver's package name, when the caller resolved one.
     *
     * Undefined for an adapter an application constructed itself: there is no
     * package to name, and inventing one misdirects — the reader would go
     * looking for a dependency to bump when the object in question was built in
     * their own source file.
     */
    driverPackage?: string;
    engine: string;
    driverVersion?: string;
    runtimeVersion?: string;
    bootstrapper: Pick<
        BackendBootstrapper,
        | "verifyConnection"
        | "ensureTableSchema"
        | "ensureTablePolicies"
        | "ensureRlsRuntime"
        | "ensureSqlFiles"
        | "readTablesSchemaVersion"
        | "stampTablesSchemaVersion"
    >;
    /** The data-source key this target provisions for. `(default)` for the primary. */
    key?: string;
    /** Whether this is the default source — the one auth lives on. */
    isDefault?: boolean;
    /**
     * The handle the hooks read (`internals.db`), or `undefined` to let the
     * adapter fall back to the connection it was constructed with.
     *
     * The bundle path has one because the coordinator opened the connection
     * itself; an app calling `initializeRebaseBackend` directly passed its
     * connection into the adapter and the framework never sees it.
     */
    driverResult?: InitializedDriver;
}

/**
 * Name the object that is missing a method, in a way that points somewhere.
 *
 * What is missing is the method on the ADAPTER — the only object this module
 * ever sees — which is not the same as the driver package lacking the code. So
 * a resolved package name is quoted as the adapter's *origin*, and an adapter
 * the application built itself is described as exactly that, with no package
 * name attached for the reader to go and bump.
 */
function describeAdapter(target: ProvisionTarget): string {
    return target.driverPackage
        ? `the adapter from "${target.driverPackage}" (engine "${target.engine}")`
        : `this project's "${target.engine}" adapter`;
}

/**
 * How one call to a provisioning function is run.
 *
 * `provision` is a different question from `CORABASE_MIGRATE_ON_BOOT`, and both
 * are checked. That variable says whether this *deployment* provisions its own
 * schema at boot; `provision` says whether this *process* is the one that does
 * it — which only becomes a question once a deployment boots the same bundle
 * more than once (see `CORABASE_ROLE`).
 */
export interface ProvisionRunOptions {
    introspecting?: boolean;
    env?: { CORABASE_MIGRATE_ON_BOOT?: string };
    /** Default `true`. `false` leaves every DDL statement to another process. */
    provision?: boolean;
    /**
     * Why `provision` is `false`, when it is — phrased to follow "skipped —".
     * Defaults to the split-deployment reason, which is the only one that
     * existed before a backend could be told to provision nothing at all.
     */
    skipReason?: string;
}

/** `CORABASE_MIGRATE_ON_BOOT=none` opts a deployment out of both phases. */
export function provisioningDisabled(env: { CORABASE_MIGRATE_ON_BOOT?: string } = process.env): boolean {
    return (env.CORABASE_MIGRATE_ON_BOOT || "ensure") === "none";
}

/**
 * `CORABASE_PROVISION`: whether this deployment may change its own database.
 *
 * `false` is the answer for a database whose schema changes only through a
 * change process somebody else runs. The backend is then built with
 * `provision: false`: no table, column, index, type, function, trigger,
 * policy, role or grant is created or altered — at boot, or later by a request
 * that would have created a table on first use — and none of the bookkeeping
 * writes a provisioning boot makes (the first admin account, version stamps)
 * happens either. What the database lacks is reported, by name, instead.
 *
 * Wider than `CORABASE_MIGRATE_ON_BOOT=none`, and deliberately a second
 * variable rather than a new meaning for that one. `none` has only ever turned
 * off the *declared tables'* schema; the framework's own tables stayed current on
 * every boot, and deployments rely on that — the chart's migration-Job
 * topology runs every api pod with `none`. Widening `none` would stop those
 * pods keeping `rebase.*` current on the next upgrade, silently.
 *
 * A blank value is unset, for the same reason as `CORABASE_PROVISION_ONLY`: a
 * compose file writes `${CORABASE_PROVISION}` with nothing behind it all the
 * time. Anything else that is not a yes or a no is refused rather than
 * guessed at — read as `true`, a typo would leave a change-managed database
 * being changed.
 */
export function resolveProvisionEnv(env: { CORABASE_PROVISION?: string } = process.env): boolean {
    // The same two spellings the boot environment's schema accepts, so a value
    // means one thing whichever entry point reads it.
    const raw = (env.CORABASE_PROVISION ?? "").trim();
    if (raw === "" || raw === "true") return true;
    if (raw === "false") return false;
    throw new Error(
        `CORABASE_PROVISION must be "true" or "false" (got "${env.CORABASE_PROVISION}"). ` +
        "`false` keeps every schema change out of this backend's boot."
    );
}

/**
 * Create, now, the tables a serving process would otherwise create on first
 * use: the idempotency keys every keyed write needs, the cron tables the
 * hourly sweeps claim their slots in, and the shared rate-limit counters when
 * `CORABASE_RATE_LIMIT_STORE=sql` asks for them.
 *
 * What a provisioning run calls. A deployment whose serving processes run with
 * `CORABASE_PROVISION=false` never creates anything, so this run is the only
 * place those tables can come from — and its recorded SQL is only the whole
 * schema those processes need if it made them.
 */
export async function provisionFirstUseTables(
    driver: DataDriver,
    env: { CORABASE_RATE_LIMIT_STORE?: string } = process.env
): Promise<void> {
    // The token and history sweeps claim an hourly slot here on any backend
    // with auth, crons or not.
    await createCronStore(driver)?.ensureTable();
    const idempotency = createIdempotencyStore(driver);
    if (idempotency && !(await idempotency.ensureTable())) {
        logger.warn("Provisioning: the idempotency-key table could not be created; see the error above.");
    }
    if (resolveRateLimitStoreKind(env) === "sql") {
        const rateLimits = createSqlRateLimitStore(driver);
        if (rateLimits && !(await rateLimits.ensureTable())) {
            logger.warn("Provisioning: the shared rate-limit table could not be created; see the error above.");
        }
    }
}

/** The one line a backend that provisions nothing says about it, at boot. */
export const PROVISIONING_OFF_NOTICE =
    "Provisioning is off: this backend changes nothing in its database — no tables, columns, indexes, " +
    "functions, triggers, policies, roles or grants. What the database lacks is reported below, by name.";

/** Why each provisioning step skips on such a backend, phrased to follow "skipped —". */
export const PROVISIONING_OFF_SKIP_REASON =
    "this backend changes nothing in its database (provisioning is off), so the schema is left to whatever manages it.";

/**
 * Ask the database whether it is there, before boot's first real query.
 *
 * Ordering is the whole point. Provisioning is the first thing in boot that
 * talks to the database — earlier than `initializeDriver`, which is where the
 * Postgres adapter's connection diagnosis lives — so a developer whose database
 * was not running got Drizzle's wrapper and nothing else: `Failed query:
 * [redacted]`, a stack through drizzle internals, no host, no port, no
 * `ECONNREFUSED`, and no suggestion to start the database. The diagnosis existed
 * the whole time; nothing reached it.
 *
 * A driver that cannot probe (no `verifyConnection`) is not an error: this is a
 * better first message, not a new requirement. And a probe that throws is fatal
 * for the same reason provisioning is — every path after this needs the database.
 */
export async function verifyProvisioningConnection(target: ProvisionTarget): Promise<void> {
    if (!target.bootstrapper.verifyConnection) return;
    await target.bootstrapper.verifyConnection(target.driverResult);
}

/**
 * Create any declared tables the database is missing, before serving.
 *
 * Additive only: the driver may create missing tables, columns and enum types,
 * and may never drop or rewrite. Destructive changes stay a deliberate
 * migration, because this runs unattended with nobody reading a diff.
 *
 * Every path out of here says why, at info or louder. Guaranteeing the tables
 * exist is this function's entire job, so "it declined, and said nothing" is the
 * one outcome it must never produce: a deployment that skips comes up answering
 * sign-in and 500ing every `/api/data/*` route, and the operator's only evidence
 * is what these lines print.
 *
 * Note that silence is still possible one level up — if nothing CALLS this, no
 * line is printed and the absence is the only signal. That is precisely the bug
 * this module was extracted to make structurally impossible, and it is why the
 * outcome is reported back to the driver rather than only logged.
 *
 * Failure is fatal on purpose. Booting anyway would produce exactly the state
 * this exists to prevent, and a crash-looping pod with the DDL error in its logs
 * is a far better signal than a running one that silently cannot serve.
 */
export async function provisionTableSchema(
    tables: readonly TableDescriptor[],
    compiledOf: CompiledTableOf,
    target: ProvisionTarget,
    options: ProvisionRunOptions = {}
): Promise<ProvisionOutcome> {
    const skip = (reason: string, level: "info" | "warn" = "info"): ProvisionOutcome => {
        logger[level](`Table schema: skipped — ${reason}`);
        return { status: "skipped",
reason };
    };

    // Checked before the mode, because it answers a different question and the
    // reader deserves the more specific reason: `CORABASE_MIGRATE_ON_BOOT=none`
    // says this deployment provisions nothing, while this says this process is
    // not the one that does it.
    if (options.provision === false) {
        return skip(options.skipReason
            ?? "this process does not provision the schema — another process in this deployment owns it.");
    }
    if (provisioningDisabled(options.env ?? process.env)) {
        return skip("CORABASE_MIGRATE_ON_BOOT=none, leaving the database schema untouched.");
    }
    // A project that declared no tables reads them FROM the database, so
    // there is nothing to create and creating anything would push a schema into
    // a database it was only meant to read.
    if (options.introspecting) {
        return skip("this project declares no tables, so they are read from the database rather than from code.");
    }
    if (tables.length === 0) {
        return skip("no tables are stored by this data source.");
    }
    if (!target.bootstrapper.ensureTableSchema) {
        // What is missing is the method on the ADAPTER — the only object boot
        // ever sees — which is not the same as the driver package lacking the
        // code. Three unrelated causes collapse into this symptom: a schemaless
        // driver, a driver too old to have it, and a driver that implements it
        // on a class the adapter never forwards. Only the middle one is a
        // version problem, so naming versions points at the wrong suspect two
        // times in three.
        return skip(
            `${describeAdapter(target)} does not expose table creation. ` +
                "The driver package may well implement it on a class the adapter does not forward, so check the adapter's shape before blaming its version. " +
                "The declared tables will NOT be created, so every /api/data route will fail on a missing relation.\n" +
                schemaRecoveryGuidance(),
            "warn"
        );
    }

    const { applied } = await target.bootstrapper.ensureTableSchema(
        compiledFor(tables, compiledOf),
        target.driverResult as InitializedDriver,
        message => logger.debug(`schema: ${message}`)
    );
    // Only the change is news. "Up to date" is the overwhelmingly common outcome
    // and says nothing a developer can act on; at `debug` it is still there for
    // anyone diagnosing a boot.
    if (applied > 0) {
        logger.info(`Applied ${applied} additive schema change(s) before boot.`);
    } else {
        logger.debug("Table schema is up to date.");
    }
    return { status: "applied",
applied };
}

/** The compiled table a declared slug names, as the boot compiled it. */
export type CompiledTableOf = (slug: string) => CompiledTable | undefined;

/**
 * What the driver's provisioning calls (`ensureTableSchema`,
 * `ensureTablePolicies`) are handed for these tables: the compiled
 * tables themselves — the driver plans from them before it opens, so it can
 * look nothing up.
 */
function compiledFor(tables: readonly TableDescriptor[], compiledOf: CompiledTableOf): CompiledTable[] {
    return tables.flatMap(table => compiledOf(table.slug) ?? []);
}

/**
 * Apply the declared tables' RLS policies — the companion to
 * {@link provisionTableSchema}, which creates the tables this makes
 * servable.
 *
 * Runs after auth is initialized, not alongside table creation: the generated
 * policies call the `auth.*` helper functions and `CREATE POLICY` validates
 * those exist. Tables without policies are not servable either — authenticated
 * requests run as a restricted role, so a read with no policy returns nothing.
 *
 * The benign gates return quietly here rather than logging the same reason
 * twice: table provisioning already ran on this same boot and explained itself.
 * The one thing this does say out loud is a driver that created tables but
 * cannot apply policies — that is the difference between a served table and
 * a 401, and it must not pass in silence.
 */
export async function provisionTablePolicies(
    tables: readonly TableDescriptor[],
    compiledOf: CompiledTableOf,
    target: ProvisionTarget,
    options: ProvisionRunOptions = {}
): Promise<ProvisionOutcome> {
    if (options.provision === false) {
        // Said out loud, unlike this function's other early returns. A missing
        // policy is not a missing table: routes answer 200 with zero rows rather
        // than 500, so nothing else in the logs will point here.
        logger.info(options.skipReason
            ? `Table RLS policies: not applied — ${options.skipReason}`
            : "Table RLS policies: not applied by this process — another process in this deployment owns them.");
        return { status: "skipped", reason: options.skipReason ?? "another process provisions" };
    }
    if (provisioningDisabled(options.env ?? process.env)) {
        return { status: "skipped", reason: "CORABASE_MIGRATE_ON_BOOT=none" };
    }
    if (options.introspecting) return { status: "skipped", reason: "tables are introspected" };
    if (tables.length === 0) return { status: "skipped", reason: "no tables" };

    if (!target.bootstrapper.ensureTablePolicies) {
        // Whether "no RLS" means denied or exposed depends on the driver, so the
        // wording does not promise either.
        const reason = `${describeAdapter(target)} does not apply RLS policies at boot`;
        logger.warn(
            `Table policies: skipped — ${reason}. ` +
                "Tables are not row-secured until policies are applied — depending on the " +
                "driver's grants that means reads are denied or that they are unfiltered. " +
                "Do not serve traffic until this is resolved.\n" +
                schemaRecoveryGuidance()
        );
        return { status: "skipped",
reason };
    }

    const { applied } = await target.bootstrapper.ensureTablePolicies(
        compiledFor(tables, compiledOf),
        target.driverResult as InitializedDriver,
        message => logger.debug(`policies: ${message}`)
    );
    if (applied > 0) {
        logger.info(`Applied ${applied} RLS policy statement(s) before serving.`);
    } else {
        logger.debug("RLS policies are up to date.");
    }
    return { status: "applied",
applied };
}

/**
 * Apply the project's `backend/sql/*.sql` — the functions, triggers and CHECKs
 * a table declaration cannot say — as `corabase db push` does. This is how a
 * deploy applies them: a Cloud project's database is provisioned by its own
 * boot, and nothing else reaches it.
 *
 * Runs after auth initialization (so a file may call `rebase.uid()`) and
 * before the policies (so a policy may call a function a file defines), on
 * the default source. The driver serializes several instances on one advisory
 * lock and records each file by hash, so a deploy that starts five replicas
 * applies each file once.
 *
 * Gated like the declared tables, because it is part of the same schema:
 * skipped when this process does not provision (`provision: false`,
 * `CORABASE_PROVISION=false`) and under `CORABASE_MIGRATE_ON_BOOT=none`.
 *
 * A file that fails FAILS THE BOOT, naming it. The other choice — log it and
 * serve — leaves a revision serving against a schema missing a function or a
 * trigger it was written for: a CHECK not in force, a trigger that should have
 * stamped a column, a policy that calls a function that is not there. Those
 * are silent wrong answers, not errors, and they are discovered by users. A
 * revision that does not come up is discovered by the deploy, with the file,
 * the statement and Postgres' message in its log; the previous revision keeps
 * serving where the platform rolls out (as Cloud does), and the file that
 * failed was rolled back, so fixing it and deploying again is the whole
 * recovery. That is also what `db push` does with the same file.
 */
export async function provisionSqlFiles(
    dir: string | undefined,
    target: ProvisionTarget,
    options: ProvisionRunOptions = {}
): Promise<SqlFilesOutcome | undefined> {
    if (options.provision === false || provisioningDisabled(options.env ?? process.env)) {
        if (dir) logger.info(`backend/sql: not applied — ${options.skipReason ?? "this process does not provision the schema."}`);
        return undefined;
    }
    if (!target.bootstrapper.ensureSqlFiles) {
        if (dir) {
            logger.warn(
                `backend/sql: not applied — ${describeAdapter(target)} does not apply SQL files at boot. ` +
                "Apply them with `corabase db push`, or by hand."
            );
        }
        return undefined;
    }
    const outcome = await target.bootstrapper.ensureSqlFiles(
        dir,
        target.driverResult,
        message => logger.debug(`sql files: ${message}`)
    );
    if (outcome.applied.length > 0) {
        logger.info(`Applied ${outcome.applied.length} SQL file(s) from backend/sql: ${outcome.applied.join(", ")}.`);
    } else if (outcome.dir) {
        logger.debug(`backend/sql is up to date (${outcome.unchanged.length} file(s)).`);
    }
    if (outcome.removed.length > 0) {
        logger.warn(
            `backend/sql: ${outcome.removed.join(", ")} ${outcome.removed.length === 1 ? "was" : "were"} applied before and ` +
            "no longer exist. Removing a file undoes nothing it did; drop what it created yourself if it should go."
        );
    }
    return outcome;
}

/**
 * The tables one data source is the store for: those whose `database` names
 * it, or the default source's when they name none.
 *
 * A project's schema holds *every* table it declares, whatever database stores
 * it — that is the point of `database("analytics")`. What it is not is a list
 * of tables for the primary to create: handing the default a table routed to a
 * second Postgres database once created it where nothing would ever read it,
 * while the database it was routed to never got one, and every query against
 * it failed on a missing relation behind a boot that had reported the schema
 * up to date.
 */
export function tablesStoredBy(tables: readonly TableDescriptor[], sourceKey: string): TableDescriptor[] {
    return tables.filter(table => (table.database ?? DEFAULT_DATA_SOURCE_KEY) === sourceKey);
}

/**
 * Say what no source provisions, so a missing table is never a silent one.
 *
 * Every table should be stored by exactly one of the sources handed in. One
 * that none claims — its `database` names a key no source has — is logged here
 * by name rather than left to fail on its first request.
 */
export function logUnprovisionedTables(
    all: readonly TableDescriptor[],
    storedBySome: ReadonlySet<string>,
    sources: Array<{ key: string; engine: string }>
): void {
    const orphans = all.filter(table => !storedBySome.has(table.slug));
    if (orphans.length === 0) return;
    logger.warn(
        `${orphans.length} table(s) are stored by none of the data sources this process opened ` +
            `(${sources.map(source => `${source.key}: ${source.engine}`).join(", ")}): ` +
            `${orphans.map(table => `${table.slug}${table.database ? ` → ${table.database}` : ""}`).join(", ")}. ` +
            "No table is created for them here: declare the database in backend/resources.ts, or fix the table's `database`."
    );
}

/**
 * Which bootstrapper provisions, and what to call it in a message.
 *
 * The default source is the one that stores this project's tables, so it
 * is the one asked to create them; `dataSources[0]` is the bundle path's
 * equivalent of the same choice.
 *
 * `driverResult` is deliberately left undefined here. The hooks run BEFORE
 * `initializeDriver`, so there is no driver result to pass, and unlike the
 * bundle path — where the coordinator opens the connection itself — an app that
 * built its own adapter never handed the framework a connection handle. The
 * adapter has one: it was constructed with it. So the contract is that an
 * adapter falls back to its own connection when no result is supplied, which is
 * the only shape that works for both paths.
 */
export function provisionTargetFor(
    bootstrappers: BackendBootstrapper[],
    adapter?: { type: string },
    driverResult?: InitializedDriver
): ProvisionTarget {
    const primary = bootstrappers.find(b => b.isDefault) ?? bootstrappers[0];
    const engine = primary?.type ?? adapter?.type ?? "unknown";
    return {
        // Left undefined on purpose: this path is handed a constructed adapter,
        // not a resolved dependency, so there is no package name that would be
        // true. `describeAdapter` says so rather than guessing one.
        driverPackage: undefined,
        engine,
        bootstrapper: primary ?? {},
        driverResult,
        key: primary?.id ?? DEFAULT_DATA_SOURCE_KEY,
        isDefault: true
    };
}

/**
 * One provisioning target per data source, the default first.
 *
 * The default keeps the pre-init handle the bundle path supplies; every other
 * source is provisioned through its own adapter's connection, which is the
 * contract `ensureTableSchema` already honours when handed no result.
 */
export function provisionTargetsFor(
    bootstrappers: BackendBootstrapper[],
    adapter?: { type: string },
    driverResult?: InitializedDriver
): ProvisionTarget[] {
    const primary = provisionTargetFor(bootstrappers, adapter, driverResult);
    const others = bootstrappers
        .filter(b => b !== primary.bootstrapper)
        .map((b): ProvisionTarget => ({
            driverPackage: undefined,
            engine: b.type,
            bootstrapper: b,
            driverResult: undefined,
            key: b.id ?? b.type,
            isDefault: false
        }));
    return [primary, ...others];
}
