import fs from "fs";
import path from "path";
import { type Server } from "http";
import { Hono } from "hono";
import { runtimeSecureHeaders } from "./security-headers";
import { createRuntimeHttpServer } from "./http-server";
import { getRequestListener } from "@hono/node-server";
import {
    DEFAULT_DATA_SOURCE_KEY,
    parseEnvBoolean,
    type DataSourceDefinition,
    type InitializedDriver,
    type StorageSourceDefinition
} from "@corabase/types";
import { createDataSourceRegistry, isSchemaDefinitionError, resolveDataSource } from "@corabase/common";
import { loadBundleResourceGraph } from "./resource-loading.js";
import { assertEveryKindBindable } from "./resource-resolvers.js";
import {
    graphToDataSources,
    graphToStorageSources
} from "./resource-adapters.js";

import { createCorabaseBackend } from "../backend/create-backend";
import { aliasLegacyEnvironment } from "../legacy-env";
import { setDefaultBackend } from "../backend/default-backend";
import type { CorabaseBackendInstance } from "../init";
import { installUnhandledRejectionHandler } from "../init/process-safety";
import type { HonoEnv } from "../api/types";
import { installRootErrorHandler } from "../api/root-error-handler";
import { describeCauseChain, logger, type Logger } from "../utils/logger";
import { serveSPA } from "../serve-spa";
import { installShutdownHandlers } from "../init/shutdown";
import { listenWithPortRetry, cleanupDevPortFile } from "../utils/dev-port";

import { bootEnvExtension, loadBootEnv, resolveCorsOptions, resolveEnableSwagger, type CorabaseBootEnv } from "./env";
import { runtimeCors } from "./runtime-cors";
import { numericEnvVar } from "../env";
import { resolveRole, RoleConfigurationError } from "./role";
import { resolveProvisionOnly } from "./provision-only";
import { installEsmResolveCache, preservesSymlinks } from "./esm-resolve-cache";
import { shareCompatiblePackages } from "./shared-packages";

// Where it has always been importable from. It has a module of its own now, so
// `check:chart` can ask it about a rendered unit without loading the boot.
export { resolveProvisionOnly };
import { FunctionSelectionError } from "../functions/selection";
import { FilesFailedToLoadError } from "../utils/load-failure";
import { isSchemaLoadError, loadBackendSchema } from "../schema/load-schema";
import {
    BundleError,
    createZeroCodeBundle,
    loadBundle,
    loadBundleProjectExports,
    loadBundleSchema,
    MANIFEST_FILENAME,
    readBundleManifest,
    type LoadedBundle
} from "./bundle";
import { resolveDataSources, resolveStorageSources, type EnvBag } from "./sources";
import {
    createStaticRouteResolver,
    planStaticAppMounts,
    serveStaticAppRoutes,
    staticAppsShadowedByApi,
    staticRoutesShadowedByApi
} from "./static-routing";
import { bundleResolutionRoots, initializeDataSources, probeDataSource, type InitializedDataSource } from "./driver";
import { resolveRlsAuditOptions } from "./rls-audit-option";
import { findProjectRoot } from "../schema-edit/project-root";
import { resolveAuthOptions, resolveLiveSchemaOptions } from "./options";
import { createMetricsRoutes, createMetricsMiddleware } from "../metrics";
import { recordPoolWaits } from "../metrics/pool-wait";
import { recordRealtimeCounts } from "../metrics/realtime";
import { recordScheduledWork } from "../metrics/scheduled-work";
import { recordDatabasePools, startDatabaseProbe, type MeteredSource } from "../metrics/database";
import { fetchBundle, shouldFetchBundle, usableBundleFallback, dedupeRuntimePackages, imageModulesDir, BUNDLE_URL_ENV, BUNDLE_TOKEN_ENV, BUNDLE_FETCH_DIR_ENV } from "./fetch-bundle.js";
import { describeDriverSkew, readRuntimeVersion, schemaRecoveryGuidance } from "./version-skew";
import { describeDatabase, recordSchemaChanges, renderSchemaChangeScript, type SchemaChangeRecorder } from "./schema-change-recorder";
import { provisionFirstUseTables } from "./provision";
import { storagePoliciesFromEnv } from "../storage/policy-rules";

/** A running runtime, and the handle to stop it. */
export interface BootedRuntime {
    app: Hono<HonoEnv>;
    server: Server;
    backend: CorabaseBackendInstance;
    bundle: LoadedBundle;
    env: CorabaseBootEnv;
    /** The port actually bound, which in development may not be the one asked for. */
    port: number;
    dataSources: InitializedDataSource[];
    shutdown: () => Promise<void>;
}

/**
 * Whether this process is the one that provisions the database schema.
 *
 * Separate from `CORABASE_MIGRATE_ON_BOOT` on purpose. That variable answers
 * "does this deployment create its own schema at boot"; this answers "is this
 * *process* the one that does it", which only becomes a question once a
 * deployment boots the same bundle more than once.
 */
export interface SchemaProvisioningOptions {
    /** Default `true`. `false` leaves every DDL statement to another process. */
    provision?: boolean;
}

export interface BootOptions {
    /** Bundle directory. Defaults to `CORABASE_BUNDLE` or `./dist-bundle`. */
    bundleDir?: string;
    /**
     * Boot directly in zero-code BaaS mode without requiring a compiled
     * project bundle (`manifest.json`). When omitted, booting with no
     * explicit `bundleDir`, `CORABASE_BUNDLE`, or `CORABASE_BUNDLE_URL` and no
     * `./dist-bundle/manifest.json` on disk also enters zero-code BaaS mode.
     */
    zeroCode?: boolean;
    /**
     * A bundle that has already been resolved.
     *
     * `cora dev` passes one built from source (see `createSourceBundle`), so
     * development and production run the identical boot path rather than two
     * implementations that drift apart.
     */
    bundle?: LoadedBundle;
    /**
     * Directory containing a prebuilt standalone Corabase Studio SPA to serve
     * at `/_studio`. Falls back to `CORABASE_STUDIO_DIR` or `/studio` when
     * `CORABASE_STUDIO` is not `"false"`.
     */
    studioDir?: string;
    /** Skip binding a port. Used by tests that drive `app.fetch` directly. */
    listen?: boolean;
    /** Install SIGTERM/SIGINT handlers. Off for tests. */
    handleSignals?: boolean;
    /**
     * Whether this process provisions the collection schema and its RLS
     * policies at boot. Default `true` — the behaviour every deployment has.
     *
     * Set `false` on a process that is one of several booting the same bundle
     * against the same database. `CREATE … IF NOT EXISTS` reads the catalog and
     * then writes to it non-atomically, so peers starting together do collide;
     * exactly one owner is cheaper and more legible than N racing and retrying.
     *
     * Independent of `CORABASE_MIGRATE_ON_BOOT`, which answers a different
     * question — whether *this deployment* provisions its schema at boot at all,
     * rather than which of its processes does.
     */
    provisionSchema?: boolean;
    /**
     * A bundle already on disk to fall back to if the fetch fails.
     *
     * Set by the container entrypoint when it decides to re-fetch a bundle that
     * is *already there* — see `STALE_ON_DISK` in `infra/docker/entrypoint.mjs`.
     * Without it, a failed download means the runtime dies holding a complete,
     * working bundle it was told to ignore.
     *
     * Only consulted when the fetch throws. A successful fetch always wins,
     * because preferring the freshly-downloaded copy is the entire point of the
     * staleness check.
     */
    bundleFallbackDir?: string;
}

/**
 * Boot a Corabase runtime from a built bundle.
 *
 * This is the entrypoint the official container image runs, and it is the same
 * code path a self-hosted deployment uses — there is no separate "platform"
 * runtime. Everything it does was previously the responsibility of a
 * hand-written `backend/src/index.ts` in every project: wiring CORS and security
 * headers, opening database connections, resolving storage, mounting health and
 * metrics, serving the client bundle, and shutting all of it down cleanly.
 *
 * Moving it here is what makes a project's *code* separable from the *engine*
 * that runs it: the bundle can then be handed to a newer runtime without being
 * rebuilt, which is the precondition for patching a fleet.
 */
