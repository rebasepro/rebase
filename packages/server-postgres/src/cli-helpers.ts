import path from "path";
import fs from "fs";
import { execSync } from "child_process";
import { createRequire } from "module";
import { pathToFileURL } from "url";
import chalk from "chalk";
import { isCorabaseIndexName } from "./schema/table-index";
import type { GeneratedColumnDependency } from "./schema/generated-column-conflicts";
import { readSqlFiles, type SqlFilesPlan } from "./schema/sql-files";
import { applySqlFilesOn, pgClientSqlFilesSession } from "./schema/sql-files-apply";
import { dropPolicySql, recreatePolicySql, type PolicyBlockedStatement, type PolicyColumnDependency, type PolicyDefinition } from "./schema/policy-column-conflicts";
import { COLUMN_TYPES_SQL, type ExistingColumnType } from "./schema/destructive-sql";
import { UNDECLARABLE_CONSTRAINTS_SQL, undeclaredConstraintExcludes, type ExistingConstraint } from "./schema/undeclarable-constraints";
import { atlasExcludePattern, excludePatternParts } from "./schema/atlas-exclude";
import { out, outWarn } from "./cli-output";
import type { ScratchCreation } from "./cli-scratch-database";
import { CORABASE_FUNCTION_SCHEMA, CORABASE_TABLE_SCHEMA, LEGACY_CORABASE_SCHEMA, type CompiledTable, type TableDescriptor } from "@corabase/types";
import { resolveTableJunctions, withheldTablesIn } from "@corabase/common";
import { moduleDir as __helpersDirname } from "./module-dir";
import { generatedSqlDir } from "./generated-sql";



/**
 * Why is a dependency's binary missing — never installed, or installed with its
 * build script blocked?
 *
 * These need opposite advice, and getting it wrong is not a cosmetic miss. pnpm
 * 10+ refuses to run a dependency's lifecycle scripts unless it is allowlisted
 * (`pnpm.onlyBuiltDependencies`, or `allowBuilds` in `pnpm-workspace.yaml`).
 * `@ariga/atlas` downloads its platform binary in `preinstall`, so a blocked
 * script leaves a state that looks like a successful install: the package is on
 * disk with its `install.js` and `package.json`, `node_modules/.bin` is empty,
 * the install exits 0, and the only signal is `ERR_PNPM_IGNORED_BUILDS` several
 * screens up.
 *
 * Telling somebody in that state to install the package again sends them round
 * the same loop forever — the add succeeds, the script is blocked again,
 * nothing changes. Verified by doing it: `pnpm add @ariga/atlas` into a bare
 * project yields exactly this, three "Failed to create bin … ENOENT" warnings
 * and no binary.
 *
 * Resolution is attempted from the user's project first and this package
 * second, matching the order {@link resolveLocalBin} searches — the driver may
 * be installed a level up from where the command runs.
 */
export type ProjectPackageManager = "pnpm" | "npm" | "yarn" | "bun" | "unknown";

/**
 * Which package manager installed this project, read off its lockfile.
 *
 * Every remedy for a blocked build script is package-manager specific, and
 * naming the wrong one is the same failure as naming none: `pnpm approve-builds`
 * is not a thing an npm user can run, and `pnpm.onlyBuiltDependencies` is a key
 * npm does not read. This existed as a pnpm-only message for long enough that
 * npm 12 — which blocks dependency lifecycle scripts by default, the way pnpm 10
 * does — could ship and leave every npm reader three unfollowable commands deep.
 *
 * The lockfile, not `npm_config_user_agent`: the question is how the project's
 * `node_modules` was built, not which binary happens to be invoking us. Walks up
 * because commands run from `backend/` in a scaffolded project, and the lockfile
 * is at the workspace root.
 */
export function detectProjectPackageManager(startDir: string = process.cwd()): ProjectPackageManager {
    const lockfiles: Array<[string, ProjectPackageManager]> = [
        ["pnpm-lock.yaml", "pnpm"],
        ["bun.lock", "bun"],
        ["bun.lockb", "bun"],
        ["yarn.lock", "yarn"],
        ["package-lock.json", "npm"]
    ];

    let dir = path.resolve(startDir);
    while (true) {
        for (const [file, manager] of lockfiles) {
            if (fs.existsSync(path.join(dir, file))) return manager;
        }
        const parent = path.dirname(dir);
        if (parent === dir) return "unknown";
        dir = parent;
    }
}

/**
 * How to let `@ariga/atlas` run its `preinstall`, in the reader's own package
 * manager.
 *
 * Returns the lines to print after "the binary is missing but the package is
 * installed". Kept next to {@link detectProjectPackageManager} so the two move
 * together, and returned rather than printed so it can be asserted on.
 */
export function describeBuildScriptRemedy(
    packageName: string,
    manager: ProjectPackageManager = detectProjectPackageManager()
): string[] {
    switch (manager) {
        case "npm":
            // npm 12 blocks dependency install scripts unless the root
            // package.json allowlists them. `cora init` scaffolds the entry;
            // a project that predates it, or one that vendored its own
            // package.json, needs to add it.
            return [
                `    npm install-scripts approve ${packageName}`,
                "",
                "  or, to record it in the project (what `cora init` scaffolds):",
                "",
                "    // package.json",
                `    "allowScripts": { "${packageName}": true }`,
                "",
                "  Then re-run `npm install`."
            ];
        case "yarn":
            return [
                "    // .yarnrc.yml",
                "    enableScripts: true",
                "",
                "  Then re-run `yarn install`."
            ];
        case "bun":
            return [
                "    // package.json",
                `    "trustedDependencies": ["${packageName}"]`,
                "",
                "  Then re-run `bun install`."
            ];
        case "pnpm":
        default:
            return [
                "    pnpm approve-builds",
                "",
                "  or, to record it in the project (what `cora init` scaffolds):",
                "",
                "    // package.json",
                `    "pnpm": { "onlyBuiltDependencies": ["${packageName}"] }`,
                "",
                "  Then re-run `pnpm install`."
            ];
    }
}

/**
 * "Install again, from scratch", in the reader's own package manager.
 *
 * For the `bin-link-missing` state: the tree is half-written, and re-resolving
 * it is what recreates the `.bin` shim. `--force` on pnpm is what makes it
 * relink rather than decide the tree is already up to date.
 */
export function describeReinstallCommand(
    manager: ProjectPackageManager = detectProjectPackageManager()
): string {
    switch (manager) {
        case "npm": return "rm -rf node_modules && npm install";
        case "yarn": return "yarn install --force";
        case "bun": return "rm -rf node_modules && bun install";
        case "pnpm":
        default: return "pnpm install --force";
    }
}

/**
 * The workspace member a command runs in, relative to the workspace's root —
 * `backend` in a scaffolded project — or null at that root and outside any
 * workspace.
 *
 * The member is the nearest directory at or above `startDir` holding a
 * `package.json`; the root is the nearest one above it holding a
 * `pnpm-workspace.yaml`, or a `package.json` that declares `workspaces`.
 */
export function workspaceMemberDir(startDir: string = process.cwd()): string | null {
    let member = path.resolve(startDir);
    while (!fs.existsSync(path.join(member, "package.json"))) {
        const parent = path.dirname(member);
        if (parent === member) return null;
        member = parent;
    }
    for (let dir = path.dirname(member); ; dir = path.dirname(dir)) {
        if (isWorkspaceRoot(dir)) return path.relative(dir, member).split(path.sep).join("/");
        if (path.dirname(dir) === dir) return null;
    }
}

function isWorkspaceRoot(dir: string): boolean {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return true;
    try {
        const manifest: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
        return typeof manifest === "object" && manifest !== null && "workspaces" in manifest;
    } catch {
        return false;
    }
}

/**
 * `add <pkg>` as a dev dependency, in the reader's own package manager, typed
 * from the project root: into `workspaceDir` when the command runs in a
 * workspace member, where a bare `pnpm add -D` at the root refuses with
 * `ERR_PNPM_ADDING_TO_ROOT`.
 */
