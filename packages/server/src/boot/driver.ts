import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import type {
    BackendBootstrapper,
    DatabaseAdapter,
    DatabaseAdapterInitConfig,
    InitializedDriver
} from "@corabase/types";
import { CORABASE_TABLE_SCHEMA } from "@corabase/types";
import { logger } from "../utils/logger";
import { BundleError } from "./bundle";
import type { ResolvedDataSourceConfig } from "./sources";
import type { PoolConnect } from "../metrics/pool-wait";
import { findPackageDir, readPackageVersion } from "./version-skew";

/**
 * Database drivers are loaded by name at runtime rather than imported.
 *
 * They have to be: every driver package depends on this one (it implements the
 * adapter interfaces defined here), so a static import would be a cycle. Loading
 * by name also keeps the runtime honestly database-agnostic — the image has no
 * opinion about Postgres, it resolves whichever driver each data source declares.
 */

/** What a driver package must export to be bootable. */
interface DriverModule {
    createDatabaseConnection?: DriverConnectionFactory;
    createPostgresDatabaseConnection?: DriverConnectionFactory;
    createAdapter?: DriverAdapterFactory;
    createPostgresAdapter?: DriverAdapterFactory;
    /** Where the Postgres driver keeps Corabase's tables; absent on one that keeps them in `cora` (0.41 and earlier). */
    DRIVER_TABLE_SCHEMA?: unknown;
}

/** The first-party Postgres driver, by every name it has been published under. */
const POSTGRES_DRIVER_PACKAGES = new Set(["@corabase/server-postgres", "@rebasepro/server-postgres"]);

/**
 * Refuse a Postgres driver that keeps Corabase's tables somewhere other than
 * where this runtime does, before it opens anything.
 *
 * On the managed runtime the image supplies `@corabase/server`, `types` and
 * `common`, and the bundle its own driver. A driver of 0.41 or earlier keeps
 * the tables in `cora` and never moves them, while this runtime's stores and
 * names (`corabase.jobs`, a table declared `schema: "cora"` compiled to
 * `corabase`) look for them in `corabase`: served together, the driver would
 * provision empty tables beside the real ones and every store would miss its
 * rows. A refusal with the remedy beats that, and the move itself is the
 * newer driver's to make.
 */
function assertDriverTableSchema(packageName: string, mod: DriverModule, packageDir: string | undefined): void {
    if (!POSTGRES_DRIVER_PACKAGES.has(packageName)) return;
    if (mod.DRIVER_TABLE_SCHEMA === CORABASE_TABLE_SCHEMA) return;
    const version = packageDir ? readPackageVersion(packageDir) : undefined;
    throw new BundleError(
        `The database driver ${packageName}${version ? ` ${version}` : ""} keeps Corabase's tables in the "cora" schema, ` +
        `and this runtime keeps them in "${CORABASE_TABLE_SCHEMA}". Nothing was opened.`,
        "Rebuild the project against this release (`cora build`, or redeploy from source) so its " +
        "@corabase/server-postgres matches the runtime; its first boot moves the tables to " +
        `"${CORABASE_TABLE_SCHEMA}" in place. See https://corabase.dev/docs/upgrading/0-41-to-next/`
    );
}

type DriverConnectionFactory = (
    connectionString: string,
    schema?: Record<string, unknown>,
    poolConfig?: Record<string, unknown>
) => DriverConnection;

type DriverAdapterFactory = (config: Record<string, unknown>) => DatabaseAdapter;

/**
 * The connection handle a driver hands back at boot: the client object, the
 * pool to close on shutdown, and how to probe it.
 *
 * Named `DatabaseConnection` until that collided with `DatabaseConnection` in
 * `@corabase/types` — an abstract `{ type, isConnected, close() }` that
 * a driver's connection implements. The two share no field, and both are public:
 * one is re-exported from `@corabase/server`'s index, the other from
 * `@corabase/types`, packages that are installed together.
 */