export async function bootFromBundle(options: BootOptions = {}): Promise<BootedRuntime> {
    // `REBASE_*` → `CORABASE_*` before the first read below (`CORABASE_BUNDLE`,
    // `CORABASE_BUNDLE_URL`, the static path's variables), not only when the
    // environment is validated: a host that sets a legacy name after importing
    // this package would otherwise boot the wrong bundle, or none.
    aliasLegacyEnvironment();

    // Serverless platforms have no init container, so there may be nothing on
    // disk yet. `CORABASE_BUNDLE_URL` means "download it first"; an explicit
    // bundle path always wins, because a platform that mounted one AND set a URL
    // is mid-migration between the two and the local copy is definitely there.
    //
    // This runs on EVERY cold start — a scale-from-zero, an instance recycled
    // after an hour idle — which is why the URL it is given is a stable endpoint
    // rather than a signed one that would have expired.
    let fetchedDir: string | undefined;
    if (!options.zeroCode && !options.bundleDir && !options.bundle && shouldFetchBundle()) {
        try {
            fetchedDir = await fetchBundle({
                url: process.env[BUNDLE_URL_ENV]!,
                token: process.env[BUNDLE_TOKEN_ENV],
                destination: process.env[BUNDLE_FETCH_DIR_ENV] || undefined
            });
        } catch (error) {
            // A failed download must not throw away a bundle that is sitting
            // right there.
            //
            // The entrypoint re-fetches when the tree on disk cannot be shown to
            // match the URL — including when it carries no source marker at all,
            // which is every tenant provisioned before the marker existed. On
            // those, this was the first time the fetch path had ever run, and it
            // does not work: runtime 1.19.0 took rebase-growth from serving fine
            // to failing every rollout with two log lines and no stack trace,
            // while a complete bundle sat unused at /bundle.
            //
            // Falling back is strictly better than the alternative on offer. The
            // risk the staleness check guards against is serving code older than
            // the deploy just uploaded; the risk here is serving nothing at all.
            // So: serve what we have, and say loudly that it may be stale.
            const fallback = usableBundleFallback(options.bundleFallbackDir);
            if (!fallback) throw error;

            logger.error(
                "Could not fetch the bundle, so the copy already on disk is being served — "
                + "it may be older than the deployment that started this pod. "
                + `Fetch error: ${error instanceof Error ? error.message : String(error)}`,
                { url: process.env[BUNDLE_URL_ENV], fallback }
            );
            fetchedDir = fallback;
        }
    }

    const explicitBundleDir = options.bundleDir || fetchedDir || process.env.CORABASE_BUNDLE;
    const defaultBundleDir = path.resolve(process.cwd(), "dist-bundle");
    const useZeroCode = options.zeroCode === true
        || (!options.bundle && !explicitBundleDir && !fs.existsSync(path.join(defaultBundleDir, "manifest.json")));

    const bundleDir = explicitBundleDir || (useZeroCode ? process.cwd() : defaultBundleDir);

    // Collapse any second copy of a runtime package the bundle brought with it,
    // before anything is loaded out of that bundle.
    //
    // Here rather than in the install, because the install is only one of the
    // four ways a bundle gets here — an explicit `bundleDir`, a vendored tree, a
    // restart onto an already-installed one and the post-fetch-failure fallback
    // all reach this line having installed nothing. A duplicate does not fail as
    // a resolution error, it fails as divergent module state: two copies of
    // `@corabase/types` each register kind `database` into one process-wide
    // registry, and the second registration throws if the two specs disagree by
    // so much as an added `optionKeys` entry. Which surfaces at the driver
    // import, naming the driver.
    //
    // A no-op outside a container image, where there is no second copy to
    // collapse, and a no-op on a bundle the entrypoint already stitched.
    if (!useZeroCode) {
        // The manifest first: a bundle this runtime refuses (another runtime
        // contract, a format it does not read) is refused with its tree as it
        // arrived. The dedupe replaces a vendored `@rebasepro/server` with a
        // link into this image, and a contract-2 bundle rewritten that way no
        // longer runs on the contract-2 image the refusal sends it back to.
        // `loadBundle` reports a directory with no manifest, below.
        if (!options.bundle && fs.existsSync(path.join(bundleDir, MANIFEST_FILENAME))) {
            readBundleManifest(bundleDir);
        }
        dedupeRuntimePackages(bundleDir, imageModulesDir());
        // drizzle-orm: the bundle's imports load the image's copy when it is a
        // version the bundle could have installed, so a pod holds one copy.
        // Before the bundle is loaded for the same reason as the line above.
        for (const decision of shareCompatiblePackages(bundleDir, imageModulesDir(), preservesSymlinks(process.execArgv, process.env.NODE_OPTIONS))) {
            logger.info(decision.shared
                ? "The bundle uses the runtime's copy of a package it also installed"
                : "The bundle keeps its own copy of a package: the runtime's copy is not a version the bundle could have installed", { ...decision });
        }
    }

    // The bundle is located before the environment is validated, because
    // pointing at the wrong directory is the likeliest first-run mistake, and
    // "no bundle here, build one" is far more useful than being told
    // DATABASE_URL is missing — which it also is, but only because nothing has
    // been set up yet.
    const bundle = options.bundle ?? (useZeroCode ? createZeroCodeBundle(bundleDir) : loadBundle(bundleDir));
    if (bundle.isZeroCode) {
        logger.info("Booting in zero-code BaaS mode (no project bundle; schema is served live from PostgreSQL)");
    }

    // Where dev-only state (the port file, the MCP discovery file) lives. A
    // source boot runs from the project root; a built bundle sits inside it.
    const devRoot = process.env.CORABASE_DEV_PROJECT_ROOT || process.cwd();
    logger.debug("Loaded bundle", {
        app: bundle.manifest.app,
        kind: bundle.manifest.kind,
        schemaVersion: bundle.manifest.schemaVersion,
        builtAgainst: bundle.manifest.runtime?.builtAgainst
    });

    // A `static` bundle is a built SPA and nothing else — no collections, no data
    // sources, no database. It runs on this same image so a project's frontend
    // and admin apps are just more bundles, deployed and scaled independently of
    // the backend. Handled BEFORE `loadBootEnv`, which requires DATABASE_URL and
    // JWT_SECRET — a static app needs neither, and demanding them would be the
    // one thing that could stop a folder of assets from being served.
    if (bundle.manifest.kind === "static") {
        return bootStaticApp(bundle, devRoot, options);
    }

    const env = loadBootEnv();
    const isProduction = env.NODE_ENV === "production";

    // What this process is. Resolved before anything is built, because a role
    // that cannot boot must say so at once rather than after opening a pool and
    // half-mounting a server.
    const runtimeRole = resolveRole(env);

    // Whether this run provisions and stops rather than serving: the shape a
    // migration step takes. Decided once, here, because the refusals below, the
    // timers, the first-use tables and the socket at the end all ask it.
    // `listen: false` is not one: it is how a test drives a runtime in-process.
    const provisionOnlyRun = resolveProvisionOnly(process.env);
    if (!env.CORABASE_PROVISION && provisionOnlyRun) {
        throw new RoleConfigurationError(
            "CORABASE_PROVISION=false and CORABASE_PROVISION_ONLY=true ask for a provisioning run that may not provision.",
            "Unset CORABASE_PROVISION on the run that provisions — the migration step your change process runs — " +
            "and keep CORABASE_PROVISION=false on the processes that serve."
        );
    }
    const sqlOut = env.CORABASE_PROVISION_SQL_OUT?.trim() || undefined;
    if (sqlOut) {
        if (!provisionOnlyRun) {
            throw new RoleConfigurationError(
                "CORABASE_PROVISION_SQL_OUT is written by a provisioning run, and this process serves.",
                "Set CORABASE_PROVISION_ONLY=true beside it: the run provisions, writes the SQL it executed, and exits."
            );
        }
        if (!env.CORABASE_PROVISION) {
            throw new RoleConfigurationError(
                "CORABASE_PROVISION_SQL_OUT records the schema changes a run makes, and CORABASE_PROVISION=false makes none.",
                "Unset CORABASE_PROVISION on the run that records."
            );
        }
        // Before anything touches the database: a path that cannot be written
        // must not be discovered after the changes it was meant to record.
        try {
            fs.writeFileSync(sqlOut, "");
        } catch (err) {
            throw new RoleConfigurationError(
                `CORABASE_PROVISION_SQL_OUT="${sqlOut}" cannot be written: ${err instanceof Error ? err.message : String(err)}`,
                "Point it at a file in a directory that exists and that this process can write."
            );
        }
    }

    // Live schema editing from this bundle — off unless the environment names
    // a repository to commit to. Resolved here, beside the role, so a target
    // that is named but unusable stops the boot before a pool is opened.
    const liveSchema = resolveLiveSchemaOptions(env);
    if (runtimeRole.role !== "all") {
        logger.info(`Runtime role: ${runtimeRole.role}`, {
            provisionsSchema: runtimeRole.provisionSchema,
            ...runtimeRole.ownership
        });
    }

    // ── Declarations ─────────────────────────────────────────────────────────
    // `storageAuthorize` (backend/storage) and global table `hooks`
    // (backend/hooks). A module still exporting the replaced resource keys is
    // refused inside, by name, rather than booted with its declarations
    // ignored: a silent "your buckets are gone" would surface as 500s on the
    // storage routes and nothing else.
    const projectExports = await loadBundleProjectExports(bundle);

    // The tables, before any connection opens: a schema that does not compile
    // (no `rls`, an `"inherit"` without `defaultRls`, an unexported table…)
    // refuses the boot here, with every problem named. A built bundle's layout
    // is vouched for by its format; a source boot is checked for a leftover
    // config/collections.
    const loadedSchema = bundle.tablesDir
        ? await loadBackendSchema(bundle.tablesDir, bundle.isSource ? {} : { projectRoot: false })
        : undefined;

    // One source of truth, evaluated. There is no merge left to do: the graph
    // is built from the declarations in the project's own code, and the
    // committed corabase.resources.json is for readers that do not run it.
    const resourceGraph = await loadBundleResourceGraph(bundle);
    // Before any kind is picked out of it: a kind this runtime has no resolver
    // for is refused here by name, not filtered out by the adapters below.
    assertEveryKindBindable(resourceGraph);
    const graphDataSources = graphToDataSources(resourceGraph);
    const graphStorageSources = graphToStorageSources(resourceGraph);
    const dataSourceDefs: DataSourceDefinition[] | undefined =
        graphDataSources.length > 0 ? graphDataSources : undefined;
    const storageSourceDefs: StorageSourceDefinition[] | undefined =
        graphStorageSources.length > 0 ? graphStorageSources : undefined;

    // ── Databases ────────────────────────────────────────────────────────────
    const resolvedSources = resolveDataSources(process.env, dataSourceDefs);
    const schema = await loadBundleSchema(bundle);
    const driverRoots = bundleResolutionRoots(bundle.dir);
    // Before any connection opens: an audit that was asked for and cannot run
    // is refused here, not after the pools are up.
    const rlsAudit = await resolveRlsAuditOptions(env, driverRoots);
    const dataSources = await initializeDataSources(resolvedSources, schema, driverRoots);
    warnOnDriverSkew(dataSources, readRuntimeVersion(driverRoots));
    // Installed while the pools are still empty — a `pg.Pool` connects lazily —
    // so the first statement of the run is already on the record.
    let schemaChangeRecorder: SchemaChangeRecorder | undefined;
    if (sqlOut) {
        const unrecordable = dataSources.filter(source => typeof source.connection.pool?.connect !== "function");
        if (unrecordable.length > 0) {
            throw new RoleConfigurationError(
                `CORABASE_PROVISION_SQL_OUT cannot record data source ${unrecordable.map(source => `"${source.key}"`).join(", ")}: ` +
                "its driver hands back no connection pool to observe.",
                "Recording is for SQL drivers that pool their connections, as the Postgres driver does."
            );
        }
        schemaChangeRecorder = recordSchemaChanges(dataSources.map(source => source.connection.pool ?? {}));
    }

    // ── HTTP ─────────────────────────────────────────────────────────────────
    const app = new Hono<HonoEnv>();

    // Before any middleware, so that a throw *in* a middleware is caught too.
    // Without this the envelope existed only on the data and functions routers,
    // and everything else — an auth route, a storage route, a middleware —
    // answered Hono's default: `500 Internal Server Error` as `text/plain`,
    // which a client parsing `error.code` cannot read at all.
    installRootErrorHandler(app);

    // Static app routes, ahead of every other middleware: a request one of
    // them matches is answered by dispatching it again as the function's own
    // URL, which passes it through everything below exactly once. Only where
    // the static apps are served, and nothing at all for a bundle that
    // declares no route. See `serveStaticAppRoutes`.
    const staticRoutes = env.CORABASE_SERVE_STATIC
        ? createStaticRouteResolver(bundle.staticApps, env.CORABASE_BASE_PATH)
        : undefined;
    if (staticRoutes) app.use("/*", serveStaticAppRoutes(app, staticRoutes));

    // Preflights only: a plain OPTIONS reaches its route (TUS capabilities).
    app.use("/*", runtimeCors(resolveCorsOptions(env)));
    app.use("/*", runtimeSecureHeaders({ hstsIncludeSubDomains: env.CORABASE_HSTS_INCLUDE_SUBDOMAINS }));

    // Classified against the configured base path, not a hardcoded "/api" — a
    // project on a different base path would otherwise label every request
    // "other" and the per-surface breakdown would silently be empty.
    const metrics = env.CORABASE_METRICS
        ? createMetricsMiddleware(env.CORABASE_BASE_PATH)
        : undefined;
    /** Stops the 30 s database probe, started with the metrics routes below. */
    let stopDatabaseProbe: (() => void) | undefined;
    if (metrics) {
        app.use("/*", metrics.middleware);
        // How long each query waited for a connection, per data source: the
        // queue that write callbacks holding connections build. See
        // `metrics/pool-wait.ts`.
        recordPoolWaits(metrics.registry, dataSources);
    }

    const server = createRuntimeHttpServer(getRequestListener(app.fetch));

    // ── Backend ──────────────────────────────────────────────────────────────
    const storage = resolveBootStorage(bundle, process.env, storageSourceDefs, isProduction);

    // ── Schema ───────────────────────────────────────────────────────────────
    //
    // Collection tables and their RLS policies are created by
    // `createCorabaseBackend`, as its `provision` option says, not here. This is
    // where that used to live, and living here was the bug: it meant managed
    // tenants got provisioned and every app that boots by calling the backend
    // directly — its own image, `runtimeMode: custom` — got nothing, came up
    // serving sign-in, and 500'd every data route. Provisioning belongs in the
    // function both paths go through. See ../boot/provision.
    //
    // What stays here is the one diagnosis that needs the bundle to make: a
    // build that produced a config package with no collections directory looks,
    // from inside the runtime, exactly like a project that declared nothing.
    warnOnUnusableBundleShape(bundle);

    // ── Backend ──────────────────────────────────────────────────────────────
    //
    // The same public steps `initializeCorabaseBackend` is made of, written out
    // because this process decides two of them itself: what it provisions
    // (from `CORABASE_ROLE`) and where its health routes sit around the mount.
    //
    // The image is one project's whole backend — on the managed runtime,
    // usually its only instance — so one floating promise in a function file
    // must not end it. See `init/process-safety.ts`.
    installUnhandledRejectionHandler();

    const ownsSchema = options.provisionSchema ?? runtimeRole.provisionSchema;
    const createdBackend = await createCorabaseBackend({
        // One process provisions. A process that does not own the schema still
        // keeps the framework's own tables current, as every process always
        // has; only the collection schema and change capture are left to the
        // owner. `CORABASE_MIGRATE_ON_BOOT=none` turns the collection schema off
        // on top of this, where the DDL runs. `CORABASE_PROVISION=false` turns
        // off everything, the framework's own tables included.
        provision: !env.CORABASE_PROVISION ? false : ownsSchema ? true : { tables: false, realtime: false },
        // The schema hooks run before any driver initializes, so they need a
        // stand-in for the result they are declared to take. This path has one
        // — the coordinator opened the connection itself — and passes it
        // because a driver written before the argument became optional reads
        // `driverResult.internals` unconditionally. Wrapping matters: passed
        // bare, it type-checks through any cast and then dies inside the driver
        // on `undefined.db`.
        provisioningDriverResult: dataSources[0]
            ? ({ internals: dataSources[0].connection } as InitializedDriver)
            : undefined,
        // Served from the definitions loaded above; the directory is what the
        // schema editor rewrites on a source boot.
        tables: loadedSchema?.defs,
        defaultRls: loadedSchema?.defaultRls,
        // The SQL functions the same index exports with `defineRpc`.
        rpc: loadedSchema?.rpc,
        schemaDir: bundle.tablesDir,
        functionsDir: bundle.functionsDir,
        cronsDir: bundle.cronsDir,
        // The presentation the frontend ships, for the server's views.
        uiConfigFile: bundle.uiConfigFile,
        // The project's backend/sql, applied after auth and before policies.
        sqlDir: bundle.sqlDir,
        requireFilesLoaded: env.CORABASE_REQUIRE_FILES_LOADED,
        surfaces: runtimeRole.surfaces,
        ownership: runtimeRole.ownership,
        functionsSelection: runtimeRole.functionsSelection,
        functionsUpstream: runtimeRole.functionsUpstream,
        bootstrappers: dataSources.map(s => s.bootstrapper),
        storage,
        // Per-object access control: rules from the environment (the form a
        // console edits), then the project's own `storageAuthorize`, consulted
        // for a key no rule covers.
        storagePolicies: storagePoliciesFromEnv(env.STORAGE_POLICIES),
        storageAuthorize: projectExports.storageAuthorize,
        storagePublicRead: env.STORAGE_PUBLIC_READ,
        storageRenditionCache: { enabled: env.STORAGE_RENDITION_CACHE },
        storageInsecureAllowAnyAuthenticated: env.STORAGE_ALLOW_ANY_AUTHENTICATED,
        storageDownloadTokenTtl: env.STORAGE_DOWNLOAD_TOKEN_TTL,
        hooks: projectExports.hooks,
        auth: resolveAuthOptions(env),
        history: env.CORABASE_HISTORY,
        push: env.CORABASE_PUSH,
        rlsAudit,
        enableSwagger: resolveEnableSwagger(env),
        compression: env.CORABASE_COMPRESSION,
        maxBodySize: env.CORABASE_MAX_BODY_SIZE,
        logging: env.LOG_LEVEL ? { level: env.LOG_LEVEL } : undefined,
        // CORS is installed above, before this call.
        corsHandled: true,
        // Published by the contract endpoint, so a client generated in another
        // repository can tell whether it is built against this schema.
        // Empty for a source boot: nothing was built, so the runtime computes a
        // version from the compiled tables instead of quoting one.
        schemaVersion: bundle.manifest.schemaVersion || undefined,
        runtimeVersion: bundle.manifest.runtime?.builtAgainst,
        // The schema editor rewrites collection *source* files. A bundle holds
        // compiled output, so there is nothing it could meaningfully edit —
        // and a running deployment is the last place that should be possible.
        //
        // But this same call also serves the *source* boot that `cora dev`
        // runs, where the schema files are right there, and `false` there
        // greyed out "Edit collections" on every scaffold — with no reason
        // anywhere on screen, while the docs said the editor rewrites your
        // TypeScript. `undefined` is not "on": it hands the decision back to
        // `createCorabaseBackend`, which already weighs `schemaDir`,
        // `baas` mode and `NODE_ENV`, and reports whichever of those said no.
        schemaEditor: bundle.isSource ? undefined : false,
        // The one way a bundle edits its schema: through a repository it names
        // (`CORABASE_LIVE_SCHEMA_REPOSITORY`), never the compiled files beside it.
        // Undefined unless set, which leaves the boot exactly as it was.
        liveSchema
    });
    // The process serves this one backend: the module-level API — `corabase`
    // in a function file outside a request, the JWT helpers, topics — answers
    // for it, as it does under `initializeCorabaseBackend`.
    setDefaultBackend(createdBackend);
    createdBackend.mount(app, { basePath: env.CORABASE_BASE_PATH });
    await createdBackend.attachRealtime(server);
    // Not on a run that provisions and exits: `start()` is timers and workers —
    // cron, the job queue, the hourly sweeps — and a migration step has no
    // business running the project's jobs. Their tables are made below
    // instead, deterministically, rather than by whichever first tick happened
    // to land before the process exited.
    if (!provisionOnlyRun) createdBackend.start();
    // This process owns the server, so the backend's shutdown drains and
    // closes it — the signal handlers and `BootedRuntime.shutdown` rely on it.
    const backend: CorabaseBackendInstance = {
        ...createdBackend,
        shutdown: (timeoutMs, shutdownOptions) => createdBackend.shutdown(timeoutMs, { server, ...shutdownOptions })
    };

    // Restrict metric labels to tables that exist, now that they do.
    metrics?.setKnownCollections(backend.getTableDescriptors().map(table => table.slug));

    // ── Health ───────────────────────────────────────────────────────────────
    // Not part of the backend's `mount()` because it sits outside `basePath`:
    // orchestrators probe `/health`, not `/api/health`.
    //
    // Registered under `basePath` as well, because every other route a developer
    // touches is there and `/api/health` answering 404 reads as "the server is
    // broken" rather than "that is not where health lives". An orchestrator keeps
    // probing the bare path; a person gets an answer wherever they look first.
    const healthPaths = ["/health", `${(env.CORABASE_BASE_PATH || "/api").replace(/\/$/, "")}/health`];
    for (const healthPath of [...new Set(healthPaths)]) app.get(healthPath, async (c) => {
        const result = await backend.healthCheck();

        // `backend.healthCheck()` probes the default driver only. With several
        // databases configured, that would report a healthy server while every
        // collection routed to an unreachable secondary returns 500 — an
        // orchestrator would keep sending it traffic.
        const secondaries = await Promise.all(
            dataSources
                .filter(source => source.key !== DEFAULT_DATA_SOURCE_KEY)
                .map(async source => ({
                    key: source.key,
                    result: await probeDataSource(source)
                }))
        );

        const unhealthy = secondaries
            .filter(source => source.result && !source.result.healthy)
            .map(source => ({ key: source.key,
                error: source.result?.error }));
        const healthy = result.healthy && unhealthy.length === 0;

        // `/health` is unauthenticated — it has to be, an orchestrator probe
        // carries no credential — and the driver's own error text is not
        // written for strangers: a failed connection quotes the host, the port,
        // the database name and the role. That is the shape of a deployment,
        // handed to whoever asks, at the moment it is least able to defend
        // itself.
        //
        // So the verdict is public and the reason is not. An operator reading
        // the logs sees everything; the probe sees "ok" or "degraded", plus
        // which data source is degraded, which is what a probe acts on.
        const verbose = process.env.NODE_ENV !== "production";
        if (!healthy) {
            logger.error("Health check degraded", {
                details: result.details,
                dataSources: unhealthy
            });
        }

        return c.json({
            status: healthy ? "ok" : "degraded",
            latencyMs: result.latencyMs,
            ...(verbose && result.details ? { details: result.details } : {}),
            ...(unhealthy.length > 0
                ? {
                    dataSources: verbose
                        ? unhealthy
                        : unhealthy.map(source => ({ key: source.key }))
                }
                : {})
        }, healthy ? 200 : 503);
    });

    // Liveness vs readiness: `/health` touches the database, so a database blip
    // would make an orchestrator kill an otherwise healthy process. `/livez`
    // answers "is this process running", which is the question a liveness probe
    // is actually asking.
    app.get("/livez", (c) => c.json({ status: "ok" }));

    // ── Metrics ──────────────────────────────────────────────────────────────
    if (metrics) {
        if (!env.CORABASE_METRICS_TOKEN) {
            logger.warn(
                "Metrics are enabled without CORABASE_METRICS_TOKEN — /metrics is readable by anyone " +
                "who can reach this port. Set a token, or keep the port on a private network."
            );
        }
        // Each source's pools at every scrape, and a sample of the server
        // behind it every 30 s — see `metrics/database.ts`.
        const meteredSources: MeteredSource[] = dataSources.map((source, index) => ({
            key: source.key,
            pool: source.connection.pool,
            admin: () => backend.driverRegistry.get(source.key)?.admin ?? (index === 0 ? backend.driver.admin : undefined)
        }));
        recordDatabasePools(metrics.registry, meteredSources);
        stopDatabaseProbe = startDatabaseProbe(metrics.registry, meteredSources);
        // The sampler records per-minute request deltas from this registry.
        const registry = metrics.registry;
        backend.metricsHistory?.countRequestsFrom(() => registry.requestTotalsBySurface());
        // Cron jobs and job workers stop while a project sleeps; the platform
        // reads these to refuse sleep or warn — see `metrics/scheduled-work.ts`.
        recordScheduledWork(metrics.registry, backend.cronScheduler, backend.jobQueue);
        recordRealtimeCounts(metrics.registry, backend.realtimeService);
        app.route("/metrics", createMetricsRoutes(
            metrics.registry,
            env.CORABASE_METRICS_TOKEN,
            backend.metricsHistory?.read,
            backend.metricsHistory?.readBatch
        ));
    }

    // ── Static assets ────────────────────────────────────────────────────────
    // Mounted last: each app's `serveSPA` ends in a catch-all under its own
    // prefix, so anything registered after it would never be reached — and
    // for the same reason every route above answers on every hostname, an
    // app's own included.
    //
    // `bundle.staticApps` arrives longest-path-first, which puts the "/"-rooted
    // app last. Ordering alone is not enough, though — every app also declines
    // what its siblings own, or a miss under "/admin" would be answered with
    // the site's index.html at the admin's URL. `planStaticAppMounts` decides
    // which rule does that.
    // ── Built-in Corabase Studio Console at `/_studio` ─────────────────────────
    // Mounted automatically when a prebuilt Studio bundle exists on disk
    // (`options.studioDir`, `CORABASE_STUDIO_DIR`, or `/studio` in the Docker
    // image) and `CORABASE_STUDIO` is not explicitly `"false"`.
    const studioEnabled = process.env.CORABASE_STUDIO?.trim().toLowerCase() !== "false";
    const studioCandidates = [
        options.studioDir,
        process.env.CORABASE_STUDIO_DIR?.trim(),
        "/studio",
        path.resolve(process.cwd(), "packages/studio/dist-standalone"),
        path.resolve(process.cwd(), "node_modules/@corabase/studio/dist-standalone")
    ].filter((d): d is string => Boolean(d));
    const resolvedStudioDir = studioEnabled
        ? studioCandidates.find((dir) => fs.existsSync(path.join(dir, "index.html")))
        : undefined;
    if (resolvedStudioDir) {
        logger.info("Serving built-in Studio console at /_studio", { path: resolvedStudioDir });
        serveSPA(app, {
            frontendPath: resolvedStudioDir,
            basePath: "/_studio",
            apiBasePath: env.CORABASE_BASE_PATH,
            excludePaths: ["/health", "/livez", "/metrics", "/.well-known"],
            spa: true
        });
    }

    if (env.CORABASE_SERVE_STATIC) {
        for (const shadowed of staticAppsShadowedByApi(bundle.staticApps, env.CORABASE_BASE_PATH)) {
            logger.error(
                `Static app at ${shadowed.path} is under the API's base path ${env.CORABASE_BASE_PATH} ` +
                "(CORABASE_BASE_PATH), so it is never served. Move the app in corabase.json, or the API with CORABASE_BASE_PATH."
            );
        }
        for (const { app: staticApp, route } of staticRoutesShadowedByApi(bundle.staticApps, env.CORABASE_BASE_PATH)) {
            logger.error(
                `Static app at ${staticApp.path} routes ${route.path} to the function "${route.function}", under the API's ` +
                `base path ${env.CORABASE_BASE_PATH} (CORABASE_BASE_PATH), so the route is never served. Move the route in ` +
                "corabase.json, or the API with CORABASE_BASE_PATH."
            );
        }
        for (const { app: staticApp, siblingPaths, owns } of planStaticAppMounts(bundle.staticApps)) {
            logger.info("Serving static assets", {
                path: staticApp.dir,
                at: staticApp.path,
                ...(staticApp.host ? { host: staticApp.host } : {})
            });
            serveSPA(app, {
                frontendPath: staticApp.dir,
                basePath: staticApp.path,
                apiBasePath: env.CORABASE_BASE_PATH,
                // `/.well-known` among them: the JWKS is mounted at the root,
                // so the "/"-rooted app's catch-all would otherwise answer a
                // verifier's fetch with index.html — a 200 of HTML, which
                // reads as "this issuer has no keys" rather than as a routing
                // mistake. The app at "/" still answers `/.well-known/<name>`
                // from its build's `.well-known/` directory (App Links,
                // Universal Links), with a file or a 404, and never for a name
                // the backend serves; see `wellKnownFileName` in serve-spa.
                excludePaths: [
                    "/health",
                    "/livez",
                    "/metrics",
                    "/.well-known",
                    ...(resolvedStudioDir ? ["/_studio"] : []),
                    ...siblingPaths
                ],
                owns,
                spa: staticApp.spa,
                frameAncestors: staticApp.frameAncestors,
                redirects: staticApp.redirects,
                cleanUrls: staticApp.cleanUrls
            });
        }
    }

    // ── Provisioning run: the tables made on first use ───────────────────────
    //
    // A serving process creates a few tables on first use — idempotency keys,
    // the shared rate-limit counters, the claims the hourly sweeps take —
    // rather than at boot, because most deployments never need them or the
    // boot should not wait for them. A provisioning run creates them now: it is
    // the only step that will ever create anything for a deployment whose
    // serving processes run with CORABASE_PROVISION=false, and its recording has
    // to be the whole schema those processes will use.
    if (provisionOnlyRun && env.CORABASE_PROVISION) {
        await provisionFirstUseTables(createdBackend.driver, process.env);
    }
    if (schemaChangeRecorder && sqlOut) {
        schemaChangeRecorder.stop();
        const statements = schemaChangeRecorder.statements();
        fs.writeFileSync(sqlOut, renderSchemaChangeScript(statements, {
            runtimeVersion: readRuntimeVersion(driverRoots),
            database: describeDatabase(dataSources[0]?.connection.connectionString)
        }));
        logger.info(`Wrote the ${statements.length} schema change(s) this run made to ${sqlOut}.`);
    }

    // ── Listen ───────────────────────────────────────────────────────────────
    let port = env.PORT;
    // A provisioning run has already done its work by the time it gets here:
    // schema DDL happens during boot, above. What is left is to NOT start
    // serving. Deciding it at the socket rather than earlier is what keeps this
    // honest — the process that migrates is byte-identical to the one that
    // serves, right up to the point where one of them binds a port.
    if (options.listen !== false && !provisionOnlyRun) {
        if (isProduction) {
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(env.PORT, () => {
                    server.removeListener("error", reject);
                    // The socket, not the request: `PORT=0` asks the OS to pick
                    // one, and reporting the request then announces a port
                    // nothing listens on — to the log, and to every caller of
                    // `BootedRuntime.port`.
                    const address = server.address();
                    if (address && typeof address === "object") port = address.port;
                    resolve();
                });
            });
            // The one line that says what is running: which runtime, which
            // bundle it was built against, on which contract, for which
            // deployment — the first thing to read when a log looks wrong.
            logger.info(`Corabase runtime listening on port ${port}`, {
                component: "boot",
                port,
                runtimeVersion: readRuntimeVersion(driverRoots),
                builtAgainst: bundle.manifest.runtime?.builtAgainst,
                contract: bundle.manifest.runtime?.contract,
                node: process.version,
                ...(env.CORABASE_DEPLOYMENT_ID ? { deploymentId: env.CORABASE_DEPLOYMENT_ID } : undefined),
                ...(process.env.HOSTNAME ? { instance: process.env.HOSTNAME } : undefined)
            });
        } else {
            port = await listenWithPortRetry(server, env.PORT, {
                portFileDir: devRoot,
                serviceKey: env.CORABASE_SERVICE_KEY
            });
            // Phrased to match what `cora dev` watches for before it starts
            // the frontend. One convention, shared by the template entrypoint
            // this replaced — changing the wording here silently breaks dev.
            logger.info(`Server running at http://localhost:${port}`);
        }
    }

    const closeConnections = async (): Promise<void> => {
        stopDatabaseProbe?.();
        await Promise.allSettled(
            dataSources.map(source => source.connection.pool?.end())
        );
        if (!isProduction) cleanupDevPortFile(devRoot);
    };

    // A provisioning run reports what it did and stops. Without this it is a
    // process that migrated successfully and then sat there holding an open
    // pool — which to a Kubernetes Job is a migration that never finished, and
    // to a `helm upgrade` waiting on a pre-upgrade hook is an upgrade that
    // hangs until the backoff limit reports a failure for work that succeeded.
    //
    // Only when the environment asked for it: `listen: false` is also how the
    // test suite boots a runtime it wants to drive in-process, and exiting
    // under that would take the test runner with it.
    if (resolveProvisionOnly(process.env) && options.listen !== false) {
        logger.info("Schema provisioning complete — exiting without serving (CORABASE_PROVISION_ONLY).");
        await closeConnections();
        return {
            app,
            server,
            backend,
            bundle,
            env,
            port,
            dataSources,
            shutdown: async () => { /* already closed */ }
        };
    }

    if (options.handleSignals !== false) {
        installShutdownHandlers(backend, { onCleanup: closeConnections });
        // The graceful path is not the only way a dev server ends. Without this,
        // a crash or a force-exit leaves `.corabase-dev-port` behind and the next
        // run inherits a port nothing is listening on.
        if (!isProduction) {
            process.on("exit", () => cleanupDevPortFile(devRoot));
        }
    }

    return {
        app,
        server,
        backend,
        bundle,
        env,
        port,
        dataSources,
        shutdown: async () => {
            await backend.shutdown();
            await closeConnections();
        }
    };
}