export function describeDevAddCommand(
    packageName: string,
    manager: ProjectPackageManager = detectProjectPackageManager(),
    workspaceDir: string | null = workspaceMemberDir()
): string {
    const dir = workspaceDir === null ? null : shellWord(workspaceDir);
    switch (manager) {
        case "npm": return dir ? `npm install -D ${packageName} -w ${dir}` : `npm install -D ${packageName}`;
        case "yarn": return dir ? `yarn --cwd ${dir} add -D ${packageName}` : `yarn add -D ${packageName}`;
        case "bun": return dir ? `bun add -d ${packageName} --cwd ${dir}` : `bun add -d ${packageName}`;
        case "pnpm":
        default: return dir ? `pnpm --dir ${dir} add -D ${packageName}` : `pnpm add -D ${packageName}`;
    }
}

/**
 * The Atlas release Windows readers are sent: the floor of the scaffold's
 * `@ariga/atlas` range. The npm package's version is the Atlas version — its
 * `install.js` passes it to atlasgo.sh as `ATLAS_VERSION` — so Linux and macOS
 * get the newest 1.x the range resolves to (1.3.10 on 2026-11-16) and this is
 * the oldest release that range accepts. A pinned URL keeps the advice
 * reproducible; `tooling/scripts/check-templates.mjs` holds it to the range.
 */
export const ATLAS_WINDOWS_VERSION = "1.2.3";

/**
 * How to install Atlas on Windows, as lines for the terminal.
 *
 * `@ariga/atlas` ships Linux and macOS builds only — on Windows its
 * `preinstall` exits "Unsupported platform", so nothing an install command can
 * do will put Atlas in `node_modules/.bin`, and the npm advice below it is a
 * loop. Atlas does publish a Windows binary; `resolveLocalBin` finds it through
 * `where atlas` once it is on PATH. Only x64 is built: Windows on Arm runs it
 * under emulation.
 */
export function describeAtlasWindowsInstall(version: string = ATLAS_WINDOWS_VERSION): string[] {
    const url = `https://release.ariga.io/atlas/atlas-windows-amd64-v${version}.exe`;
    return [
        "  The @ariga/atlas npm package has no Windows build, so it cannot install here.",
        "  Install Atlas's own Windows binary instead. In PowerShell:",
        "",
        "    $dir = \"$env:LOCALAPPDATA\\Programs\\atlas\"",
        "    New-Item -ItemType Directory -Force $dir | Out-Null",
        `    Invoke-WebRequest ${url} -OutFile "$dir\\atlas.exe"`,
        "    [Environment]::SetEnvironmentVariable(\"Path\", [Environment]::GetEnvironmentVariable(\"Path\", \"User\") + \";$dir\", \"User\")",
        "",
        "  Then open a new terminal, check it with `atlas version`, and run the command again.",
        "  Only `db push`, `db generate` and `db migrate` need Atlas; `cora dev` does not.",
        "  Guide: https://corabase.dev/docs/getting-started/windows/"
    ];
}

/** A path as one shell word: as it is when it needs no quoting, single-quoted otherwise. */
const shellWord = (value: string): string =>
    /^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;

/**
 * Why a dependency's binary is not on `PATH`.
 *
 * `bin-link-missing` is the third state, and the reason this is not a boolean.
 * The `preinstall` did run and the binary IS on disk — only the
 * `node_modules/.bin` shim that points at it is absent. pnpm produces exactly
 * that when it writes the link before the script that creates the target
 * ("Failed to create bin … ENOENT"), and so does a tree copied without its
 * symlinks. Telling that reader their build scripts are blocked sends them to
 * `approve-builds`, which does nothing, because nothing is blocked.
 */
export type MissingBinDiagnosis = "not-installed" | "build-script-blocked" | "bin-link-missing";

/**
 * Where a package's own manifest lives, or null if it is not installed here.
 *
 * `package.json` rather than the package root: a package with an `exports` map
 * that omits `.` is unresolvable by name even when it is perfectly installed,
 * which would misreport it as absent.
 */
function resolvePackageManifest(packageName: string): string | null {
    const bases = [
        pathToFileURL(path.join(process.cwd(), "package.json")),
        pathToFileURL(path.join(__helpersDirname, "package.json"))
    ];
    for (const base of bases) {
        try {
            return createRequire(base).resolve(`${packageName}/package.json`);
        } catch {
            // Try the next base.
        }
    }
    return null;
}

/**
 * The binaries a package's own manifest declares, as absolute paths.
 *
 * `bin` is a string for a single binary named after the package, or a map.
 * Both forms appear in the wild and `@ariga/atlas` uses the map.
 */
export function declaredBinaries(manifestPath: string): string[] {
    let manifest: { name?: string; bin?: string | Record<string, string> };
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as typeof manifest;
    } catch {
        return [];
    }
    const dir = path.dirname(manifestPath);
    if (typeof manifest.bin === "string") return [path.resolve(dir, manifest.bin)];
    if (manifest.bin && typeof manifest.bin === "object") {
        return Object.values(manifest.bin)
            .filter((target): target is string => typeof target === "string")
            .map(target => path.resolve(dir, target));
    }
    return [];
}

export function diagnoseMissingBin(packageName: string): MissingBinDiagnosis {
    const manifestPath = resolvePackageManifest(packageName);
    if (!manifestPath) return "not-installed";

    // Installed — but "installed" was the whole verdict, and it is not enough.
    // `@ariga/atlas` downloads its platform binary in `preinstall`, so a blocked
    // script leaves the package on disk with its `install.js` and manifest and
    // no binary: the state this branch was written for. It is NOT the state of
    // a tree whose binary exists and whose `.bin` shim does not, and those two
    // need opposite advice. Ask the manifest which file the binary is, and look.
    const binaries = declaredBinaries(manifestPath);
    if (binaries.length === 0) return "build-script-blocked";
    return binaries.some(file => fs.existsSync(file)) ? "bin-link-missing" : "build-script-blocked";
}

export function resolveLocalBin(binName: string): string | null {
    // Try to find node_modules/.bin upwards from __helpersDirname first (package-relative)
    let dir = __helpersDirname;
    while (true) {
        const candidate = path.join(dir, "node_modules", ".bin", binName);
        if (fs.existsSync(candidate)) return candidate;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }

    let cwd = process.cwd();
    // Try to find node_modules/.bin upwards from process.cwd()
    while (true) {
        const candidate = path.join(cwd, "node_modules", ".bin", binName);
        if (fs.existsSync(candidate)) return candidate;
        const parent = path.dirname(cwd);
        if (parent === cwd) break;
        cwd = parent;
    }
    // Fall back to globally installed binary via which/where
    try {
        const cmd = process.platform === "win32" ? `where ${binName}` : `which ${binName}`;
        const globalPath = execSync(cmd, { encoding: "utf-8" }).trim().split("\n")[0].trim();
        if (globalPath && fs.existsSync(globalPath)) return globalPath;
    } catch {
        // not found globally
    }
    return null;
}

/**
 * The tables Atlas may manage: every declared table (a view is Corabase's to
 * create and drop, `views.sql`, never Atlas's) and every junction, as
 * `schema.table`.
 */
export function getTableIncludesFromTables(descriptors: readonly TableDescriptor[]): string[] {
    // The include list is the inverse of {@link getTableExcludes}: a name on it
    // is a name Atlas is allowed to drop.
    const includes: string[] = [];
    for (const descriptor of descriptors) {
        if (descriptor.kind === "view") continue;
        includes.push(`${descriptor.schema}.${descriptor.table}`);
    }
    // Junctions where they are created — `public`, whatever schema either
    // endpoint is in. Qualifying one with an endpoint's schema left the real
    // junction excluded, invisible to Atlas, and planned for creation again.
    for (const junction of resolveTableJunctions(descriptors).values()) {
        includes.push(`${junction.schema}.${junction.table}`);
    }

    return Array.from(new Set(includes));
}

export async function getTableIncludes(schemaDir: string): Promise<string[]> {
    return getTableIncludesFromTables((await tablesIn(schemaDir)).map(table => table.descriptor));
}

/**
 * The project's tables, for the Atlas-facing helpers below.
 *
 * Through the one loader every driver command uses (`loadTables`), and fatal
 * like it: these helpers decide what Atlas may touch, and a table dropped from
 * the answer because its module failed to import is a table Atlas is told to
 * leave alone — or, for the includes, one it plans to drop. Imported on first
 * use, so a command that never reaches here does not load the server package.
 */