export interface DriverConnection {
    db: unknown;
    /**
     * Present for pool-based drivers. Closed during shutdown, and used to probe
     * the source for health — `query` lives here, not on the connection itself.
     */
    pool?: {
        end: () => Promise<void>;
        query?: (sql: string) => Promise<unknown>;
        /** Checks a connection out. Timed, when metrics are on — see `metrics/pool-wait.ts`. */
        connect?: PoolConnect;
        /** What `pg.Pool` keeps, reported on `/metrics` — see `metrics/database.ts`. */
        totalCount?: number;
        idleCount?: number;
        waitingCount?: number;
    };
    /** Some drivers expose a query directly instead of via a pool. */
    query?: (sql: string) => Promise<unknown>;
    connectionString?: string;
}

/**
 * Run a trivial query against a source, to see whether it answers.
 *
 * Returns `undefined` when the driver exposes no way to ask — a driver that
 * cannot be probed must not be reported as unhealthy, only as unknown.
 */
export async function probeDataSource(
    source: InitializedDataSource
): Promise<{ healthy: boolean; error?: string } | undefined> {
    const query = source.connection.query ?? source.connection.pool?.query;
    if (typeof query !== "function") return undefined;

    try {
        await query.call(source.connection.pool ?? source.connection, "SELECT 1");
        return { healthy: true };
    } catch (err) {
        return {
            healthy: false,
            error: err instanceof Error ? err.message : String(err)
        };
    }
}

/** One initialized data source: its bootstrapper plus the handle to close. */
export interface InitializedDataSource {
    key: string;
    engine: string;
    driverPackage: string;
    /**
     * The driver's installed version, when it could be read.
     *
     * Carried so a boot that finds a capability missing can say whether the
     * driver is *old* or merely *different* — see `version-skew.ts`. Optional
     * because a driver resolved from outside a `node_modules` tree (a linked
     * workspace, a bare specifier) has no manifest to read, and that must not
     * be fatal.
     */
    driverVersion?: string;
    bootstrapper: BackendBootstrapper;
    connection: DriverConnection;
}

/**
 * The generated Drizzle module a bundle ships — a diagnostic, not the schema an
 * adapter serves. See `BundleSchemaExports` in ./bundle.ts.
 */
export interface BundleSchema {
    tables?: Record<string, unknown>;
    enums?: Record<string, unknown>;
    relations?: Record<string, unknown>;
}

/**
 * Where to look for packages a bundle brought with it.
 *
 * A driver has to be resolved relative to the **bundle**, not to this package.
 * A bare `import("@corabase/server-postgres")` resolves from wherever the
 * runtime itself is installed, which on a real deployment is somewhere else
 * entirely — the runtime image holds the server, the bundle holds the project's
 * dependencies. Resolving from the bundle is also the honest semantics: the
 * project declares which driver it uses, so the project's tree is where to look.
 *
 * Several roots, because a driver is installed wherever the project keeps its
 * dependencies: beside a built bundle, but inside the backend package in a
 * workspace running from source.
 */
export function bundleResolutionRoots(bundleDir: string): string[] {
    return [
        bundleDir,
        path.join(bundleDir, "backend"),
        path.join(bundleDir, "config")
    ];
}

/** The ESM entry a package declares, preferring `exports` over the legacy fields. */
function resolvePackageEntry(packageDir: string): string | undefined {
    let pkg: {
        exports?: unknown;
        module?: string;
        main?: string;
    };
    try {
        pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    } catch {
        return undefined;
    }

    const fromExports = (value: unknown): string | undefined => {
        if (typeof value === "string") return value;
        if (!value || typeof value !== "object") return undefined;
        const record = value as Record<string, unknown>;
        // Import first: this is an ESM runtime, and a driver's `require` entry
        // may not exist at all.
        for (const condition of ["import", "module", "default", "node"]) {
            const resolved = fromExports(record[condition]);
            if (resolved) return resolved;
        }
        return undefined;
    };

    const candidate = (pkg.exports && typeof pkg.exports === "object"
        ? fromExports((pkg.exports as Record<string, unknown>["."]) ?? pkg.exports)
        : fromExports(pkg.exports))
        ?? pkg.module
        ?? pkg.main;

    if (!candidate) return undefined;
    const entry = path.resolve(packageDir, candidate);
    return fs.existsSync(entry) ? entry : undefined;
}