/**
 * Boot a `static` bundle: serve its built SPA and nothing else.
 *
 * No database, no data sources, no backend — a static app is a folder of assets
 * plus an `index.html`. Kept deliberately minimal so it is cheap to run and
 * cannot fail for a reason a static site never should (a database blip, a
 * missing collection). Exposes the same `/livez` and `/health` the orchestrator
 * probes, so a static app is provisioned by the exact same deployment path as a
 * backend — the only difference is what the bundle contains.
 */
/** PORT for the static-only path, read with the backend schema's own rule. */
function readStaticPort(): number {
    const parsed = numericEnvVar("PORT", 3001).safeParse(process.env.PORT);
    if (parsed.success) return parsed.data;
    throw new BundleError(
        `The environment is not valid:\n  PORT: PORT must be a number`,
        "See https://corabase.dev/docs/getting-started/configuration/ for the variables a deployment reads."
    );
}

/**
 * CORABASE_HSTS_INCLUDE_SUBDOMAINS for the static-only path, which reads its few
 * variables directly rather than through the backend's whole schema. This one
 * goes through the backend's own field, so it is read and validated the same
 * way on both paths: a value that is neither true nor false refuses the boot
 * rather than quietly meaning one of them.
 */
function readHstsIncludeSubDomains(): boolean {
    const parsed = bootEnvExtension.pick({ CORABASE_HSTS_INCLUDE_SUBDOMAINS: true }).safeParse(process.env);
    if (parsed.success) return parsed.data.CORABASE_HSTS_INCLUDE_SUBDOMAINS;
    throw new BundleError(
        `The environment is not valid:\n  CORABASE_HSTS_INCLUDE_SUBDOMAINS: expected "true" or "false"`,
        "See https://corabase.dev/docs/getting-started/configuration/ for the variables a deployment reads."
    );
}