async function tablesIn(schemaDir: string): Promise<CompiledTable[]> {
    const { loadTables } = await import("./schema/load-tables");
    return loadTables(schemaDir);
}

/**
 * The app database connections this process has open, by URL — one each.
 *
 * `cora db push` used to open a connection per step: the auth bootstrap, the
 * connectivity probe, each catalogue read behind the Atlas excludes, the
 * column types, the generated-column edges, and then every post-step — RLS
 * lock, auth tables, vector, search, triggers, policies, reconcile, role,
 * legacy schema. 18 of them on a push that changed nothing. Locally each costs
 * a few milliseconds; against a hosted Postgres over TLS a connect is four or
 * five round trips (TCP, TLS 1.3, startup, SCRAM twice) — about 4 s of every
 * push at 40 ms, and more on a serverless database that wakes per connection.
 *
 * Opened on first use and closed by {@link closeAppClients} when the command
 * ends. The scratch database Atlas plans in is created and dropped through the
 * `postgres` database, on a connection of its own: it is not this one.
 */
const appClients = new Map<string, Promise<PgClient>>();

type PgClient = import("pg").Client;

async function openAppClient(databaseUrl: string, connectionTimeoutMillis?: number): Promise<PgClient> {
    const open = appClients.get(databaseUrl);
    if (open) return open;
    const opening = (async () => {
        const { Client } = await import("pg");
        const client = new Client({
            connectionString: databaseUrl,
            ...(connectionTimeoutMillis ? { connectionTimeoutMillis } : {})
        });
        // A connection can die while it sits idle between steps — Atlas runs
        // for seconds with this one open. Unheard, that `error` is an uncaught
        // exception and kills the process; heard, the next step opens another,
        // and a step running on it fails with its own error, as before.
        const forget = (): void => {
            if (appClients.get(databaseUrl) === opening) appClients.delete(databaseUrl);
        };
        client.on("error", forget);
        client.on("end", forget);
        await client.connect();
        return client;
    })();
    appClients.set(databaseUrl, opening);
    try {
        return await opening;
    } catch (err) {
        // Not kept: the next step tries again, and reports its own failure the
        // way it did when every step connected for itself.
        appClients.delete(databaseUrl);
        throw err;
    }
}

/**
 * Run one step on this process's connection to the app database.
 *
 * Every step leaves the session as it found it, which is what a connection of
 * its own used to guarantee by being closed. None of them sets anything for
 * the session — `SET LOCAL` inside their own transaction, or `RESET` — and one
 * that fails part-way through a transaction it opened is rolled back here, so
 * the next step does not meet `current transaction is aborted`.
 *
 * @param options.connectionTimeoutMillis applies only when this call is the one
 *        that connects.
 */
export async function withAppClient<T>(
    databaseUrl: string,
    step: (client: PgClient) => Promise<T>,
    options: { connectionTimeoutMillis?: number } = {}
): Promise<T> {
    const client = await openAppClient(databaseUrl, options.connectionTimeoutMillis);
    try {
        return await step(client);
    } catch (err) {
        // Outside a transaction this is a warning Postgres sends and nobody
        // reads; on a dead connection it fails too, which changes nothing.
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
    }
}

/**
 * Run `work` — schema changes made on this database, by Atlas on connections
 * of its own or by the steps here — with the compatibility views over the
 * framework's tables lifted around it (`withCompatViewsLifted`), the
 * lock held on this process's connection. A no-op wrapper on a database that
 * never moved.
 */
export async function withCompatViewsLiftedAt<T>(databaseUrl: string, work: () => Promise<T>): Promise<T> {
    const { withCompatViewsLifted } = await import("./schema/legacy-schema");
    // The connection is looked up per statement, not held: on the managed
    // database `runAtlas` lets go of this process's connections while Atlas
    // runs (one session every connection shares, so the lock goes nowhere),
    // and the views are put back on the one opened after it. Elsewhere it is
    // the same connection throughout, which is the one holding the lock.
    return withCompatViewsLifted(
        async (text) => (await (await openAppClient(databaseUrl)).query<Record<string, unknown>>(text)).rows,
        work
    );
}

/** Close every connection {@link withAppClient} opened. Called once, as the command ends. */
export async function closeAppClients(): Promise<void> {
    const open = [...appClients.values()];
    appClients.clear();
    await Promise.all(open.map(async opening => {
        try {
            await (await opening).end();
        } catch {
            // Already gone, or never connected: nothing to close.
        }
    }));
}

/**
 * Names the empty database Atlas plans against, instead of `<db>_dev_diff`.
 *
 * The derived one is made with `CREATE DATABASE` beside the real database,
 * which assumes a server that holds more than one. PGlite — the managed
 * development database — serves exactly one: the CREATE succeeds and creates
 * nothing, so Atlas connected straight back to the database it was comparing
 * and refused it as "not clean". `cora db push` on the managed database now
 * starts a second, throwaway PGlite and names it here. Anyone can name their
 * own the same way; a named database is neither created nor dropped.
 */
export const ATLAS_DEV_URL_ENV = "CORABASE_ATLAS_DEV_URL";

/**
 * The database Atlas replays the desired schema into: the one
 * {@link ATLAS_DEV_URL_ENV} names (`named: true` — not ours to create or
 * drop), else `<db>_dev_diff`.
 */
export function atlasDevDatabaseUrl(
    databaseUrl: string,
    env: Readonly<Record<string, string | undefined>>
): { url: string; named: boolean } {
    const named = env[ATLAS_DEV_URL_ENV]?.trim();
    if (!named) return { url: getDevDatabaseUrl(databaseUrl), named: false };
    if (named === databaseUrl.trim()) {
        // Atlas would replay the schema into the database it is about to change.
        throw new Error(
            `${ATLAS_DEV_URL_ENV} names the same database as DATABASE_URL. It must be a separate, empty ` +
            "database that Atlas may fill and clear."
        );
    }
    return { url: named, named: true };
}

export function getDevDatabaseUrl(databaseUrl: string): string {
    try {
        const parsed = new URL(databaseUrl);
        const dbName = parsed.pathname.slice(1);
        parsed.pathname = `/${dbName}_dev_diff`;
        return parsed.toString();
    } catch {
        return databaseUrl + "_dev_diff";
    }
}

/**
 * Create the scratch database Atlas plans against, and say what happened.
 *
 * Atlas needs a `--dev-url` — an empty database it can build the desired state
 * in — and this makes `<db>_dev_diff` next to the real one. A failure is
 * returned, not thrown and not swallowed: `ScratchDatabase` falls back to an
 * empty database from elsewhere, or stops with {@link describeDevDatabaseFailure}.
 * Left to Atlas, it is `postgres: querying system variables: pq: database
 * "app_dev_diff" does not exist (3D000)` — the symptom, four frames
 * downstream of the cause, with the cause thrown away.
 *
 * The cause is almost always `42501`: `CREATE DATABASE` is a privilege managed
 * providers do not grant, and a Corabase Cloud tenant's role owns its one
 * database and may create no other.
 */
export async function createDevDatabase(databaseUrl: string, devDatabaseUrl: string): Promise<ScratchCreation> {
    try {
        const { Client } = await import("pg");
        const parsed = new URL(databaseUrl);
        const devDbName = new URL(devDatabaseUrl).pathname.slice(1);

        parsed.pathname = "/postgres";
        const client = new Client({ connectionString: parsed.toString() });
        await client.connect();
        try {
            const res = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [devDbName]);
            if (res.rowCount !== 0) return { kind: "existed" };
            await client.query(`CREATE DATABASE "${devDbName}"`);
            out(chalk.gray(`  ✓ Created validation database "${devDbName}"`));
            return { kind: "created" };
        } finally {
            await client.end();
        }
    } catch (error) {
        return { kind: "failed", error };
    }
}

/**
 * Why the scratch database could not be made, and every way to supply one.
 *
 * Exported for its test: the `42501` branch is the one that matters and it
 * cannot be provoked without a non-superuser role.
 *
 * @param role the role the push connects as (DATABASE_URL's user), for the
 *        SQL an admin can paste.
 * @param fallbackError why the CLI, asked for a throwaway database instead,
 *        could not start one.
 */