/**
 * Whether an import failed because nothing was there, as opposed to failing
 * inside the module it found.
 *
 * Checked on the error's `code` rather than by matching its text, because the
 * text is Node's to change and the code is the contract. `ERR_PACKAGE_PATH_NOT_EXPORTED`
 * counts: a package present but exporting nothing importable is a packaging
 * problem the install advice does fit.
 *
 * The nested `cause` walk is what makes this honest in the case that matters. A
 * driver whose OWN import of a missing dependency fails arrives here as a
 * module-not-found — correctly, it IS one — but a driver that threw for its own
 * reasons must not be mistaken for one just because something in its stack
 * mentions a module. So only the error itself and the chain of causes are read,
 * never the message.
 *
 * Duck-typed rather than gated on `instanceof Error`, which is not sound here.
 * The whole reason this function exists is a module graph with two copies of a
 * package in it, and `instanceof` is precisely what stops working across a realm
 * or a duplicated copy of a constructor. It already fails in the tests, where
 * Jest's `ModuleNotFoundError` carries `code: "MODULE_NOT_FOUND"` and is not an
 * `instanceof Error` in the test's realm — and it would fail the same way for a
 * driver imported into a vm context or thrown across a worker boundary. Reading
 * the property is the check that survives; there is no `Error` behaviour needed
 * beyond `code` and `cause`.
 */
function isModuleNotFound(error: unknown): boolean {
    let cursor = error;
    for (let depth = 0; depth < 10; depth++) {
        if (typeof cursor !== "object" || cursor === null) return false;
        const { code, cause } = cursor as { code?: unknown; cause?: unknown };
        if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return true;
        if (code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return true;
        cursor = cause;
    }
    return false;
}

/**
 * What to `import()` for a package the bundle may have brought with it: its
 * entry under the first of `resolveFrom` that has it installed, else the bare
 * name, which resolves from wherever the runtime itself is installed.
 */
export function resolveBundlePackage(packageName: string, resolveFrom: string[]): {
    specifier: string;
    /** Where the package was found, when it resolved from a `node_modules` tree. */
    packageDir?: string;
} {
    // A bundle built before the rename to Corabase (0.39) installed its driver
    // as `@rebasepro/*`, and one built after names `@corabase/*`: either
    // spelling finds the package under the other.
    const names = [packageName, ...renamedPackageNames(packageName)];
    for (const root of resolveFrom) {
        for (const name of names) {
            const packageDir = findPackageDir(root, name);
            const entry = packageDir ? resolvePackageEntry(packageDir) : undefined;
            if (entry) return { specifier: pathToFileURL(entry).href, packageDir };
        }
    }
    return { specifier: packageName };
}

/** The same package under the scope it had on the other side of the 0.39 rename. */
function renamedPackageNames(packageName: string): string[] {
    if (packageName.startsWith("@corabase/")) return [`@rebasepro/${packageName.slice("@corabase/".length)}`];
    if (packageName.startsWith("@rebasepro/")) return [`@corabase/${packageName.slice("@rebasepro/".length)}`];
    return [];
}

/**
 * Import a driver package, resolving its factories under either naming scheme.
 *
 * The generic names are the contract going forward; the Postgres-specific ones
 * are still accepted so a bundle can run against a driver release that predates
 * the generic aliases.
 */
async function importDriver(packageName: string, resolveFrom: string[] = []): Promise<{
    createConnection: DriverConnectionFactory;
    createAdapter: DriverAdapterFactory;
    /** Where the driver was found, when it resolved from a `node_modules` tree. */
    packageDir?: string;
}> {
    const { specifier, packageDir: resolvedDir } = resolveBundlePackage(packageName, resolveFrom);

    let mod: DriverModule;
    try {
        mod = await import(specifier) as DriverModule;
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);

        // "Not installed" and "installed, and threw on import" are opposite
        // problems wearing the same sentence, and telling someone to install a
        // package that is already there sends them past the actual fault. A
        // driver that ran and threw is reported as what it is, with where it was
        // found, because that path is usually the whole diagnosis: a driver
        // resolved from the bundle imports the bundle's copy of a runtime
        // package, and a second copy of `@corabase/types` throws out of
        // `registerResourceKind` before the driver exports anything.
        if (!isModuleNotFound(err)) {
            throw new BundleError(
                `The database driver "${packageName}" failed while loading: ${message}`,
                "The driver is installed" + (resolvedDir ? ` at ${resolvedDir}` : "") +
                ", so this is not a missing dependency — it threw while being imported. " +
                "A duplicated runtime package is the usual cause: check that " +
                "`@corabase/types` under the bundle is a symlink to the runtime's own copy, " +
                "and that the driver's version matches the runtime's.",
                { cause: err }
            );
        }

        throw new BundleError(
            `Could not load the database driver "${packageName}": ${message}`,
            `Install it alongside the runtime (e.g. \`npm install ${packageName}\`), ` +
            "or point the data source at a different driver with CORABASE_DRIVER.",
            { cause: err }
        );
    }

    assertDriverTableSchema(packageName, mod, resolvedDir);

    const createConnection = mod.createDatabaseConnection || mod.createPostgresDatabaseConnection;
    const createAdapter = mod.createAdapter || mod.createPostgresAdapter;

    if (!createConnection || !createAdapter) {
        throw new BundleError(
            `"${packageName}" does not look like a Corabase database driver.`,
            "A driver must export `createDatabaseConnection` and `createAdapter`."
        );
    }

    return { createConnection, createAdapter, packageDir: resolvedDir };
}