async function bootStaticApp(
    bundle: LoadedBundle,
    devRoot: string,
    options: BootOptions
): Promise<BootedRuntime> {
    if (bundle.staticApps.length === 0) {
        throw new BundleError(
            "A static bundle declares no assets to serve.",
            "Its manifest has `kind: \"static\"` but no `entry.static` — rebuild the app with `cora build`."
        );
    }
    // A route names a custom function, and this process has none. Served
    // anyway, every routed path would answer with the app's index.html.
    const routed = bundle.staticApps.find(staticApp => staticApp.routes?.length);
    if (routed) {
        throw new BundleError(
            `The static app at ${routed.path} routes ${routed.routes?.map(route => route.path).join(", ")} to custom ` +
            "functions, and a static bundle has no functions to serve them.",
            "Boot the project's backend bundle instead: `cora build` folds every static app into it, and that " +
            "process serves the app, its routes and the functions together."
        );
    }

    // Read only the handful of variables a static server uses, directly — the
    // full env schema requires a database and a JWT secret, which this path
    // deliberately does not.
    const isProduction = process.env.NODE_ENV === "production";
    // The backend boot's reading of PORT, not `Number(PORT) || 3001`: that
    // turned `PORT=abc` (a typo the backend refuses by name) and `PORT=0` (an
    // explicit request for a free port) both into 3001, silently.
    const requestedPort = readStaticPort();
    const basePath = process.env.CORABASE_BASE_PATH || "/api";
    const metricsEnabled = parseEnvBoolean(process.env.CORABASE_METRICS) === true;
    const metricsToken = process.env.CORABASE_METRICS_TOKEN;

    const app = new Hono<HonoEnv>();

    // The static path has fewer ways to throw and the same reason to answer in
    // one shape when it does.
    installRootErrorHandler(app);

    // The same headers the backend path sends — see `runtimeSecureHeaders`.
    app.use("/*", runtimeSecureHeaders({ hstsIncludeSubDomains: readHstsIncludeSubDomains() }));

    const metrics = metricsEnabled ? createMetricsMiddleware(basePath) : undefined;
    if (metrics) app.use("/*", metrics.middleware);

    const server = createRuntimeHttpServer(getRequestListener(app.fetch));

    // Liveness and readiness are the same for a static app: it is ready the
    // moment it can serve, and there is no database to make readiness lie.
    app.get("/livez", (c) => c.json({ status: "ok" }));
    // `/api/health` too — same reason as the backend path: a static app served by
    // this runtime still answers on the prefix a developer will try first.
    for (const healthPath of [...new Set(["/health", `${basePath.replace(/\/$/, "")}/health`])]) {
        app.get(healthPath, (c) => c.json({ status: "ok", latencyMs: 0 }));
    }

    if (metrics) {
        // No history argument: this is the static-app path, which has no backend
        // and no database — the route reports that honestly as a 501 rather
        // than serving an empty series.
        // Zeros, said rather than omitted: a static app schedules nothing.
        recordScheduledWork(metrics.registry, undefined, undefined);
        app.route("/metrics", createMetricsRoutes(metrics.registry, metricsToken));
    }

    // Mounted last: each app's serveSPA ends in a catch-all under its prefix.
    // Same ordering and sibling-exclusion rules as the backend path above.
    for (const { app: staticApp, siblingPaths, owns } of planStaticAppMounts(bundle.staticApps)) {
        logger.info("Serving static app", {
            app: bundle.manifest.app,
            path: staticApp.dir,
            at: staticApp.path,
            ...(staticApp.host ? { host: staticApp.host } : {})
        });
        serveSPA(app, {
            frontendPath: staticApp.dir,
            basePath: staticApp.path,
            apiBasePath: basePath,
            excludePaths: ["/health", "/livez", "/metrics", ...siblingPaths],
            owns,
            spa: staticApp.spa,
            frameAncestors: staticApp.frameAncestors,
            redirects: staticApp.redirects,
            cleanUrls: staticApp.cleanUrls
        });
    }

    let port = requestedPort;
    if (options.listen !== false) {
        if (isProduction) {
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(requestedPort, () => {
                    server.removeListener("error", reject);
                    // The bound port, as the backend path reports it: with
                    // `PORT=0` the requested one is a port nothing listens on.
                    const address = server.address();
                    if (address && typeof address === "object") port = address.port;
                    resolve();
                });
            });
            logger.info(`Corabase static runtime listening on port ${port}`);
        } else {
            port = await listenWithPortRetry(server, requestedPort, { portFileDir: devRoot });
            logger.info(`Server running at http://localhost:${port}`);
        }
    }

    // No backend and no data sources exist for a static app, but the HTTP server
    // is real and something has to close it.
    //
    // The stub used to be `shutdown: async () => {}`, and `installShutdownHandlers`
    // drains by calling exactly that — so SIGTERM ran an empty drain and exited
    // with the server still accepting. Every in-flight response was truncated at
    // process exit, and every response that arrived during the seconds it takes
    // an endpoint removal to propagate was truncated too. A rollout of a static
    // app dropped requests, and the only symptom was a connection reset on the
    // client, which reads as a network blip.
    const staticBackend = {
        shutdown: async () => {
            await new Promise<void>((resolve) => {
                // `close` stops accepting and waits for in-flight responses.
                // Errors are ignored deliberately: a server that was never
                // listening (`listen: false`) rejects, and failing the shutdown
                // over that would turn a clean exit into a force-kill.
                server.close(() => resolve());
            });
        }
    } as CorabaseBackendInstance;

    if (options.handleSignals !== false) {
        installShutdownHandlers(staticBackend, {
            onCleanup: async () => { if (!isProduction) cleanupDevPortFile(devRoot); }
        });
        if (!isProduction) process.on("exit", () => cleanupDevPortFile(devRoot));
    }

    // A static app runs on a deliberately reduced env — only the fields it read
    // above are meaningful. Surfaced for callers/tests without pretending the
    // database-shaped fields exist.
    const env = {
        NODE_ENV: (process.env.NODE_ENV ?? "development"),
        PORT: requestedPort,
        CORABASE_BASE_PATH: basePath,
        CORABASE_METRICS: metricsEnabled,
        CORABASE_METRICS_TOKEN: metricsToken
    } as CorabaseBootEnv;

    return {
        app,
        server,
        backend: staticBackend,
        bundle,
        env,
        port,
        dataSources: [],
        shutdown: async () => {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            if (!isProduction) cleanupDevPortFile(devRoot);
        }
    };
}