export function describeDevDatabaseFailure(err: unknown, devDbName: string, role?: string, fallbackError?: string): string {
    const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
    const message = err instanceof Error ? err.message : String(err);
    const who = `"${(role || "<role>").replace(/"/g, "\"\"")}"`;

    const lines = [
        chalk.red(`  ✗ Atlas plans every change in an empty database, and "${devDbName}" could not be created: ${message}`)
    ];
    if (code === "42501") {
        lines.push(chalk.gray(`     The role ${who} may not create databases, a privilege most managed providers withhold.`));
    }
    if (fallbackError) {
        lines.push(chalk.gray(`     cora could not start a throwaway local one either: ${fallbackError}`));
    }
    lines.push(chalk.gray(
        "     Any one of these lets it plan:\n" +
        `       • point ${ATLAS_DEV_URL_ENV} at an empty Postgres database Atlas may fill and clear,\n` +
        "         such as a local one (docker run -d -p 5433:5432 -e POSTGRES_PASSWORD=dev postgres:17);\n" +
        `       • have an admin create it once:  CREATE DATABASE "${devDbName}" OWNER ${who};\n` +
        `       • or let the role create it:     ALTER ROLE ${who} CREATEDB;`
    ));

    return lines.join("\n");
}

/**
 * Drop the scratch database again, after the command that needed it succeeded.
 *
 * It is a full copy of the schema — no rows, but every table, type and index —
 * and it was left behind per target forever. The only notice anyone got was
 * `cora db branch prune` reporting "3 Atlas scratch database(s) left over
 * from db push", and on a provider that bills per database it is a silent cost.
 *
 * Deliberately NOT called on the failure path: after a failed push the scratch
 * database holds the state Atlas was planning against, which is the one thing
 * worth inspecting.
 */
export async function dropDevDatabase(databaseUrl: string, devDatabaseUrl: string): Promise<void> {
    try {
        const { Client } = await import("pg");
        const parsed = new URL(databaseUrl);
        const devDbName = new URL(devDatabaseUrl).pathname.slice(1);

        parsed.pathname = "/postgres";
        const client = new Client({ connectionString: parsed.toString() });
        await client.connect();
        try {
            await client.query(`DROP DATABASE IF EXISTS "${devDbName}"`);
            out(chalk.gray(`  ✓ Removed validation database "${devDbName}"`));
        } finally {
            await client.end();
        }
    } catch (err) {
        // Not fatal, and not silent: the push has already succeeded, so the
        // worst case is one database left where `prune` can find it.
        outWarn(chalk.gray(
            `  ⚠  Could not remove the Atlas scratch database: ${err instanceof Error ? err.message : String(err)}\n` +
            "     `cora db branch prune --include-dev-diff` clears them."
        ));
    }
}

/**
 * The generated SQL for the project's `search` blocks, if it has any.
 *
 * @param sqlDir directory holding the generated SQL. Defaults to
 *        `.corabase/sql` under the working directory.
 */
export function readSearchDdl(sqlDir: string = generatedSqlDir()): string {
    const searchFile = path.join(sqlDir, "search.sql");
    if (!fs.existsSync(searchFile)) return "";
    return fs.readFileSync(searchFile, "utf-8").trim();
}

/**
 * Bring the search column, its index and their helpers up to date.
 *
 * Runs *after* Atlas, not before: the statements are `ALTER TABLE ... ADD
 * COLUMN`, so the table has to exist. Atlas is told to ignore these objects
 * entirely (`getSearchExcludes`) — it cannot manage them, and left to itself it
 * would plan a `DROP COLUMN` for every one, since they are absent from the
 * desired state it was given.
 *
 * A no-op when no collection declared `search`. A failure is *not* swallowed:
 * silently pushing a schema whose search column never appeared is how a
 * collection ends up with search configured, no error anywhere, and no results.
 */
export async function applySearchDdl(
    databaseUrl: string,
    sqlDir: string = generatedSqlDir()
): Promise<void> {
    const sql = readSearchDdl(sqlDir);
    if (!sql) return;

    await withAppClient(databaseUrl, client => client.query(sql));
    out(chalk.gray("  ✓ Applied full-text search columns and indexes"));
}

/**
 * Glob patterns keeping Atlas away from the search objects.
 *
 * Returns an empty list — and so changes nothing — for a project with no
 * `search` block, which is every project that has not opted in.
 */
export async function getSearchExcludes(schemaDir: string): Promise<string[]> {
    const { searchExcludePatterns } = await import("./schema/generate-postgres-ddl-logic");
    return searchExcludePatterns(await tablesIn(schemaDir));
}

/**
 * Every `generated column → column it reads` edge in the database.
 *
 * Read from `pg_depend` rather than by matching names in the expression text:
 * a generated column's `pg_attrdef` row carries one `deptype = 'n'` dependency
 * per column its expression references, which is the catalogue's own answer and
 * cannot be fooled by a column name that also appears inside a string literal
 * or as part of a longer identifier.
 *
 * Used by `db push` to find what has to come out of the way before Atlas runs —
 * see `generated-column-conflicts.ts` for why that is necessary at all.
 */
export async function queryGeneratedColumnDependencies(
    databaseUrl: string
): Promise<GeneratedColumnDependency[]> {
    return withAppClient(databaseUrl, async client => {
        const res = await client.query(`
            SELECT n.nspname       AS "schema",
                   c.relname       AS "table",
                   gen.attname     AS "column",
                   dep.attname     AS "dependsOn"
            FROM pg_attrdef ad
            JOIN pg_class c         ON c.oid = ad.adrelid
            JOIN pg_namespace n     ON n.oid = c.relnamespace
            JOIN pg_attribute gen   ON gen.attrelid = ad.adrelid AND gen.attnum = ad.adnum
            JOIN pg_depend d        ON d.classid = 'pg_attrdef'::regclass
                                   AND d.objid = ad.oid
                                   AND d.refclassid = 'pg_class'::regclass
                                   AND d.refobjid = ad.adrelid
                                   AND d.deptype = 'n'
            JOIN pg_attribute dep   ON dep.attrelid = ad.adrelid AND dep.attnum = d.refobjsubid
            WHERE gen.attgenerated <> ''
              AND NOT gen.attisdropped
              AND NOT dep.attisdropped;
        `);
        return res.rows as GeneratedColumnDependency[];
    });
}

/**
 * Every `policy → column it reads` edge, for `findPolicyBlockedStatements`:
 * the columns PostgreSQL will not retype while the policy exists.
 */
export async function queryPolicyColumnDependencies(databaseUrl: string): Promise<PolicyColumnDependency[]> {
    return withAppClient(databaseUrl, async client => {
        const res = await client.query(`
            SELECT n.nspname     AS "schema",
                   c.relname     AS "table",
                   a.attname     AS "column",
                   p.oid::int    AS "policyOid",
                   p.polname     AS "policy"
            FROM pg_depend d
            JOIN pg_policy p     ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid
            JOIN pg_class c      ON c.oid = d.refobjid
            JOIN pg_namespace n  ON n.oid = c.relnamespace
            JOIN pg_attribute a  ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
            WHERE d.refclassid = 'pg_class'::regclass
              AND d.refobjsubid > 0
              AND NOT a.attisdropped;
        `);
        return res.rows as PolicyColumnDependency[];
    });
}

/**
 * Run each blocked plan statement with the policies in its way dropped and
 * recreated around it, all in one transaction: see `policy-column-conflicts.ts`
 * for why never in two. A failure rolls everything back, policies included,
 * and is rethrown naming the statement.
 */