/**
 * Wrap a `DatabaseAdapter` as a `BackendBootstrapper` carrying a registry id.
 *
 * `initializeCorabaseBackend` does this internally for its single-adapter
 * convenience path, but that path hardcodes one anonymous driver. Multiple
 * sources need an explicit `id` per adapter, because the id is exactly what
 * `collection.dataSource` routes against.
 */
export function adapterToBootstrapper(
    adapter: DatabaseAdapter,
    id: string,
    isDefault: boolean
): BackendBootstrapper {
    return {
        type: adapter.type,
        id,
        isDefault,
        initializeDriver: (initConfig: unknown) =>
            adapter.initializeDriver(initConfig as DatabaseAdapterInitConfig),
        initializeRealtime: adapter.initializeRealtime
            ? (_config: unknown, driverResult: InitializedDriver) =>
                adapter.initializeRealtime!(driverResult)
            : undefined,
        initializeAuth: adapter.initializeAuth,
        defaultAuthTable: adapter.defaultAuthTable,
        initializeHistory: adapter.initializeHistory,
        initializeWebsockets: adapter.initializeWebsockets,
        verifyConnection: adapter.verifyConnection
            ? (driverResult) => adapter.verifyConnection!(driverResult)
            : undefined,
        // Load-bearing for a managed boot: the runtime creates a fresh tenant's
        // tables and RLS through these at boot. Dropping them here (the previous
        // shape did) left the schema-ensure feature dead on the real adapter
        // path — `boot.ts` saw no method and skipped, so every data route 500'd
        // on a missing relation with only a "driver does not implement" warning.
        ensureTableSchema: adapter.ensureTableSchema
            ? (collections, driverResult, log) =>
                adapter.ensureTableSchema!(collections, driverResult, log)
            : undefined,
        ensureTablePolicies: adapter.ensureTablePolicies
            ? (collections, driverResult, log) =>
                adapter.ensureTablePolicies!(collections, driverResult, log)
            : undefined,
        ensureRlsRuntime: adapter.ensureRlsRuntime
            ? (driverResult) => adapter.ensureRlsRuntime!(driverResult)
            : undefined,
        ensureSqlFiles: adapter.ensureSqlFiles
            ? (dir, driverResult, log) => adapter.ensureSqlFiles!(dir, driverResult, log)
            : undefined,
        finalizeSecurityPosture: adapter.finalizeSecurityPosture
            ? (driverResult) => adapter.finalizeSecurityPosture!(driverResult)
            : undefined,
        readTablesSchemaVersion: adapter.readTablesSchemaVersion
            ? (driverResult) => adapter.readTablesSchemaVersion!(driverResult)
            : undefined,
        stampTablesSchemaVersion: adapter.stampTablesSchemaVersion
            ? (version, driverResult) => adapter.stampTablesSchemaVersion!(version, driverResult)
            : undefined,
        getAdmin: adapter.getAdmin
    };
}