/**
 * Boot and keep running, reporting failures the way a container should.
 *
 * A `BundleError` is a configuration problem with a known fix, so it prints the
 * message and its hint without a stack trace — the stack is noise when the
 * answer is "set DATABASE_URL". Anything else keeps its stack, because it is a
 * bug and the trace is the point.
 */
export async function runFromBundle(options: BootOptions = {}): Promise<BootedRuntime> {
    // This process is the server, so the module loader is ours to configure.
    // Before the boot imports the driver, the bundle and their dependencies.
    installEsmResolveCache();
    try {
        const booted = await bootFromBundle(options);
        // Exit explicitly rather than letting the event loop drain. A bundle is
        // free to leave a handle open — a driver's keepalive, a library's
        // timer — and a Job that hangs on one of those is indistinguishable
        // from a migration that never finished.
        if (resolveProvisionOnly(process.env) && options.listen !== false) {
            process.exit(0);
        }
        return booted;
    } catch (err) {
        reportBootFailure(err);
        process.exit(1);
    }
}

/** The two logger methods {@link reportBootFailure} writes through. */
export type BootFailureLog = Pick<Logger, "error" | "debug">;

/**
 * A configuration problem the project can fix, as opposed to a bug.
 *
 * These have a message that IS the answer — it names the file, the key and
 * the fix — so the fatal path prints it and nothing else. The reader is looking
 * at a process that will not start; a stack through the framework's own frames
 * is noise when the answer is "two of your collections claim the same slug".
 */