export async function retypeAroundPolicies(databaseUrl: string, blocked: PolicyBlockedStatement[]): Promise<void> {
    if (blocked.length === 0) return;
    await withAppClient(databaseUrl, async client => {
        await client.query("BEGIN");
        for (const item of blocked) {
            const res = await client.query(`
                SELECT p.polname AS name, n.nspname AS schema, c.relname AS "table",
                       p.polcmd::text AS command, p.polpermissive AS permissive,
                       ARRAY(SELECT CASE WHEN r = 0 THEN 'public' ELSE pg_get_userbyid(r)::text END
                             FROM unnest(p.polroles) AS r) AS roles,
                       pg_get_expr(p.polqual, p.polrelid) AS using,
                       pg_get_expr(p.polwithcheck, p.polrelid) AS "withCheck",
                       obj_description(p.oid, 'pg_policy') AS comment
                FROM pg_policy p
                JOIN pg_class c ON c.oid = p.polrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE p.oid = ANY($1::oid[])
                ORDER BY p.polname
            `, [item.policies.map(policy => policy.oid)]);
            const definitions = res.rows as PolicyDefinition[];
            for (const definition of definitions) await client.query(dropPolicySql(definition));
            try {
                await client.query(item.statement);
            } catch (err) {
                throw new Error(`${item.statement}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
            }
            for (const definition of definitions) {
                for (const statement of recreatePolicySql(definition)) await client.query(statement);
            }
        }
        await client.query("COMMIT");
    });
}

/**
 * Apply `backend/sql/*.sql` (see `schema/sql-files.ts`) through the shared
 * applier (`schema/sql-files-apply.ts`), which a provisioning boot runs too:
 * each new or changed file in its own transaction, under the advisory lock a
 * deploying instance takes, recorded in `corabase.sql_files`. A failure rolls
 * back that file alone and is rethrown naming it. With `dryRun`, nothing is
 * written and the plan is only returned (an absent ledger reads as empty).
 */
export async function applySqlFiles(databaseUrl: string, dir: string, options: { dryRun?: boolean } = {}): Promise<SqlFilesPlan> {
    const files = readSqlFiles(dir);
    return withAppClient(databaseUrl, client => applySqlFilesOn(pgClientSqlFilesSession(client), files, {
        ...options,
        warn: (message) => console.warn(chalk.yellow(`  ⚠  ${message}`))
    }));
}

/**
 * Every column in the database with its current type, for the destructive
 * gate to tell a widening `ALTER COLUMN … TYPE` from one that loses data.
 */
export async function queryColumnTypes(databaseUrl: string): Promise<ExistingColumnType[]> {
    return withAppClient(databaseUrl, async client => (await client.query<ExistingColumnType>(COLUMN_TYPES_SQL)).rows);
}

/**
 * Drop the generated columns standing in the way of an apply.
 *
 * Their indexes and their `COMMENT ON COLUMN` stamp go with them, which is
 * exactly right: `applySearchDdl` rebuilds all three from `search.sql` and a
 * surviving stamp would make the rebuilt column look like drift.
 */
export async function dropGeneratedColumns(
    databaseUrl: string,
    statements: string[]
): Promise<void> {
    if (statements.length === 0) return;
    await withAppClient(databaseUrl, async client => {
        for (const statement of statements) {
            await client.query(statement);
        }
    });
}

/**
 * The generated SQL for the project's `vector` properties, if it has any.
 *
 * @param sqlDir directory holding the generated SQL. Defaults to
 *        `.corabase/sql` under the working directory.
 */
export function readVectorDdl(sqlDir: string = generatedSqlDir()): string {
    const vectorFile = path.join(sqlDir, "vector.sql");
    if (!fs.existsSync(vectorFile)) return "";
    return fs.readFileSync(vectorFile, "utf-8").trim();
}

/**
 * Install pgvector and bring the vector columns and their ANN indexes up to
 * date.
 *
 * Runs *after* Atlas, like {@link applySearchDdl} and for the same reason: the
 * statements are `ALTER TABLE … ADD COLUMN`, so the table has to exist. Atlas
 * is told to ignore these objects entirely ({@link getVectorExcludes}) — it
 * cannot manage a type its dev database is structurally incapable of having,
 * and left to itself it would plan a `DROP COLUMN` for every one.
 *
 * A no-op when no collection declares a `vector` property. A failure is *not*
 * swallowed: a push that reported success while the embedding column never
 * appeared is how a project ends up with vector search configured, no error
 * anywhere, and no results.
 */
export async function applyVectorDdl(
    databaseUrl: string,
    sqlDir: string = generatedSqlDir()
): Promise<void> {
    const sql = readVectorDdl(sqlDir);
    if (!sql) return;

    const { vectorExtensionHint } = await import("./schema/vector-index");
    try {
        await withAppClient(databaseUrl, client => client.query(sql));
    } catch (err) {
        // The boot ensure explains this failure and the push has to as well —
        // it is the same missing extension, and a push is the *more* likely
        // place to meet it. Without this the developer gets a bare
        // `type "vector" does not exist`, which names nothing they can act on
        // and reads like a broken database rather than a line of config.
        const message = err instanceof Error ? err.message : String(err);
        const hint = vectorExtensionHint(message);
        if (!hint) throw err;
        throw new Error(`${message}${hint}`, { cause: err });
    }
    out(chalk.gray("  ✓ Applied vector columns and ANN indexes"));
}

/**
 * Glob patterns keeping Atlas away from the vector objects.
 *
 * Returns an empty list — and so changes nothing — for a project with no
 * `vector` property, which is every project that has not opted in.
 */
export async function getVectorExcludes(schemaDir: string): Promise<string[]> {
    const { vectorExcludePatterns } = await import("./schema/generate-postgres-ddl-logic");
    return vectorExcludePatterns(await tablesIn(schemaDir));
}

/**
 * The generated SQL for the project's `autoValue: "on_update"` properties, if
 * it has any.
 *
 * @param sqlDir directory holding the generated SQL. Defaults to
 *        `.corabase/sql` under the working directory.
 */
export function readTriggersDdl(sqlDir: string = generatedSqlDir()): string {
    const triggersFile = path.join(sqlDir, "triggers.sql");
    if (!fs.existsSync(triggersFile)) return "";
    return fs.readFileSync(triggersFile, "utf-8").trim();
}

/**
 * Install the `updated_at` trigger function and bind it to every column that
 * asked for one.
 *
 * Runs *after* Atlas, like {@link applySearchDdl} and {@link applyVectorDdl}:
 * a trigger needs its table and its column to exist. Atlas is told to ignore
 * the triggers ({@link getTriggerExcludes}) because it cannot manage a function
 * at all — its free tier refuses to parse a desired state containing one.
 *
 * A no-op when no property declares `autoValue: "on_update"`. A failure is
 * *not* swallowed: a push that reported success while the trigger never
 * appeared is how `updated_at` ends up silently stale for every writer that is
 * not the driver, which is the whole reason the trigger exists.
 */
export async function applyTriggersDdl(
    databaseUrl: string,
    sqlDir: string = generatedSqlDir()
): Promise<void> {
    const sql = readTriggersDdl(sqlDir);
    if (!sql) return;

    await withAppClient(databaseUrl, client => client.query(sql));
    out(chalk.gray("  ✓ Applied `updated_at` triggers"));
}

/** The generated SQL for the collections' views, if any declares one. */
export function readViewsDdl(sqlDir: string = generatedSqlDir()): string {
    const viewsFile = path.join(sqlDir, "views.sql");
    if (!fs.existsSync(viewsFile)) return "";
    return fs.readFileSync(viewsFile, "utf-8").trim();
}

/**
 * Create, or recreate where its query changed, every collection's view.
 *
 * Runs *after* Atlas and the triggers: a view reads tables, and Atlas manages
 * no views on its free tier. A failure is not swallowed — a push that reported
 * success while a view was missing would serve every read of it a 500.
 */
export async function applyViewsDdl(
    databaseUrl: string,
    sqlDir: string = generatedSqlDir()
): Promise<void> {
    const sql = readViewsDdl(sqlDir);
    if (!sql) return;

    await withAppClient(databaseUrl, client => client.query(sql));
    out(chalk.gray("  ✓ Applied views"));
}

/** @see getSearchExcludes */
export async function getTriggerExcludes(schemaDir: string): Promise<string[]> {
    const { triggerExcludePatterns } = await import("./schema/generate-postgres-ddl-logic");
    return triggerExcludePatterns(await tablesIn(schemaDir));
}

/**
 * Query the live database for every user table/view outside the system
 * catalogs. Separated from {@link getTableExcludes} so its failure mode can
 * be handled explicitly (fail closed) and so tests can inject a stub.
 */
/** An index as the catalogue names it: its schema, its table and its own name. */
export interface ExistingIndex {
    schema: string;
    table: string;
    index: string;
}

/**
 * Every index Postgres holds on a table, by its parts — never joined with `.`,
 * which a name may itself contain.
 *
 * Constraint-backed indexes are left out: a `PRIMARY KEY` or a `UNIQUE` is a
 * *constraint* to Atlas, diffed from the constraint declaration, and naming its
 * index in an exclude would shield the constraint itself.
 */
export async function queryExistingIndexes(databaseUrl: string): Promise<ExistingIndex[]> {
    return withAppClient(databaseUrl, async client => {
        const res = await client.query<ExistingIndex>(`
            SELECT n.nspname AS "schema", t.relname AS "table", i.relname AS "index"
            FROM pg_index x
            JOIN pg_class i ON i.oid = x.indexrelid
            JOIN pg_class t ON t.oid = x.indrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND t.relkind IN ('r', 'p')
              AND NOT EXISTS (
                  SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid
              );
        `);
        return res.rows;
    });
}

/**
 * Glob patterns keeping Atlas away from indexes that are not Corabase's.
 *
 * The problem this solves is live and predates the `indexes:` block. `db push`
 * is declarative, so an index on a managed table that is absent from
 * `schema.sql` is drift — and Atlas plans `DROP INDEX` for it. Verified
 * against atlas v1.2.3: create one by hand, re-run an unchanged push, and the
 * plan is a bare drop. `DROP INDEX` is not in `DESTRUCTIVE_PATTERNS`, so the
 * auto-approved apply took it without asking. Until now the only way to have
 * an index at all was to write it by hand, which made that the *only* outcome.
 *
 * Ownership rather than a prompt, because once indexes are declarable a drop
 * is usually correct: removing one from the config should remove it from the
 * database, quietly. What must never be dropped is an index Corabase never
 * created — a hand-written one, or one an introspected database arrived with.
 * {@link isCorabaseIndexName} is the test, the same arrangement
 * `isGeneratedPolicyName` uses to let policy reconciliation drop only what it
 * generated.
 *
 * The named-in-the-desired-state check comes first and is what makes removal
 * work: a declared index that the author has just deleted still matches the
 * name pattern, is no longer in the plan, and so is *not* excluded — Atlas
 * drops it, as intended.
 *
 * Three-part `schema.table.index`, never two: a two-part pattern reads as a
 * *table* named `<index>` in a *schema* named `<table>`, matches nothing, and
 * reports no error — the trap already recorded for the search excludes. And
 * spelled by `atlasExcludePattern`: a raw `orders_idx[v1]` is a glob that
 * matches `orders_idxv`, so that index was dropped with no prompt.
 */
export async function getForeignIndexExcludes(
    databaseUrl: string,
    schemaDir: string,
    deps: {
        queryExistingIndexes?: (databaseUrl: string) => Promise<ExistingIndex[]>;
        getManagedIndexNames?: (schemaDir: string) => Promise<Set<string>>;
    } = {}
): Promise<string[]> {
    const queryIndexes = deps.queryExistingIndexes ?? queryExistingIndexes;
    const getManaged = deps.getManagedIndexNames ?? managedIndexNames;

    const managed = await getManaged(schemaDir);

    let existing: ExistingIndex[];
    try {
        existing = await queryIndexes(databaseUrl);
    } catch (err) {
        // Fails CLOSED, like getTableExcludes: without the catalogue we cannot
        // tell a foreign index from one of ours, and guessing wrong destroys
        // an index somebody is relying on.
        throw new ExcludeIntrospectionError(
            `Failed to introspect the database for unmanaged indexes: ${err instanceof Error ? err.message : String(err)}`,
            err
        );
    }

    return existing
        .filter(({ index }) => {
            if (managed.has(index)) return false;   // ours, and still declared
            return !isCorabaseIndexName(index);       // ours, but no longer declared -> let it drop
        })
        .map(({ schema, table, index }) => atlasExcludePattern(schema, table, index));
}

/**
 * The index names the current tables would create — search, vector and
 * declared alike. Anything Atlas would emit is by definition not foreign.
 */
async function managedIndexNames(schemaDir: string): Promise<Set<string>> {
    const tables = await tablesIn(schemaDir);
    const { searchExcludePatterns, vectorExcludePatterns } =
        await import("./schema/generate-postgres-ddl-logic");
    const { buildTableIndexSpecs } = await import("./schema/table-index");

    const names = new Set<string>(
        tables.flatMap(table => buildTableIndexSpecs(table.descriptor)).map(spec => spec.indexName)
    );
    // Search and vector objects are excluded from Atlas wholesale by their own
    // patterns; listing them here too is harmless and keeps this the single
    // answer to "is this index one of ours". The doc comment above claimed
    // vector was here long before it was — so an ANN index answered that
    // question with "somebody else's".
    for (const pattern of [...searchExcludePatterns(tables), ...vectorExcludePatterns(tables)]) {
        const object = excludePatternParts(pattern)?.[2];
        if (object !== undefined) names.add(object);
    }
    return names;
}

/** Every CHECK and EXCLUDE constraint the database holds. @see UNDECLARABLE_CONSTRAINTS_SQL */
export async function queryUndeclarableConstraints(databaseUrl: string): Promise<ExistingConstraint[]> {
    return withAppClient(databaseUrl, async client =>
        (await client.query<ExistingConstraint>(UNDECLARABLE_CONSTRAINTS_SQL)).rows);
}

/**
 * Patterns keeping Atlas away from the CHECK and EXCLUDE constraints the
 * collections do not declare — which, since a collection cannot declare
 * either, is all of them. See `schema/undeclarable-constraints.ts`.
 *
 * Fails CLOSED, like {@link getTableExcludes}: without the catalogue nothing
 * says which constraints are there, and a partial list lets the push drop a
 * rule the database enforces. `desiredSql` is the `schema.sql` Atlas is about
 * to diff against; a constraint it declares is Atlas's to manage.
 */
export async function getUndeclaredConstraintExcludes(
    databaseUrl: string,
    desiredSql: string,
    deps: { queryConstraints?: (databaseUrl: string) => Promise<ExistingConstraint[]> } = {}
): Promise<string[]> {
    const queryConstraints = deps.queryConstraints ?? queryUndeclarableConstraints;
    let existing: ExistingConstraint[];
    try {
        existing = await queryConstraints(databaseUrl);
    } catch (err) {
        throw new ExcludeIntrospectionError(
            `Failed to introspect the database for CHECK and EXCLUDE constraints: ${err instanceof Error ? err.message : String(err)}`,
            err
        );
    }
    return undeclaredConstraintExcludes(existing, desiredSql);
}

/** A type by schema and name. */
export interface ExistingType {
    schema: string;
    name: string;
}

/** A table or view as the catalogue names it. */
export interface ExistingTable {
    schema: string;
    table: string;
    /**
     * The enum, domain and range types its columns are of (an array column:
     * its element type) — what Atlas would drop from under it were the table
     * excluded and the type not.
     */
    types?: readonly ExistingType[];
}

export async function queryExistingTables(databaseUrl: string): Promise<ExistingTable[]> {
    return withAppClient(databaseUrl, async client => {
        const res = await client.query<ExistingTable>(`
            SELECT t.table_schema AS "schema", t.table_name AS "table", COALESCE(used.types, '[]'::json) AS "types"
            FROM information_schema.tables t
            LEFT JOIN LATERAL (
                SELECT json_agg(DISTINCT jsonb_build_object('schema', tn.nspname, 'name', ty.typname)) AS types
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                JOIN pg_type col ON col.oid = a.atttypid
                JOIN pg_type ty ON ty.oid = CASE WHEN col.typcategory = 'A' AND col.typelem <> 0 THEN col.typelem ELSE col.oid END
                JOIN pg_namespace tn ON tn.oid = ty.typnamespace
                WHERE n.nspname = t.table_schema AND c.relname = t.table_name AND ty.typtype IN ('e', 'd', 'r')
            ) used ON true
            WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema')
              AND t.table_type IN ('BASE TABLE', 'VIEW');
        `);
        return res.rows;
    });
}

/**
 * Every schema in the database that is not Postgres's own (`pg_*`,
 * `information_schema`) — including the ones that hold no table, which
 * {@link queryExistingTables} cannot see and Atlas still plans to drop.
 */
export async function queryExistingSchemas(databaseUrl: string): Promise<string[]> {
    return withAppClient(databaseUrl, async client => {
        const res = await client.query<{ schema: string }>(`
            SELECT nspname AS "schema"
            FROM pg_namespace
            WHERE nspname <> 'information_schema' AND nspname NOT LIKE 'pg\\_%';
        `);
        return res.rows.map(row => row.schema);
    });
}

/**
 * Raised when the exclude list could not be built. `db push` MUST abort on
 * this rather than continue: the exclude list is the only thing shielding
 * non-collection (user/system) tables from the auto-approved declarative
 * apply. A partial list — the old fail-open behaviour — meant a transient
 * introspection hiccup dropped every table not present in `schema.sql`.
 */
export class ExcludeIntrospectionError extends Error {
    constructor(message: string, readonly cause?: unknown) {
        super(message);
        this.name = "ExcludeIntrospectionError";
    }
}

/**
 * Build the `--exclude` list that protects tables Corabase doesn't manage from
 * the declarative apply. Anything not backing a collection (or its M2M
 * junctions) is excluded so Atlas never drops it.
 *
 * A schema no declared table lives in is excluded whole — the schema object
 * and everything in it — as `rebase` and `auth` are. Excluding only its tables
 * left the schema itself in the diff, and Atlas planned `DROP SCHEMA … CASCADE`
 * for it, which takes the excluded tables with it: another application's
 * `legacy` schema, or a Supabase database's `storage`, `realtime`,
 * `extensions`. The destructive gate then refused every non-interactive push
 * over a change nobody made, and a push confirmed for a column the user did
 * mean to drop dropped the other schema too. Everything the desired state
 * creates lives in a declared table's schema, so nothing it needs is hidden.
 *
 * The same holds one level down: an enum (domain, range) type an excluded
 * table's column is of is excluded too, unless a table Atlas manages uses it.
 * Left in, Atlas planned `DROP TYPE` for another application's enum in
 * `public` — refused by the gate, and failing on the dependency when
 * confirmed, which rolled back the user's real change with it.
 *
 * The framework's table schema, `corabase`, is excluded whole only while no
 * declared table lives in it. An app table declared `schema: "corabase"` (or
 * `"cora"` or `"rebase"`, which read as it) is the app's, and Atlas manages it like
 * any other: a retype, a dropped column, a new index or a changed default on
 * it used to be skipped while the push said "Schema is synced". Everything
 * else there stays out of Atlas's reach, by name — see
 * {@link frameworkSchemaExcludes}.
 *
 * Fails **closed**: if the database can't be introspected we cannot know
 * which tables to protect, so we throw {@link ExcludeIntrospectionError}
 * instead of returning a near-empty list and letting the caller drop
 * everything.
 *
 * `deps` is injectable for tests; production uses the real pg-backed queries.
 */
export async function getTableExcludes(
    databaseUrl: string,
    schemaDir: string,
    deps: {
        queryExistingTables?: (databaseUrl: string) => Promise<ExistingTable[]>;
        queryExistingSchemas?: (databaseUrl: string) => Promise<string[]>;
        getIncludes?: (schemaDir: string) => Promise<string[]>;
        querySchemaObjects?: (databaseUrl: string, schema: string) => Promise<SchemaObjects>;
        getAuthTables?: (schemaDir: string) => Promise<string[]>;
    } = {}
): Promise<string[]> {
    const getIncludes = deps.getIncludes ?? getTableIncludes;
    const queryTables = deps.queryExistingTables ?? queryExistingTables;
    const querySchemas = deps.queryExistingSchemas ?? queryExistingSchemas;
    const queryObjects = deps.querySchemaObjects ?? querySchemaObjects;
    const getAuthTables = deps.getAuthTables ?? authTablesIn;

    const includes = await getIncludes(schemaDir);

    let existingTables: ExistingTable[];
    let existingSchemas: string[];
    try {
        existingTables = await queryTables(databaseUrl);
        existingSchemas = await querySchemas(databaseUrl);
    } catch (err) {
        throw new ExcludeIntrospectionError(
            `Failed to introspect the database for unmapped tables: ${err instanceof Error ? err.message : String(err)}`,
            err
        );
    }

    // A schema is the project's when a declared table (or junction) names it.
    // Read as a prefix, so a schema whose own name holds a dot is never taken
    // for undeclared — the worst a near miss does is keep per-table excludes.
    const declaredSchema = (schema: string): boolean => includes.some(include => include.startsWith(`${schema}.`));

    // `corabase` table by table when the app declares a table there — except on
    // a database whose tables have not moved there yet (still on `rebase`, or on
    // `cora` as 0.40 and 0.41 left them; only ever read so under `--dry-run`: a
    // real push moves them first), where what `corabase` will hold is the move's
    // to decide and nothing there is the app's yet.
    const pendingMove = !existingSchemas.includes(CORABASE_TABLE_SCHEMA)
        && (existingSchemas.includes(LEGACY_CORABASE_SCHEMA) || existingSchemas.includes(CORABASE_FUNCTION_SCHEMA));
    const tablesByObject = declaredSchema(CORABASE_TABLE_SCHEMA) && !pendingMove;

    // Schemas the declarative apply must never touch. `cora` holds the SQL
    // helper functions and the views that keep `cora.<table>` answering (and,
    // on a database the table move has not reached, the tables); `rebase` is
    // the 0.40 compatibility schema (views and function wrappers, and on a
    // database the 0.40 move has not reached, everything). Excluding both the
    // schema object AND its contents keeps Atlas from planning a
    // `DROP SCHEMA … CASCADE` — which on a live database would take the
    // user/auth tables with it. `corabase` is on it while no declared table
    // lives there. `atlas_schema_revisions.*` covers a revision table living
    // outside the `corabase` schema — an externally managed Atlas setup — which
    // the apply must not plan changes against either.
    //
    // `auth` stays on this list even though Corabase no longer creates it, and
    // that is the point: on a database still holding the pre-1.0 schema it must
    // survive until the guarded cleanup retires it, and on a Supabase database
    // it is somebody else's and must never be in scope at all. Removing it here
    // would let a `db push` plan `DROP SCHEMA auth CASCADE` against a live
    // Supabase installation.
    const excludes: string[] = [
        "atlas_schema_revisions.*", "auth", "auth.*",
        ...(tablesByObject ? [] : [CORABASE_TABLE_SCHEMA, `${CORABASE_TABLE_SCHEMA}.*`]),
        CORABASE_FUNCTION_SCHEMA, `${CORABASE_FUNCTION_SCHEMA}.*`,
        LEGACY_CORABASE_SCHEMA, `${LEGACY_CORABASE_SCHEMA}.*`
    ];
    const wholeSchemas = new Set(["auth", CORABASE_FUNCTION_SCHEMA, LEGACY_CORABASE_SCHEMA, ...(tablesByObject ? [] : [CORABASE_TABLE_SCHEMA])]);

    // `public` holding no declared table, beside a schema that does, is
    // excluded object by object rather than whole. Every database Atlas plans
    // in has a `public` schema, and with it excluded from the target and the
    // scratch database alike, Atlas aborts the plan: "the planned state does
    // not match the desired state" (`CREATE SCHEMA "public"` on one side
    // only; measured on the pinned 1.2.3). So a project whose every table is
    // in `corabase`, or in a schema of its own, could not push at all.
    const publicByObject = includes.length > 0 && !declaredSchema("public")
        && existingSchemas.includes("public");
    // Read from the catalogue below, object by object, not from `existingTables`.
    const byObject = new Set([...(tablesByObject ? [CORABASE_TABLE_SCHEMA] : []), ...(publicByObject ? ["public"] : [])]);
    const elsewhere = (schema: string): boolean => !byObject.has(schema);

    for (const schema of new Set([...existingSchemas, ...existingTables.map(t => t.schema)])) {
        if (wholeSchemas.has(schema) || declaredSchema(schema) || byObject.has(schema)) continue;
        wholeSchemas.add(schema);
        excludes.push(atlasExcludePattern(schema), `${atlasExcludePattern(schema)}.*`);
    }

    const excluded = (t: ExistingTable): boolean => wholeSchemas.has(t.schema) || !includes.includes(`${t.schema}.${t.table}`);
    for (const t of existingTables) {
        if (!wholeSchemas.has(t.schema) && elsewhere(t.schema) && excluded(t)) excludes.push(atlasExcludePattern(t.schema, t.table));
    }

    const typeKey = (type: ExistingType): string => JSON.stringify([type.schema, type.name]);
    const managedTypes = new Set(existingTables.filter(t => !excluded(t)).flatMap(t => (t.types ?? []).map(typeKey)));
    const excludedTypes = new Set<string>();
    for (const type of existingTables.filter(excluded).flatMap(t => t.types ?? [])) {
        const key = typeKey(type);
        if (wholeSchemas.has(type.schema) || !elsewhere(type.schema) || managedTypes.has(key) || excludedTypes.has(key)) continue;
        excludedTypes.add(key);
        excludes.push(atlasExcludePattern(type.schema, type.name));
    }

    const objectsIn = async (schema: string): Promise<SchemaObjects> => {
        try {
            return await queryObjects(databaseUrl, schema);
        } catch (err) {
            throw new ExcludeIntrospectionError(
                `Failed to introspect the "${schema}" schema: ${err instanceof Error ? err.message : String(err)}`,
                err
            );
        }
    };

    if (publicByObject) {
        // Nothing in it is declared: every relation and every type, by name.
        const objects = await objectsIn("public");
        for (const name of new Set([...objects.relations, ...objects.types.map(type => type.name)])) {
            excludes.push(atlasExcludePattern("public", name));
        }
    }

    if (tablesByObject) {
        const objects = await objectsIn(CORABASE_TABLE_SCHEMA);
        let authTables: string[];
        try {
            authTables = await getAuthTables(schemaDir);
        } catch (err) {
            throw new ExcludeIntrospectionError(
                `Failed to read the project's auth table: ${err instanceof Error ? err.message : String(err)}`,
                err
            );
        }
        excludes.push(...frameworkSchemaExcludes(includes, objects, authTables));
    }

    return excludes;
}

/** What a schema holds that Atlas could see: its relations and its standalone types. */
export interface SchemaObjects {
    /** Every table, view, materialized view and foreign table, by name. */
    relations: readonly string[];
    /** Every enum, domain, range and standalone composite type, with the tables whose columns are of it (as `schema.table`). */
    types: readonly { name: string; usedBy: readonly string[] }[];
}

/**
 * The excludes that keep Atlas off everything in `corabase` but the app's own
 * declared tables, once the app declares one there.
 *
 * - The framework's tables by name, whether or not they exist yet: the
 *   internal tables and the auth users table ({@link withheldTablesIn}), and
 *   the project's `defineAuthTable` when it lives in `corabase`. Always, even when
 *   a declared table shares the name: the users table is one, and the
 *   framework provisions its columns — Atlas planning against the declaration
 *   would drop or retype them. On a fresh database the desired state's
 *   `corabase.users` would otherwise be created by Atlas ahead of auth.
 * - Every other relation in `corabase` no declared table backs: a framework table
 *   off that list (storage, webhooks, a newer release's), a view.
 * - Every type there no managed table's column is of: a framework enum, one
 *   nothing uses any more. An app enum on a declared table stays Atlas's.
 *
 * Functions, triggers, sequences and views are not Atlas's to see at all on
 * its free tier (it does not inspect them; measured on the pinned 1.2.3), and
 * `cora` (the functions and the compatibility views) and `rebase` are
 * excluded whole.
 */
export function frameworkSchemaExcludes(
    includes: readonly string[],
    objects: SchemaObjects,
    authTables: readonly string[]
): string[] {
    const framework = new Set([
        ...withheldTablesIn(CORABASE_TABLE_SCHEMA),
        ...authTables.filter(name => name.startsWith(`${CORABASE_TABLE_SCHEMA}.`)).map(name => name.slice(CORABASE_TABLE_SCHEMA.length + 1))
    ]);
    const managed = (qualified: string): boolean =>
        includes.includes(qualified)
        && !(qualified.startsWith(`${CORABASE_TABLE_SCHEMA}.`) && framework.has(qualified.slice(CORABASE_TABLE_SCHEMA.length + 1)));
    const excluded = new Set(framework);
    for (const relation of objects.relations) {
        if (!managed(`${CORABASE_TABLE_SCHEMA}.${relation}`)) excluded.add(relation);
    }
    for (const type of objects.types) {
        if (!type.usedBy.some(managed)) excluded.add(type.name);
    }
    return [...excluded].map(name => atlasExcludePattern(CORABASE_TABLE_SCHEMA, name));
}

/**
 * The relations and standalone types in `schema`, read from `pg_class` and
 * `pg_type` — not `information_schema`, which shows only what this role holds
 * a privilege on, while Atlas sees (and plans against) the rest.
 */
export async function querySchemaObjects(databaseUrl: string, schema: string): Promise<SchemaObjects> {
    return withAppClient(databaseUrl, async client => {
        const relations = await client.query<{ name: string }>(`
            SELECT c.relname AS name
            FROM pg_class c
            WHERE c.relnamespace = to_regnamespace($1) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        `, [schema]);
        const types = await client.query<{ name: string; usedBy: string[] }>(`
            SELECT t.typname AS name,
                   COALESCE((
                       SELECT array_agg(DISTINCT n.nspname || '.' || c.relname)
                       FROM pg_attribute a
                       JOIN pg_class c ON c.oid = a.attrelid AND c.relkind IN ('r', 'p')
                       JOIN pg_namespace n ON n.oid = c.relnamespace
                       JOIN pg_type col ON col.oid = a.atttypid
                       WHERE a.attnum > 0 AND NOT a.attisdropped
                         AND (col.oid = t.oid OR (col.typcategory = 'A' AND col.typelem = t.oid))
                   ), ARRAY[]::text[]) AS "usedBy"
            FROM pg_type t
            LEFT JOIN pg_class r ON r.oid = t.typrelid
            WHERE t.typnamespace = to_regnamespace($1)
              AND (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND r.relkind = 'c'))
        `, [schema]);
        return {
            relations: relations.rows.map(row => row.name),
            types: types.rows
        };
    });
}

/**
 * The note `db push` prints for the auth users table when the app declares a
 * change there that the push does not apply — see `schema/push-auth-table-note.ts`.
 * Empty when nothing is pending, and when the table cannot be read: a note is
 * not worth failing a push over.
 */
export async function readAuthTableNotes(databaseUrl: string, schemaDir: string): Promise<string[]> {
    const { planSchema } = await import("./schema/plan/plan-schema");
    const { authTableNotes } = await import("./schema/push-auth-table-note");
    try {
        const tables = await tablesIn(schemaDir);
        const auth = tables.find(table => table.descriptor.auth !== undefined)?.descriptor;
        if (!auth || auth.schema !== CORABASE_TABLE_SCHEMA) return [];
        const planned = planSchema(tables).tables.find(table => table.schema === auth.schema && table.table === auth.table);
        if (!planned) return [];
        const live = await withAppClient(databaseUrl, async client => (await client.query<{ column: string; type: string }>(`
            SELECT a.attname AS "column", format_type(a.atttypid, a.atttypmod) AS "type"
            FROM pg_attribute a
            WHERE a.attrelid = to_regclass(format('%I.%I', $1::text, $2::text)) AND a.attnum > 0 AND NOT a.attisdropped
        `, [auth.schema, auth.table])).rows);
        return authTableNotes(planned, live);
    } catch {
        return [];
    }
}

/** The tables declared with `defineAuthTable`, as `schema.table`. */
export async function authTablesIn(schemaDir: string): Promise<string[]> {
    return (await tablesIn(schemaDir))
        .map(table => table.descriptor)
        .filter(descriptor => descriptor.auth !== undefined)
        .map(descriptor => `${descriptor.schema}.${descriptor.table}`);
}