/**
 * Build a driver for one data source.
 *
 * Only the default source receives the bundle's Drizzle schema, which is now a
 * diagnostic rather than a description: every adapter reads its tables out of
 * the database it is connected to, and this is what the boot-time check
 * compares against to say the committed `schema.generated.ts` has fallen
 * behind. The default source is where the generated file's tables live, and a
 * secondary source's stale-file warning is not worth handing a second adapter a
 * module describing a database it is not connected to.
 */
export async function initializeDataSource(
    source: ResolvedDataSourceConfig,
    schema: BundleSchema | undefined,
    resolveFrom: string[] = []
): Promise<InitializedDataSource> {
    const { createConnection, createAdapter, packageDir } = await importDriver(source.driverPackage, resolveFrom);
    const driverVersion = packageDir ? readPackageVersion(packageDir) : undefined;

    // Every in-tree caller passes `undefined` for the connection's own schema —
    // drizzle only needs it for the relational query API, which the drivers do
    // not use, and passing the grouped bundle schema here would register
    // "tables"/"enums"/"relations" as if they were table names.
    const connection = createConnection(
        source.connectionString,
        undefined,
        source.pooled ? { ...source.poolConfig, pooled: true } : source.poolConfig
    );

    const adapter = createAdapter({
        connection: connection.db,
        connectionString: connection.connectionString ?? source.connectionString,
        // Branching and cross-database SQL hold session advisory locks: never
        // through a transaction-mode pooler when a direct URL is known.
        adminConnectionString: source.adminConnectionString || source.directConnectionString || source.connectionString,
        readConnectionString: source.readConnectionString,
        directConnectionString: source.directConnectionString,
        ...(source.pooled ? { pooled: true } : {}),
        ...(source.poolConfig ? { poolConfig: source.poolConfig } : {}),
        ...(source.isDefault && schema ? { schema } : {})
    });

    logger.info("Initialized data source", {
        key: source.key,
        engine: source.engine,
        driver: source.driverPackage,
        driverVersion
    });

    return {
        key: source.key,
        engine: source.engine,
        driverPackage: source.driverPackage,
        driverVersion,
        bootstrapper: adapterToBootstrapper(adapter, source.key, source.isDefault),
        connection
    };
}

/**
 * Build drivers for every resolved data source.
 *
 * Sequential on purpose: a failure on the second source should not leave a
 * half-opened pool from a third racing behind it, and the log then reads in the
 * order a human would expect.
 */
export async function initializeDataSources(
    sources: ResolvedDataSourceConfig[],
    schema: BundleSchema | undefined,
    resolveFrom: string[] = []
): Promise<InitializedDataSource[]> {
    const initialized: InitializedDataSource[] = [];
    try {
        for (const source of sources) {
            initialized.push(await initializeDataSource(source, schema, resolveFrom));
        }
    } catch (err) {
        // Close whatever did open, so a failed boot does not hold connections
        // against the database while the container restarts.
        await Promise.allSettled(
            initialized.map(s => s.connection.pool?.end())
        );
        throw err;
    }
    return initialized;
}