function isConfigurationFailure(err: unknown): err is Error & { hint?: string } {
    return err instanceof BundleError
        || err instanceof RoleConfigurationError
        || err instanceof FunctionSelectionError
        || isSchemaDefinitionError(err)
        || isSchemaLoadError(err)
        || err instanceof FilesFailedToLoadError;
}

/**
 * Say why the boot failed, in the form the reader can act on.
 *
 * Extracted from `runFromBundle` so it can be tested: the catch it came from
 * ends in `process.exit(1)`, and what a dying process printed on its way out is
 * exactly the thing nobody had a test for. A schema error once spent a
 * release on the wrong side of this branch, so a multi-line validator message —
 * composed over several lines, naming both offending files — reached the author
 * as `{"error":{"name":"Error","message":"1 problem(s) …\n\n…","stack":"… at
 * assertCollectionConfigs (…/dist/index.es.js:727:8) …"}}`: the answer,
 * `\n`-escaped, inside 3 KB of framework frames.
 */
export function reportBootFailure(
    err: unknown,
    log: BootFailureLog = logger,
    env: { NODE_ENV?: string } = process.env
): void {
    if (isConfigurationFailure(err)) {
        log.error(err.message);
        if (err.hint) log.error(err.hint);
        // Kept, and only for the reader who asks for it: the frames are the
        // framework's, and the message already names the file.
        if (err.stack) log.debug(err.stack);
        return;
    }

    const failure = err instanceof Error ? err : new Error(String(err));
    // The structured payload goes to whichever reader can use it, and only
    // there. In production these logs are JSON and a machine parses them, so
    // the whole error — including `error.cause`, which `troubleshooting.md`
    // tells operators to look under — belongs on the line. In development the
    // same object is rendered as one `JSON.stringify` at the end of the
    // headline: a diagnosis box that carefully names the host, the port and
    // `docker compose up -d db`, immediately followed by 3 KB of the same
    // error with `\n`-escaped stack frames. Nobody reads that; it buries the
    // box above it. Development gets it at `debug`.
    if (env.NODE_ENV === "production") {
        log.error("Failed to start the Corabase runtime", { error: failure });
    } else {
        // The message, not the object. `describeCauseChain` below renders only
        // `.cause` links, so without this line an error that has no cause —
        // `ERR_MODULE_NOT_FOUND` from a missing dependency, anything a config
        // file throws at module scope — reaches the author as the headline and
        // nothing else, under a dev-server that then says "fix the error above".
        log.error(`Failed to start the Corabase runtime: ${failure.message}`);
        log.debug("Failed to start the Corabase runtime", { error: failure });
    }
    // The reason is almost never in the headline. Everything a driver
    // rethrows is a wrapper, so the sentence that says what is wrong —
    // `connect ECONNREFUSED 10.0.0.4:5432` — is a `.cause` two links
    // down, and putting it only in the structured payload leaves it
    // inside an escaped JSON blob for whoever is reading `kubectl logs`
    // on a container that will not start.
    for (const line of describeCauseChain(err)) log.error(line);
}


/**
 * Say so, once per boot, when a data source's driver is older than this runtime.
 *
 * The check exists because of how a managed deployment is assembled: the image
 * supplies `@corabase/server` (the entrypoint symlinks it over the bundle's
 * copy) while every driver comes from the bundle's own `deps.declared`, pinned
 * by the project's package.json. So the platform can ship a fix, roll every
 * tenant onto the new image, and still have none of them running the fixed
 * driver. Nothing detected that before this: the halves simply disagreed in
 * silence until some capability turned out to be missing three layers down.
 *
 * A warning rather than a refusal. Either pairing can be fine — both are
 * supported, and a boot that dies on version arithmetic would be a far worse
 * failure than the drift it is guarding against. This only has to make the skew
 * *visible*, so that the next person reading the log starts from the right
 * question.
 *
 * ## Both directions, because only one of them was ever reported
 *
 * A driver *behind* the runtime was the original case: the platform ships a fix,
 * every tenant rolls onto the new image, and none of them run the fixed driver.
 *
 * A driver *ahead* by a minor is the mirror image and was silent until it cost
 * another day. It is not the deliberate pin this check used to assume — that is
 * a patch bump, and still says nothing. It is what a floating runtime range
 * produces when the image lags: a bundle built against a framework the image
 * predates, so a feature split across `@corabase/server` and the driver has
 * only its driver half present. Nothing errors. The half that landed reads
 * config the older harness never sets, defaults it, and a subsystem — realtime
 * channels, in the case that prompted this — is inert in a process that passes
 * every probe. The fix is the opposite of the stale case, which is exactly why
 * the two need separate sentences: bump the *image*, not the package.json.
 */
export function warnOnDriverSkew(
    dataSources: InitializedDataSource[],
    runtimeVersion: string | undefined
): void {
    if (!runtimeVersion) return;

    for (const source of dataSources) {
        const skew = describeDriverSkew(source.driverVersion, runtimeVersion);
        if (skew.stale) {
            logger.warn(
                `Driver version skew on data source "${source.key}": ` +
                    `"${source.driverPackage}" is at ${source.driverVersion}, this runtime is ${runtimeVersion}. ` +
                    "A driver is installed from your bundle's dependencies, NOT supplied by the platform image, " +
                    "so a newer runtime does not update it. Capabilities added after " +
                    `${source.driverVersion} are unavailable to this deployment — bump ` +
                    `"${source.driverPackage}" in your project's package.json and redeploy.`,
                {
                    component: "boot",
                    driverSkew: { kind: "stale", dataSource: source.key, package: source.driverPackage, installed: source.driverVersion, runtime: runtimeVersion },
                    fix: `bump "${source.driverPackage}" to ${runtimeVersion} in package.json and redeploy`
                }
            );
            continue;
        }
        if (skew.ahead) {
            logger.warn(
                `Driver version skew on data source "${source.key}": ` +
                    `"${source.driverPackage}" is at ${source.driverVersion}, this runtime is ${runtimeVersion}. ` +
                    "The driver is AHEAD of the platform image by a minor or more. Your bundle supplies the " +
                    "driver while the image supplies `@corabase/server`, so a feature spanning both packages " +
                    "has only its driver half running here — the other half is missing, and the usual symptom " +
                    "is a subsystem that is silently inert rather than one that errors. " +
                    "Deploy a newer platform image (or pin the runtime version), " +
                    `or pin "${source.driverPackage}" back to ${runtimeVersion} in your project's package.json.`,
                {
                    component: "boot",
                    driverSkew: { kind: "ahead", dataSource: source.key, package: source.driverPackage, installed: source.driverVersion, runtime: runtimeVersion },
                    fix: `pin "${source.driverPackage}" to ${runtimeVersion} in package.json, or deploy a newer runtime`
                }
            );
        }
    }
}

/**
 * The storage step of {@link bootFromBundle}: every storage source this process
 * serves, from the declarations and the environment.
 *
 * Local storage that `STORAGE_PATH` does not place keeps its files in
 * {@link defaultStorageDirectory}.
 */
export function resolveBootStorage(
    bundle: LoadedBundle,
    env: EnvBag,
    definitions: StorageSourceDefinition[] | undefined,
    production: boolean
): ReturnType<typeof resolveStorageSources> {
    const directory = defaultStorageDirectory(bundle);
    const storage = resolveStorageSources(
        env,
        definitions,
        directory,
        // Said explicitly: an unbound object store may stand in as a local
        // directory only in a process that has declared itself development.
        { production }
    );
    if (!env.STORAGE_PATH?.trim()) warnOnUploadsLeftInBundle(bundle, directory);
    return storage;
}

/**
 * Where local storage keeps its files when `STORAGE_PATH` names no directory:
 * `<project>/uploads`, where `cora dev` and the server `cora eject` writes
 * keep them too.
 *
 * A built bundle that sits inside a project — `cora start` boots
 * `<project>/dist-bundle` — stores there too, found by the project's
 * `corabase.json`, so `cora start` serves what `cora dev` stored. Not inside
 * the bundle: the next `cora build` deletes that directory and writes it
 * again, and every file in it would go while the rows naming them stay.
 *
 * A bundle with no project around it stores inside the bundle: the runtime
 * image's `/bundle`, a bundle the runtime fetched. A container names its volume
 * with `STORAGE_PATH`, which wins over this either way.
 */
function defaultStorageDirectory(bundle: LoadedBundle): string {
    const root = bundle.isSource ? bundle.dir : findProjectRoot(path.dirname(bundle.dir)) ?? bundle.dir;
    return path.join(root, "uploads");
}

/**
 * Name the uploads inside a bundle whose local storage is in the project:
 * nothing serves them, and the next `cora build` deletes them. Silent for a
 * bundle that stores inside itself, and for one that holds none.
 */
function warnOnUploadsLeftInBundle(bundle: LoadedBundle, directory: string): void {
    if (path.dirname(directory) === bundle.dir) return;
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(bundle.dir, { withFileTypes: true });
    } catch {
        return;
    }
    const left = entries
        .filter(entry => entry.isDirectory() && /^uploads(__.+)?$/.test(entry.name))
        .map(entry => path.join(bundle.dir, entry.name))
        .filter(dir => {
            try {
                return fs.readdirSync(dir).length > 0;
            } catch {
                return false;
            }
        });
    if (left.length === 0) return;
    logger.warn(
        `Uploads an earlier version stored inside the bundle are no longer served: ${left.join(", ")}. ` +
        `Local storage keeps its files in ${directory} now, where \`cora dev\` keeps them, and the next ` +
        "`cora build` deletes the bundle's copy. Move them there (a named bucket's `uploads__<key>` goes " +
        `beside it), or set STORAGE_PATH=${path.join(bundle.dir, "uploads")} to keep serving them where they are.`
    );
}

/**
 * Warn about a bundle whose shape makes provisioning impossible.
 *
 * `createCorabaseBackend` provisions the schema for every boot path, and it
 * decides from what actually resolved: a project with no tables reads them
 * from the database and creates nothing. That rule is right, but from inside
 * the runtime it cannot tell "this project declares no tables" from "this
 * build lost them" — and the second is a broken build that silently serves an
 * empty API.
 *
 * Only the bundle knows the difference: both bundle builders declare
 * `entry.tables` only when the directory exists, so an absent entry means
 * "declares none" and a declared-but-unresolved entry means "the build lost
 * them". It warns; it never provisions.
 */
export function warnOnUnusableBundleShape(bundle: LoadedBundle): void {
    if (bundle.manifest.kind !== "backend") return;
    if (!bundle.manifest.entry?.tables) return;
    if (bundle.tablesDir) return;
    logger.warn(
        `This bundle declares tables at "${bundle.manifest.entry.tables}", but that ` +
            "directory did not resolve, so no tables were loaded and none will be created. " +
            "Rebuild with `cora build`."
    );
}
