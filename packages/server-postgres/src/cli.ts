import arg from "arg";
import chalk from "chalk";
import { execa } from "execa";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { out, outWarn, outError } from "./cli-output";
import { resolveTsxLoader } from "./tsx-loader";
import { formatRelativeTime } from "@corabase/utils";
import type { BranchDiff, BranchMergeResult, DatabaseAdmin } from "@corabase/types";
import {
    diagnoseMissingBin,
    detectProjectPackageManager,
    describeBuildScriptRemedy,
    describeAtlasWindowsInstall,
    describeDevAddCommand,
    describeReinstallCommand,
    workspaceMemberDir,
    resolveLocalBin,
    getTableIncludes,
    atlasDevDatabaseUrl,
    createDevDatabase,
    describeDevDatabaseFailure,
    dropDevDatabase,
    applySearchDdl,
    getSearchExcludes,
    readSearchDdl,
    applyVectorDdl,
    getVectorExcludes,
    readVectorDdl,
    applyTriggersDdl,
    applyViewsDdl,
    readViewsDdl,
    getTriggerExcludes,
    readTriggersDdl,
    getTableExcludes,
    getForeignIndexExcludes,
    getUndeclaredConstraintExcludes,
    queryUndeclarableConstraints,
    ExcludeIntrospectionError,
    queryGeneratedColumnDependencies,
    queryPolicyColumnDependencies,
    applySqlFiles,
    retypeAroundPolicies,
    queryColumnTypes,
    dropGeneratedColumns,
    withAppClient,
    withCompatViewsLiftedAt,
    readAuthTableNotes,
    closeAppClients
} from "./cli-helpers";
import {
    checkDatabaseConnectivity,
    diagnoseAtlasFailure,
    diagnoseDbError,
    formatForeignGeneratedColumnBanner,
    isAuthFailure,
    isEconnrefused,
    isSslNotEnabled,
    reportCommandFailure
} from "./cli-errors";
import { forAtlas, redactConnectionPasswords } from "./utils/connection-string";
import { ADMIN_POLICY_ROLE_SQL, dropLegacyAuthSchema, RLS_BOOTSTRAP_SQL, REQUEST_ROLE_FUNCTION_SQL } from "./schema/rls-bootstrap-sql";
import { declaredRlsPolicyShape, CORABASE_ADMIN_ROLE, CORABASE_FUNCTION_SCHEMA, CORABASE_TABLE_SCHEMA } from "@corabase/types";

import { describeDestructiveFindings, detectDestructiveStatements, decidePushSafety, destructiveOptInFlag, extractPlanStatements, warnIfYesApprovedDestructive, type DestructiveStatement, type ExistingColumnType } from "./schema/destructive-sql";
import type { LegacyRename } from "./schema/push-legacy-renames";
import { declaredIndexesIfNotExists, indexAdoptionStatement, type IndexAdoption } from "./schema/index-adoption";
import {
    parseColumnMutations,
    findGeneratedColumnConflicts,
    partitionByOwnership,
    dropGeneratedColumnStatements,
    migrationDropPreamble,
    describeConflict
} from "./schema/generated-column-conflicts";
import { describeBlocked, findPolicyBlockedStatements } from "./schema/policy-column-conflicts";
import { draftSqlFiles, sqlFilesDir, type SqlFilesPlan } from "./schema/sql-files";
import { stripCarvedOutStatements } from "./schema/carved-out-migration";
import type { ExistingConstraint } from "./schema/undeclarable-constraints";
import { finishNewMigration, makeAuthTableCreateIdempotent } from "./schema/migration-post-process";
import { acceptsExcludeFlag, buildAtlasArgs, migrateApplyArgs, readsRevisions, takesDevUrl } from "./schema/atlas-argv";
import { ensureAtlasRevisionsTable } from "./schema/atlas-revisions";
import { createApplyReportFilter } from "./schema/atlas-apply-report";
import { nextStepAfterDbGenerate } from "./schema/generate-next-step";
import { CommandStopped, DevDatabaseUnavailable, ScratchDatabase } from "./cli-scratch-database";
import { requestAtlasDevDatabase } from "./atlas-dev-database-request";
import { baselineVersionProblem, describeBaselinePlan, latestRecordedMigration, planBaseline } from "./schema/migrate-baseline";
import { existingTables, provisionedWithoutHistoryProblem, pushOnMigratedDatabaseNote, tablesCreatedBy } from "./schema/migrate-path-guard";
import { promptConfirm } from "./cli-prompt";
import { applyPoliciesFile, applyPushPlan, dryRunPolicyPlan, stampableTables, type PolicyStamping } from "./cli-push";
import { branchNameIn, branchSourceIn, resolveBranchSwitches, unexpectedBranchArgs } from "./branch-argv";
import { assertKnownFlags, parseDriverLine, resolveDriverSwitches, schemaDirIn, type RELAYED_FLAGS } from "./cli-flags";
import {
    DEFAULT_MIGRATIONS_DIR,
    declaredDatabaseKeys,
    migrationsDirUrl,
    resolveDatabaseTarget,
    scopedDatabaseTarget,
    UnknownDatabaseTargetError,
    withDatabaseTarget,
    type DatabaseTarget
} from "./database-target";
import { loadDeclaredResources } from "./schema/declared-resources";
import { assertNoCollectionsFlag, assertSchemaDirExists, DEFAULT_SCHEMA_DIR } from "./cli-schema-dir";
import { DESIRED_STATE_URL, GENERATED_SQL_DIR, generatedSqlDir, prepareGeneratedSqlDir } from "./generated-sql";
import { backupActionOf } from "./backup-argv";
import { isProcessEntry } from "./process-entry";
import { DRIVER_DB_SUBCOMMANDS, isDriverDbSubcommand } from "./db-subcommands";
import type { TableLockResult } from "./schema/ensure-policies";
import type { PolicyRef } from "./security/policy-drift";
import type { DeferredIndexBuild } from "./schema/plan/diff-plan";

import { ACTIVE_BRANCH_DATABASE_ENV, planIsEmpty, planPrune, parseOlderThan } from "./branch-prune";

/**
 * The RLS helpers a migration or a push creates ahead of the policies — with
 * `cora.is_request_role` for a project that declared
 * `rls.policyTarget: "requestRole"`, whose every permissive policy calls it.
 * (`policies.sql` itself creates the `cora_admin` role its server-or-admin
 * policies are written `TO` — `adminRolePreamble`.)
 */
const rlsBootstrapSql = (): string =>
    declaredRlsPolicyShape(scopedDatabaseTarget()?.key).policyTarget === "requestRole"
        ? `${RLS_BOOTSTRAP_SQL}\n${REQUEST_ROLE_FUNCTION_SQL};\n`
        : RLS_BOOTSTRAP_SQL;

const __cliDirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * A script this CLI spawns, and how to run it.
 *
 * Four commands — `schema generate`, the DDL plan, `introspect` and the schema
 * doctor — run as child processes, located by path relative to this file. That
 * path used to be `<dir>/schema/<name>.ts`, which worked only because `files`
 * shipped `src`. When the tarball stopped shipping `src`, every one of those
 * commands broke for every npm consumer at once: the file was simply absent,
 * and the parent CLI reported the absence as "Dependencies are not installed"
 * at projects that had installed perfectly. 0.18.0 shipped that way — a
 * scaffolded project's first `cora dev` could not regenerate its schema and
 * every `GET /api/data/*` answered `Table not found for collection 'posts'`.
 *
 * The build emits each of them beside this file, so a published copy carries
 * the command surface as an artifact. Source still wins where there is no
 * build, which is how the monorepo runs before `pnpm build`.
 *
 * **The interpreter is tsx either way, and that is not incidental.** These
 * scripts load the *project's* table files (`backend/schema`), which are TypeScript and
 * import each other as `./authors.js` — the extension TypeScript tells you to
 * write. Node resolves that literally and fails on a file that does not exist;
 * tsx maps it back. Running the built `.js` under plain `node` therefore fails
 * on the user's code rather than on ours, one directory further from anything
 * the error mentions.
 *
 * tsx's loader in one Node (`node --import`) when it resolves, rather than the
 * `tsx` binary, which is a shell shim and a relay Node in front of that same
 * loader (see `tsx-loader.ts`). The binary stays the fallback — a global tsx.
 * `args` is everything after `bin`, the script included.
 */
function resolveChildScript(name: string):
    | { ok: true; bin: string; args: string[] }
    | { ok: false; reason: "script" | "tsx" } {
    const built = path.join(__cliDirname, "schema", `${name}.js`);
    const source = path.join(__cliDirname, "schema", `${name}.ts`);
    const script = fs.existsSync(built) ? built : fs.existsSync(source) ? source : null;
    if (!script) return { ok: false, reason: "script" };

    const tsxLoader = resolveTsxLoader();
    if (tsxLoader) return { ok: true, bin: process.execPath, args: ["--import", tsxLoader, script] };

    const tsxBin = resolveLocalBin("tsx");
    if (!tsxBin) return { ok: false, reason: "tsx" };

    return { ok: true, bin: tsxBin, args: [script] };
}

/** What to print when {@link resolveChildScript} cannot produce a command. */
function childScriptError(what: string, reason: "script" | "tsx"): string {
    if (reason === "tsx") {
        return `✗ Could not find the tsx binary, which ${what} needs to read your table files (backend/schema). `
            + "Install your project's dependencies and try again.";
    }
    return `✗ The driver's ${what} is missing. This copy of @corabase/server-postgres is `
        + "incomplete — reinstall it, or run its build if you are working in the monorepo.";
}

/**
 * Whether this process can run the generators itself — that is, whether it
 * runs under tsx, the interpreter the project's table files need (see
 * {@link resolveChildScript}). `cora` always starts the driver that way when
 * tsx is installed, which a scaffold guarantees; a driver started with plain
 * `node` keeps the child process, which brings its own tsx.
 */
function generatesInProcess(): boolean {
    const flags = [...process.execArgv, process.env.NODE_OPTIONS ?? ""];
    return flags.some(flag => /(?:^|[\s\\/=])tsx(?:$|[\s\\/@])/.test(flag));
}

/**
 * Run one of the generators in this process — see `schema/generate-files.ts`
 * for why a one-shot generation no longer gets a process of its own.
 *
 * The messages and the exit code are the child's: a generator that failed has
 * printed its own error, and this adds the one-line verdict; one that could not
 * even be loaded is reported the way a child that never started was.
 */
async function generateInProcess(
    what: string,
    label: string,
    run: (generators: typeof import("./schema/generate-files")) => Promise<void>
): Promise<void> {
    let generators: typeof import("./schema/generate-files");
    try {
        generators = await import("./schema/generate-files");
    } catch (err) {
        outError(chalk.red(`✗ Failed to run ${what}: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
    }
    try {
        await run(generators);
    } catch (err) {
        if (err instanceof generators.GenerationFailed) {
            outError(chalk.red(`✗ ${label} generation failed — nothing was applied.`));
        } else {
            outError(chalk.red(`✗ Failed to run ${what}: ${err instanceof Error ? err.message : String(err)}`));
        }
        process.exit(1);
    }
}



async function loadEnv(): Promise<void> {
    try {
        const dotenv = await import("dotenv");
        const envPaths = [
            process.env.DOTENV_CONFIG_PATH,
            path.resolve(process.cwd(), ".env"),
            path.resolve(process.cwd(), "../.env"),
            path.resolve(process.cwd(), "../../.env")
        ].filter(Boolean) as string[];

        for (const p of envPaths) {
            if (fs.existsSync(p)) {
                const parsed = dotenv.config({ path: p, quiet: true });
                if (parsed.parsed) {
                    for (const [key, val] of Object.entries(parsed.parsed)) {
                        if (process.env[key] === undefined) {
                            process.env[key] = val;
                        }
                    }
                    break;
                }
            }
        }
    } catch {
        // ignore
    }
}

export async function runPluginCommand(args: string[]) {
    // Also set as an environment variable, not just per `config()` call: this
    // command spawns `tsx` subprocesses (the schema generator, the DDL
    // generator, doctor) that load `.env` themselves, and they inherit this.
    // dotenv reads it before `options.quiet`; an explicit `false` still wins.
    if (process.env.DOTENV_CONFIG_QUIET === undefined) {
        process.env.DOTENV_CONFIG_QUIET = "true";
    }
    await loadEnv();
    const domain = args[0]; // "db" or "schema"
    const subcommand = args[1];

    // First, a line written for the layout this driver no longer reads:
    // `--collections` named a config/collections directory, and reading the
    // default backend/schema in its place would generate a different schema
    // than the one typed. One line naming `--schema-dir` and the codemod.
    assertNoCollectionsFlag(args);
    // Before anything reads the line: every parser below runs `permissive`,
    // which turns an undeclared flag into a positional rather than an error, so
    // `db push --alow-destructive` pushed with the destructive gate still shut
    // and `schema generate --ouput x` wrote the default path in silence. See
    // cli-flags.ts for why the check has to be here and not in those parsers.
    assertKnownFlags(domain, subcommand, args);
    // Every parser below reads the line with its switches' values resolved:
    // they run `permissive`, and `arg` reads `--allow-destructive=false` as on.
    args = resolveDriverSwitches(domain, subcommand, args);

    // And before anything is generated: a schema directory that does not
    // resolve used to warn and carry on, four times over, and the generators
    // then wrote an *empty* schema over `drizzle/schema.sql` and
    // `src/schema.generated.ts` — both committed artifacts — after which the
    // push planned a DROP TABLE for every table in the database. Only the
    // destructive gate stood between a typo and the whole schema. The loader
    // reads a missing *default* directory as "no tables" (the headless
    // layout); a directory somebody typed is refused here, before any write.
    // `schema introspect` is the exception: it writes the directory it names.
    if (!(domain === "schema" && subcommand === "introspect")) assertSchemaDirExists(schemaDirIn(args));

    try {
        if (domain === "db") {
            await scratchDatabase.around(() => dbCommand(subcommand, args));
        } else if (domain === "schema") {
            await schemaCommand(subcommand, args);
        } else if (domain === "doctor") {
            await doctorPluginCommand(args);
        } else if (domain === "console") {
            const { consoleCommand } = await import("./cli-console");
            process.exitCode = await consoleCommand(args);
        } else {
            outError(chalk.red(`Unknown domain command: ${domain}`));
            process.exit(1);
        }
    } finally {
        // The one connection every step shared (see `withAppClient`). Open, it
        // would keep this process alive after the command has finished.
        await closeAppClients();
    }
}

/**
 * The migration directory of the database this command acts on, relative to
 * the working directory: `drizzle/migrations` for the default database, its
 * own for each other one (`database-target.ts`).
 */
function migrationsDir(): string {
    return scopedDatabaseTarget()?.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
}

/** {@link migrationsDir} as Atlas's `--dir` takes it. */
function migrationsDirArg(): string {
    return migrationsDirUrl(migrationsDir());
}

/** What a printed `cora db …` command needs to reach this database again: `""`, or ` --database analytics`. */
function targetSuffix(): string {
    return scopedDatabaseTarget()?.commandSuffix ?? "";
}

/** The migration files on disk, sorted, or none if the directory is absent. */
function listMigrationFiles(): string[] {
    const dir = path.resolve(process.cwd(), migrationsDir());
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => f.endsWith(".sql")).sort();
}

/**
 * The newest migration's version — the numeric prefix Atlas records.
 *
 * `20260906101530_init.sql` → `20260906101530`. Named in the baseline remedy so
 * the command it prints can be typed rather than worked out.
 */
function latestMigrationVersion(): string | null {
    const newest = listMigrationFiles().at(-1);
    if (!newest) return null;
    const match = /^(\d+)/.exec(newest);
    return match ? match[1] : newest.replace(/\.sql$/, "");
}

/**
 * Stop `cora db migrate` before Atlas runs when boot or `db push` has already
 * set the database up and it records no migration — see
 * `schema/migrate-path-guard.ts`. A database that cannot be read here is left
 * to Atlas, whose failure has a banner of its own.
 */
async function refuseProvisionedWithoutHistory(databaseUrl: string): Promise<void> {
    const files = listMigrationFiles();
    if (files.length === 0) return;
    let problem: string | null;
    try {
        const latestRecorded = await latestRecordedMigration(databaseUrl);
        if (latestRecorded !== null) return;
        const dir = path.resolve(process.cwd(), migrationsDir());
        const created = files.flatMap(file => tablesCreatedBy(fs.readFileSync(path.join(dir, file), "utf8")));
        const existing = await withAppClient(databaseUrl, client => existingTables(client, created));
        problem = provisionedWithoutHistoryProblem({ latestRecorded, existing, newestVersion: latestMigrationVersion(), commandSuffix: targetSuffix() });
    } catch {
        return;
    }
    if (!problem) return;
    const [message, ...detail] = problem.split("\n");
    outError(chalk.red(`  ✗ ${message}`));
    for (const line of detail) {
        outError(line.startsWith("  cora ") || line.startsWith("  rebase ") ? `    ${chalk.bold.green(line.trim())}` : chalk.gray(line ? `    ${line}` : ""));
    }
    throw new CommandStopped("The database was provisioned without migrations.");
}

/** `cora db push`'s one line on a database that records migrations. Never fatal. */
async function noteMigratedDatabase(databaseUrl: string): Promise<void> {
    let note: string | null;
    try {
        note = pushOnMigratedDatabaseNote(await latestRecordedMigration(databaseUrl));
    } catch {
        return;
    }
    if (!note) return;
    outWarn(chalk.yellow(`  ⚠️  ${note}`));
    outWarn("");
}

/**
 * Take Atlas's carve-outs back out of the migration `migrate diff` just wrote.
 *
 * The apply path hands Atlas `--exclude` and it never sees the search or vector
 * columns. The diff path has no such flag — `atlas migrate diff` rejects
 * `--exclude` outright, and an `atlas.hcl` `env` block's `exclude` is accepted
 * and then ignored — so Atlas replays the migration directory (which builds
 * both columns, because that DDL is appended to migrations), does not find them
 * in `schema.sql`, and plans `DROP COLUMN`. Applied, that would take search and
 * the embeddings away from every database the migration reaches.
 *
 * Returns whether a migration Atlas just wrote is still there afterwards: a
 * file whose only content was the spurious drop is deleted, because an empty
 * migration is worse than none — it takes a slot in the revision history and
 * the caller would append the carved-out DDL and the policies to it.
 *
 * @returns true when a new migration survives and may be appended to.
 */
async function stripCarvedOutFromNewestMigration(schemaDir: string): Promise<boolean> {
    // Both carve-outs, for one reason: they are the same problem. Search is out
    // of Atlas's sight because its free tier will not parse a function; vector
    // is out because Atlas resolves the desired state in a dev database that
    // can never have pgvector. What follows from that is identical — the diff
    // replays a migration directory holding objects `schema.sql` omits, and
    // plans a drop for every one.
    const patterns = [
        ...await getSearchExcludes(schemaDir),
        ...await getVectorExcludes(schemaDir),
        ...await getTriggerExcludes(schemaDir)
    ];
    if (patterns.length === 0) return true;

    const newest = listMigrationFiles().at(-1);
    if (!newest) return false;
    const file = path.resolve(process.cwd(), migrationsDir(), newest);

    const result = stripCarvedOutStatements(fs.readFileSync(file, "utf-8"), patterns);

    // Fail CLOSED, and loudly. A drop this could not rewrite stays in the file
    // exactly as Atlas wrote it, and the file is one somebody applies next week
    // — by which time the column is gone and nothing connects it to this run.
    // The destructive gate does not cover it either: that reads the *push*
    // plan. So `db generate` stops here rather than hand back a migration that
    // destroys a column the developer never asked to lose.
    if (result.unhandled.length > 0) {
        outError(chalk.red(
            `\n  ✗ ${newest} drops an object Corabase manages outside Atlas, in a form the CLI`
        ));
        outError(chalk.red("    could not remove:"));
        for (const statement of result.unhandled) {
            outError(chalk.gray(`       ${statement.replace(/\s+/g, " ")}`));
        }
        outError(chalk.gray(
            "    Left as Atlas wrote it. Delete those statements by hand before running\n" +
            "    `cora db migrate` — and please report them: rewriting this is meant to\n" +
            "    be automatic."
        ));
        process.exit(1);
    }

    if (result.removed.length === 0) return true;

    if (result.empty) {
        fs.rmSync(file);
        out(chalk.gray(
            `  ✓ Dropped ${newest} — it planned nothing but the removal of columns\n` +
            "    Atlas cannot see and Corabase applies itself."
        ));
    } else {
        fs.writeFileSync(file, result.sql, "utf-8");
        out(chalk.gray(`  ✓ Kept Corabase's own columns out of ${newest} (${result.removed.length} statement(s))`));
    }

    await runAtlas("migrate", ["hash", "--dir", migrationsDirArg()], schemaDir);
    return !result.empty;
}

/**
 * The newest migration's declared indexes as `CREATE INDEX IF NOT EXISTS`, so
 * `cora db migrate` can adopt an identical existing index under the declared
 * name before applying it (`adoptIdenticalIndexes`) and the statement then
 * finds it there. Re-hashes the directory when it rewrote anything.
 */
async function makeDeclaredIndexesAdoptable(schemaDir: string): Promise<void> {
    const newest = listMigrationFiles().at(-1);
    if (!newest) return;
    const file = path.resolve(process.cwd(), migrationsDir(), newest);
    const result = declaredIndexesIfNotExists(fs.readFileSync(file, "utf-8"));
    if (result.rewritten === 0) return;
    fs.writeFileSync(file, result.sql, "utf-8");
    await runAtlas("migrate", ["hash", "--dir", migrationsDirArg()], schemaDir);
}

/**
 * One line per destructive statement, as `db push` prints them — shared by
 * push, `db generate` and `db migrate --refuse-destructive`, so the three
 * describe the same statement the same way.
 */
function destructiveLines(destructive: readonly DestructiveStatement[]): string[] {
    return destructive.map(d =>
        chalk.red(`       ${d.kind}${d.detail ? ` (${d.detail})` : ""}: `) + chalk.gray(d.statement.replace(/\s+/g, " ")));
}

/**
 * The column types `detectDestructiveStatements` reads a type change against,
 * or none when the database cannot be asked — every type change then counts
 * as destructive, which is the safe side of a report.
 */
async function columnTypesOrNone(databaseUrl: string | undefined): Promise<ExistingColumnType[]> {
    if (!databaseUrl) return [];
    try {
        return await queryColumnTypes(databaseUrl);
    } catch {
        return [];
    }
}

/**
 * The CHECK and EXCLUDE constraints `detectDestructiveStatements` reads a
 * `DROP CONSTRAINT` against, or none when the database cannot be asked. A
 * report then cannot tell a dropped CHECK from a dropped foreign key, and says
 * nothing about either, as before.
 */
async function constraintsOrNone(databaseUrl: string | undefined): Promise<ExistingConstraint[]> {
    if (!databaseUrl) return [];
    try {
        return await queryUndeclarableConstraints(databaseUrl);
    } catch {
        return [];
    }
}

/**
 * Say what in the migration `db generate` just wrote destroys data.
 *
 * `db push` stops before a destructive change; `db generate` wrote the same
 * `DROP COLUMN` into a file without a word, and `db migrate` applied it. Only
 * the part Atlas planned is read: what is appended after it (the search
 * rebuild, policies, triggers) is Corabase's own and puts back what it drops.
 * A report, not a refusal — the exit code is unchanged.
 */
async function reportDestructiveMigration(migrationSql: string, migrationFile: string, databaseUrl: string | undefined): Promise<void> {
    const destructive = detectDestructiveStatements(migrationSql, await columnTypesOrNone(databaseUrl), await constraintsOrNone(databaseUrl));
    if (destructive.length === 0) return;
    outWarn("");
    outWarn(chalk.yellow(`  ⚠️  ${migrationFile} includes ${destructive.length} change(s) that need confirming: ${describeDestructiveFindings(destructive)}.`));
    outWarn("");
    for (const line of destructiveLines(destructive)) outWarn(line);
    outWarn("");
    outWarn(chalk.yellow("  Review it before `cora db migrate`. `cora db migrate --refuse-destructive` will not apply it."));
    outWarn(chalk.yellow("  Back up first: cora db backup"));
    outWarn("");
}

/**
 * The flags `cora db` reads for the subcommands it parses itself. Hoisted
 * and named `…FLAGS` so the documentation verifier, which reads specs out of
 * this source, sees them.
 */
const DB_FLAGS = {
    "--schema-dir": String,
    // Which database: `database-target.ts`.
    "--database": String,
    "--all-databases": Boolean,
    "--allow-destructive": Boolean,
    "--prune-policies": Boolean,
    "--refuse-destructive": Boolean,
    "--dry-run": Boolean,
    "--yes": Boolean,
    "--baseline": String,
    "-y": "--yes"
} satisfies arg.Spec;

/**
 * The moves to the current layout — the pre-0.40 `rebase` schema to `cora`,
 * and the tables from `cora` to `corabase` — for `db push` and `db migrate`,
 * which reach the database without the server's boot, and would otherwise
 * plan against schemas that are about to change. Under `dryRun` it only says
 * what the real run would do first.
 *
 * @returns whether the database still has to move, which is only ever the case
 * under `dryRun`: the plan read from it is not the plan the real push runs
 * after the move.
 */
async function moveToCoraSchemaForCli(databaseUrl: string, options: { dryRun: boolean }): Promise<boolean> {
    const { prepareCoraSchema } = await import("./schema/cora-schema-boot");
    const { readCoraSchemaState, readTableSchemaState } = await import("./schema/legacy-schema");
    const { cliRlsSettings } = await import("./security/rls-settings");
    try {
        return await withAppClient(databaseUrl, async (client) => {
            if (options.dryRun) {
                const run = async (text: string) => (await client.query(text)).rows as Record<string, unknown>[];
                const facts = await readCoraSchemaState(run);
                if (facts.state === "legacy") {
                    out(chalk.yellow("  This database is still on the pre-0.40 rebase schema: the real push moves it to cora, and its tables to corabase, first."));
                    out("");
                    return true;
                }
                if ((await readTableSchemaState(run)).state === "pending") {
                    out(chalk.yellow("  This database still keeps its tables in the cora schema: the real push moves them to corabase first."));
                    out("");
                    return true;
                }
                return false;
            }
            // The declared and environment settings only: what the database
            // recorded is the old default, which is what moves.
            await prepareCoraSchema(client, { provision: true, rls: cliRlsSettings(undefined) });
            return false;
        });
    } catch (err) {
        // A database that cannot be reached is the next step's to report, in
        // the words every db command uses for it.
        if (isEconnrefused(err) || isAuthFailure(err) || isSslNotEnabled(err)) return false;
        throw err;
    }
}

async function dbCommand(subcommand: string, rawArgs: string[]): Promise<void> {
    if (!isDriverDbSubcommand(subcommand)) {
        outError(chalk.red(`Unknown db command. Valid: ${DRIVER_DB_SUBCOMMANDS.join(", ")}`));
        process.exit(1);
    }

    // A second line of defence, and not a redundant one. `cora db` answers
    // `--help` before it ever spawns this file, but this file is also its own
    // CLI — the driver is spawned directly by `resolvePluginCliScript`, and is
    // executable on its own — so a `--help` reaching here means nobody upstream
    // caught it. Only `branch` had a case for it; `push`, `migrate` and
    // `restore` all took `--help` as an ordinary flag and did the work.
    if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
        out("");
        out(chalk.bold(`  cora db ${subcommand}`));
        out(chalk.gray("  Run `cora db --help` for the full page — this is the driver's own entry point."));
        out("");
        return;
    }

    if (subcommand === "branch") {
        await branchCommand(rawArgs);
        return;
    }

    if (subcommand === "request-role") {
        const { requestRoleCommand } = await import("./request-role-cli");
        await requestRoleCommand(rawArgs);
        return;
    }

    if (subcommand === "schema-rename") {
        const { schemaRenameCommand } = await import("./schema-rename-cli");
        await schemaRenameCommand(rawArgs);
        return;
    }

    if (subcommand === "provision") {
        const { provisionCommand } = await import("./request-role-cli");
        await provisionCommand(rawArgs);
        return;
    }

    if (subcommand === "backup" || subcommand === "restore" || subcommand === "backups") {
        const { backupCommand, restoreCommand, backupsCommand } = await import("./backup/backup-cli");
        // `cora cloud db backup list` is how the cloud family spells this, and
        // locally the same words *created a backup*: "list" was a positional
        // `backupCommand` ignored. One CLI, two spellings, and the wrong guess
        // wrote a dump instead of reading one. Both spellings list now.
        if (subcommand === "backup" && backupActionOf(rawArgs) === "list") await backupsCommand(rawArgs);
        else if (subcommand === "backup") await backupCommand(rawArgs);
        else if (subcommand === "restore") await restoreCommand(rawArgs);
        else await backupsCommand(rawArgs);
        return;
    }

    const argsList = parseDriverLine(DB_FLAGS, rawArgs);
    const schemaDir = argsList["--schema-dir"] || DEFAULT_SCHEMA_DIR;

    // One database per run, and every step of the run on that one: see
    // `database-target.ts`. `--all-databases` is the same run once per
    // declared database, the default first, stopping at the first that fails.
    const targets = await databaseTargetsOf(argsList, schemaDir);
    for (const target of targets) {
        if (targets.length > 1 || !target.isDefault) {
            out("");
            out(chalk.bold(`  Database: ${target.key}`) + chalk.gray(` (${target.urlSource}, migrations in ${target.migrationsDir})`));
        }
        // Each database plans in an Atlas scratch copy of its own, dropped
        // when its run succeeds — before the next database makes one.
        await scratchDatabase.around(() => withDatabaseTarget(target, () =>
            dbSchemaCommand(target, subcommand, rawArgs, argsList, schemaDir)));
    }
}

/** A `db push | generate | migrate` line, as {@link DB_FLAGS} reads it. */
type DbLine = arg.Result<typeof RELAYED_FLAGS & typeof DB_FLAGS>;

/**
 * The databases a `db push | generate | migrate` acts on, in order: the one
 * `--database` names (the default when it names none), or with
 * `--all-databases` the default and then every other declared one.
 *
 * Refused before anything is generated: a key the project does not declare
 * (which would otherwise have been read as the default), `--database` with
 * `--all-databases`, one connection string for several databases, and a named
 * database nothing binds — whose run would get as far as Atlas before saying so.
 */
async function databaseTargetsOf(argsList: DbLine, schemaDir: string): Promise<DatabaseTarget[]> {
    const requested = argsList["--database"];
    const all = argsList["--all-databases"] === true;
    const databaseUrlFlag = argsList["--database-url"];
    if (requested !== undefined && all) {
        outError(chalk.red("  ✗ --database and --all-databases both name the databases to act on. Pass one of them. Nothing was run."));
        throw new CommandStopped("--database with --all-databases.");
    }
    // `resources.ts` declares the databases; the schema directory's parent is
    // where it lives (the same rule `writePostgresDdl` reads extensions by).
    const configDir = path.dirname(path.resolve(process.cwd(), schemaDir));
    await loadDeclaredResources(configDir);

    const keys = all ? declaredDatabaseKeys() : [requested];
    if (all && keys.length > 1 && databaseUrlFlag) {
        outError(chalk.red("  ✗ --all-databases with --database-url would run every database against one connection string. Nothing was run."));
        outError(chalk.gray("    Bind each with DATABASE_URL__<KEY>, or run them one at a time: --database <key> --database-url <url>."));
        throw new CommandStopped("--all-databases with --database-url.");
    }
    let targets: DatabaseTarget[];
    try {
        targets = keys.map(key => resolveDatabaseTarget({ requested: key, databaseUrlFlag, env: process.env, configDir }));
    } catch (err) {
        if (err instanceof UnknownDatabaseTargetError) {
            outError(chalk.red(`  ✗ ${err.message}`));
            throw new CommandStopped(err.message);
        }
        throw err;
    }
    const unbound = targets.filter(target => !target.isDefault && !target.url);
    if (unbound.length > 0) {
        const names = unbound.map(target => target.urlSource).join(", ");
        outError(chalk.red(`  ✗ ${names} ${unbound.length === 1 ? "is" : "are"} not set, so there is no database to connect to. Nothing was run.`));
        outError(chalk.gray("    Set it in .env (or the environment), or pass --database-url <url> with --database <key>."));
        outError(chalk.gray("    Under `cora dev`'s managed database, `cora db …` binds every declared database itself."));
        throw new CommandStopped(`${names} not set.`);
    }
    return targets;
}

/** `db push | generate | migrate` against one database — the one {@link withDatabaseTarget} scoped the run to. */
async function dbSchemaCommand(
    target: DatabaseTarget,
    subcommand: "push" | "generate" | "migrate",
    rawArgs: string[],
    argsList: DbLine,
    schemaDir: string
): Promise<void> {
    if (subcommand === "generate") {
        out("");
        out(chalk.bold("  📦 Corabase DB Generate"));
        out(chalk.gray("  Step 1/2: Generating Drizzle schema & Postgres DDL from backend/schema..."));
        out("");
        await schemaCommand("generate", rawArgs, { nextStep: false });
        await generatePostgresDdlCommand(rawArgs);
        out("");
        out(chalk.gray("  Step 2/2: Generating SQL migration files with Atlas..."));
        out("");
        const migrationName = argsList._[0] || "migration";
        const migrationsBefore = listMigrationFiles();
        await runAtlas("migrate", ["diff", migrationName, "--dir", migrationsDirArg(), "--to", DESIRED_STATE_URL], schemaDir);
        // The diff cannot be told to ignore the carved-out objects the way the
        // apply can, so the drop it plans for them is taken back out of the
        // file it just wrote. A migration that was nothing else is deleted.
        let wroteNewMigration = listMigrationFiles().length > migrationsBefore.length;
        if (wroteNewMigration) {
            wroteNewMigration = await stripCarvedOutFromNewestMigration(schemaDir);
        }
        if (wroteNewMigration) await makeDeclaredIndexesAdoptable(schemaDir);
        const newestWritten = wroteNewMigration ? listMigrationFiles().at(-1) : undefined;
        if (newestWritten) {
            await reportDestructiveMigration(
                fs.readFileSync(path.resolve(process.cwd(), migrationsDir(), newestWritten), "utf-8"),
                newestWritten,
                target.url
            );
        }
        
        // Post-process the migration Atlas just wrote.
        //
        // `wroteNewMigration` gates the whole block, and that gate is the point.
        // "The newest migration file" is only Atlas's when Atlas wrote one;
        // otherwise it is a migration that has already run in production, and
        // appending to it changes a hash Atlas has recorded while the appended
        // SQL never runs anywhere. The search half already said so and checked;
        // the `CREATE SCHEMA` rewrite and the policy append did not, so every
        // `db generate` that found nothing to diff still grew the last
        // migration by another copy of the policies.
        //
        // A failure here takes the migration back out and stops: see
        // `finishNewMigration`. Atlas's half creates the tables, the append
        // locks them, and a migration with only the first half applies cleanly.
        const migrationsPath = path.resolve(process.cwd(), migrationsDir());
        const newestSql = fs.existsSync(migrationsPath) && wroteNewMigration
            ? fs.readdirSync(migrationsPath).filter(f => f.endsWith(".sql")).sort().at(-1)
            : undefined;
        if (newestSql) {
            const newestMigrationFile = path.join(migrationsPath, newestSql);
            const finished = await finishNewMigration(newestMigrationFile, async () => {
                // Make CREATE SCHEMA idempotent so it doesn't conflict with
                // --revisions-schema (Atlas pre-creates the cora schema
                // for its revision table before running migrations).
                let migrationContent = fs.readFileSync(newestMigrationFile, "utf-8");
                migrationContent = migrationContent.replace(
                    /CREATE SCHEMA (?!IF NOT EXISTS)("[^"]+");/g,
                    "CREATE SCHEMA IF NOT EXISTS $1;"
                );
                // And the users table, which auth may have created already.
                migrationContent = makeAuthTableCreateIdempotent(migrationContent);
                // Atlas never writes the search or vector objects into a
                // migration — it is not shown them — so a migration
                // replayed against a fresh database would build every table
                // except the parts that make search and vector search work.
                // Appending, because these are `ALTER TABLE ... ADD COLUMN`
                // over the tables the migration just created.
                //
                // Vector first: `vector.sql` may open with
                // `CREATE EXTENSION vector`, so prerequisites lead, which is
                // the order a reader of the migration expects. Nothing in
                // search depends on it either way.
                const vectorContent = readVectorDdl();
                if (vectorContent) {
                    migrationContent = `${migrationContent}\n\n${vectorContent}`;
                    out(chalk.gray("  ✓ Appended vector DDL to the migration"));
                }

                const searchContent = readSearchDdl();
                if (searchContent) {
                    // The same refusal `db push` works around, but decided
                    // here and written into the file: this migration runs
                    // later, somewhere else, against a database nobody can
                    // inspect from this machine. A column retyped by the
                    // statements above cannot be retyped while the search
                    // column reads it, and the appended DDL below runs too
                    // late to help — so the drop is prepended and the
                    // rebuild is the append that was already happening.
                    //
                    // Derived from the tables rather than a catalogue:
                    // `searchColumnDependencies` knows which columns each
                    // block reads, which is all the decision needs.
                    const { searchColumnDependencies } = await import("./schema/generate-postgres-ddl-logic");
                    const { loadTables } = await import("./schema/load-tables");
                    const migrationConflicts = findGeneratedColumnConflicts(
                        parseColumnMutations(migrationContent),
                        searchColumnDependencies(await loadTables(schemaDir))
                    );
                    const preamble = migrationDropPreamble(migrationConflicts);
                    if (preamble) {
                        migrationContent = `${preamble}\n${migrationContent}`;
                        for (const conflict of migrationConflicts) {
                            out(chalk.gray(`  ✓ ${describeConflict(conflict)} is dropped and rebuilt inside the migration`));
                        }
                    }
                    migrationContent = `${migrationContent}\n\n${searchContent}`;
                    out(chalk.gray("  ✓ Appended search DDL to the migration"));
                }

                // Last of the three: a trigger needs its table and its
                // column, and both arrive above.
                const triggersContent = readTriggersDdl();
                if (triggersContent) {
                    migrationContent = `${migrationContent}\n\n${triggersContent}`;
                    out(chalk.gray("  ✓ Appended `updated_at` triggers to the migration"));
                }

                // The views read the tables everything above creates. The
                // block creates a missing view and recreates a changed one,
                // so it is safe in every migration that carries it.
                const viewsContent = readViewsDdl();
                if (viewsContent) {
                    migrationContent = `${migrationContent}\n\n${viewsContent}`;
                    out(chalk.gray("  ✓ Appended views to the migration"));
                }

                fs.writeFileSync(newestMigrationFile, migrationContent, "utf-8");

                // Append RLS policies, preceded by the RLS bootstrap so the
                // migration is self-contained: Atlas replays migrations
                // against a clean dev database where `cora.uid()` would
                // not otherwise exist.
                const policiesFile = path.join(generatedSqlDir(), "policies.sql");
                if (fs.existsSync(policiesFile)) {
                    const policiesContent = fs.readFileSync(policiesFile, "utf-8");
                    fs.appendFileSync(newestMigrationFile, "\n\n" + rlsBootstrapSql() + "\n" + policiesContent);
                    out(chalk.gray(`  ✓ Appended RLS policies to migration file: ${path.basename(newestMigrationFile)}`));

                    // Re-hash the migration directory
                    out(chalk.gray("  Re-hashing migration files..."));
                    await runAtlas("migrate", ["hash", "--dir", migrationsDirArg()], schemaDir, { throwOnFailure: true });
                    out(chalk.gray("  ✓ Migration directory checksum updated successfully."));
                }
            }, async () => {
                await runAtlas("migrate", ["hash", "--dir", migrationsDirArg()], schemaDir, { throwOnFailure: true });
            });
            if (!finished.ok) {
                outError(chalk.red(`\n  ✗ Could not finish ${newestSql}: ${finished.error}`));
                outError(chalk.gray(
                    "    Atlas's half of a migration creates the tables; the part that failed adds their\n" +
                    "    row-level security, policies, search, vector and trigger DDL. Applied alone, it\n" +
                    "    would serve the new tables with no row filtering."
                ));
                outError(chalk.gray(finished.removed
                    ? `    ${newestSql} was removed. Fix the cause and run \`cora db generate\` again.`
                    : `    ${newestSql} could not be removed — delete it by hand before \`cora db migrate\`.`));
                if (finished.rehashError) {
                    outError(chalk.gray(
                        `    Re-hashing failed too (${finished.rehashError}); run \`atlas migrate hash\` or generate again.`
                    ));
                }
                process.exit(1);
            }
        }

        if (!wroteNewMigration) {
            // Reachable whenever the only thing that changed is something Atlas
            // cannot see — a `search` block, a `vector` property, or a
            // `securityRules` edit. There is no new file to carry it, and the
            // previous migration must not be reopened: it has already run
            // wherever this project is deployed.
            out(chalk.gray(
                "  ℹ No migration written — nothing in this change is visible to Atlas.\n" +
                "    Search, vector, trigger and RLS DDL are applied by `cora db push`, and at\n" +
                "    boot by the schema ensure. For a migration-only deployment, add\n" +
                `    ${GENERATED_SQL_DIR}/search.sql, vector.sql, triggers.sql and\n` +
                "    policies.sql to a migration by hand."
            ));
        }

        const nextStep = nextStepAfterDbGenerate({
            newestVersion: latestMigrationVersion(),
            wrote: wroteNewMigration,
            first: migrationsBefore.length === 0,
            commandSuffix: target.commandSuffix
        });
        out("");
        for (const line of nextStep) out(line);
        if (nextStep.length > 0) out("");
    } else {
        out("");
        out(chalk.bold(`  🗄️  Corabase DB ${subcommand.charAt(0).toUpperCase() + subcommand.slice(1)}`));
        out("");

        if (subcommand === "push") {
            const dryRun = argsList["--dry-run"] === true;
            out(chalk.gray(dryRun
                ? "  Step 1/3: Generating the Postgres DDL from backend/schema (the plan's input)..."
                : "  Step 1/3: Generating Drizzle schema & Postgres DDL from backend/schema..."));
            out("");
            // `--dry-run` applies nothing, and that includes the project's
            // files: it used to rewrite the tracked `src/schema.generated.ts`
            // and delete the `drizzle/*.sql` copies an older release committed.
            // Atlas plans from the DDL alone, which goes to the scratch
            // directory `.corabase/sql/` that ignores itself.
            if (dryRun) {
                out(chalk.gray("  --dry-run: src/schema.generated.ts is left as it is."));
            } else {
                await schemaCommand("generate", rawArgs, { nextStep: false });
            }
            await generatePostgresDdlCommand(rawArgs, { retireLegacyCopies: !dryRun });
            out("");
            out(chalk.gray(dryRun
                ? "  Step 2/3: Planning the change against the database (nothing is applied)..."
                : "  Step 2/3: Pushing schema to database with Atlas..."));
            out("");
            const databaseUrl = target.url;
            if (databaseUrl) await noteMigratedDatabase(databaseUrl);
            // A database still on `rebase`, or with its tables in `cora`, moves
            // to the current layout before Atlas reads it — or, under
            // --dry-run, is said to.
            const pendingSchemaMove = databaseUrl ? await moveToCoraSchemaForCli(databaseUrl, { dryRun }) : false;
            // Skipped under --dry-run: this creates the auth schema and its
            // functions, which is a write. "Show me what would happen" that
            // changes something on the way is not a plan.
            if (databaseUrl && !dryRun) {
                await ensureAuthSchemaAndFunctions(databaseUrl);
            }

            // Before Atlas plans: the foreign-key indexes an existing table is
            // missing, built CONCURRENTLY — so the plan finds them, and the
            // push's one transaction never builds one while holding the
            // table's writes. See `schema/push-index-prebuild.ts`. A dry-run
            // only names them.
            // First of all: relation columns a pre-0.13 Corabase named the old
            // way (`categorie_id`) are renamed — the lossless, metadata-only
            // statement boot runs — so Atlas does not plan them as a drop and
            // an add. See `schema/push-legacy-renames.ts`.
            if (databaseUrl) await renameLegacyForeignKeys(databaseUrl, schemaDir, dryRun);

            // An index made by hand that is identical to a declared one takes
            // the declared one's name, so Atlas finds it instead of building a
            // twin. See `schema/index-adoption.ts`.
            if (databaseUrl) await adoptIdenticalIndexes(databaseUrl, schemaDir, dryRun);

            const prebuilt = databaseUrl ? await prebuildForeignKeyIndexes(databaseUrl, schemaDir, dryRun) : [];

            // A column declared `databaseDefault: true` keeps the DEFAULT the
            // database holds: read here and written into the desired state,
            // since Atlas cannot be told to leave one DEFAULT alone. See
            // `schema/push-kept-defaults.ts`.
            if (databaseUrl) await keepDatabaseOwnedDefaults(databaseUrl, schemaDir);

            // Preview the plan before touching data. `atlas schema apply` with
            // --auto-approve will silently DROP COLUMN on a field removal and
            // drop+add on a rename, so we first dry-run to obtain the planned
            // SQL and gate anything destructive.
            const plan = await runAtlas(
                "schema",
                ["apply", "--to", DESIRED_STATE_URL, "--dry-run"],
                schemaDir,
                { captureStdout: true }
            );
            // The columns' current types, because an `ALTER COLUMN … TYPE`
            // loses data or does not depending on what the column is now.
            // Without them every type change is gated. And the CHECK and
            // EXCLUDE constraints, so a drop of one that the excludes missed
            // is gated too.
            const destructive = detectDestructiveStatements(
                plan,
                databaseUrl ? await queryColumnTypes(databaseUrl) : [],
                databaseUrl ? await queryUndeclarableConstraints(databaseUrl) : []
            );
            // What to show a person: the statements, once each. Atlas's report
            // prints every one twice and wraps them in timings; when the gate
            // could not read it, the report itself is the only honest thing
            // to show.
            const unreadable = destructive.some(d => d.kind === "UNREADABLE PLAN");
            const planStatements = extractPlanStatements(plan);
            const planListing = unreadable
                ? plan.trim()
                : planStatements.map(statement => `${statement};`).join("\n");

            // A generated column makes every column it reads immutable to
            // Atlas: PostgreSQL refuses `ALTER COLUMN … TYPE` and `DROP COLUMN`
            // while one depends on it, and `schema apply` runs its plan in a
            // single transaction — so one refusal rolls back the whole push,
            // including the statements that had nothing to do with it.
            //
            // Atlas cannot avoid planning it. The search column is hidden from
            // its view on purpose (`searchExcludePatterns`), because a desired
            // state that never mentions the column reads to Atlas as an
            // instruction to drop it. So the dependant is invisible exactly
            // where it would have to be visible.
            //
            // Corabase owns those columns, so it takes them out of the way and
            // `applySearchDdl` puts them back below — the same drop-and-re-apply
            // the search stamp guard already prescribes when a block changes.
            const generatedConflicts = databaseUrl
                ? findGeneratedColumnConflicts(
                    parseColumnMutations(plan),
                    await queryGeneratedColumnDependencies(databaseUrl)
                )
                : [];
            const { managed: rebuildable, foreign: unowned } = partitionByOwnership(
                generatedConflicts,
                schemaDir ? await getSearchExcludes(schemaDir) : []
            );

            // A policy makes every column it reads immutable to Atlas the same
            // way, and Atlas has no model of a policy to see it coming. Those
            // statements run before Atlas, each in one transaction with the
            // policies in its way dropped and recreated around it — see
            // `schema/policy-column-conflicts.ts`.
            const policyBlocked = databaseUrl
                ? findPolicyBlockedStatements(plan, await queryPolicyColumnDependencies(databaseUrl))
                : [];

            // A removed enum option plans nothing (no ALTER TYPE … DROP VALUE
            // exists), so the push would succeed and the database go on
            // accepting the value. Not a refusal — boot does the same — but said.
            if (databaseUrl) await reportKeptEnumLabels(databaseUrl, schemaDir);

            // What the push does to row-level security, which Atlas's plan
            // cannot show: it has no model for a policy. Read once, here, for
            // the dry run to list and the push to summarize — see
            // `schema/push-policy-plan.ts`. Not read on a database the dry run
            // has not moved: that plan is not the one the push runs
            // (`dryRunPolicyPlan`).
            const { plan: policyPlan, deferred: policyPlanDeferred } = databaseUrl
                ? await dryRunPolicyPlan(pendingSchemaMove, () => readPolicyPushPlan(databaseUrl, schemaDir, { prunePolicies: argsList["--prune-policies"] === true }))
                : { plan: undefined, deferred: [] };
            // The auth users table is the framework's, and Atlas is kept off
            // it: a column the app adds or retypes there is not this push's
            // to apply, and is said. Not on a database the dry run has not
            // moved: the table is still `rebase.users` there.
            const authTableNotes = databaseUrl && !pendingSchemaMove ? await readAuthTableNotes(databaseUrl, schemaDir) : [];
            // `--prune-policies`: gated with the destructive statements — see `schema/prune-policies.ts`.
            const pruned = policyPlan?.prune ?? [];
            const policyLines = policyPlan ?? { changes: [], notes: [] };

            // `--dry-run` stops here, having printed the SQL and nothing else.
            //
            // It exists because the only way to see this plan was to trigger
            // the destructive gate, and the gate prints the plan while exiting
            // 1 — so "what would this do?" was answerable only by a command
            // that looked like a failure, and unanswerable at all when the
            // change was additive. An agent with no way to show the SQL either
            // asks a human to approve something neither of them has read, or
            // runs the push to find out.
            if (dryRun) {
                out(chalk.gray("  Step 3/3: --dry-run — nothing was applied."));
                out("");
                const schemaChanges = planStatements.length > 0 || unreadable;
                if (schemaChanges) {
                    out(chalk.bold("  Planned changes:"));
                    out(chalk.gray(planListing.split("\n").map((l) => `       ${l}`).join("\n")));
                    out("");
                }
                const [rlsHeading, ...rlsChanges] = policyLines.changes;
                if (rlsHeading) {
                    out(chalk.bold(rlsHeading));
                    for (const line of rlsChanges) out(chalk.gray(line));
                    out("");
                }
                if (!schemaChanges && !rlsHeading) {
                    out(chalk.green(policyPlan
                        ? "  ✓ No changes: the database already matches these tables."
                        : "  ✓ No schema changes: the tables already match backend/schema."));
                    out("");
                }
                if (policyPlanDeferred.length > 0) {
                    for (const line of policyPlanDeferred) out(chalk.gray(line));
                    out("");
                } else if (databaseUrl && !policyPlan) {
                    outWarn(chalk.yellow("  ⚠️  The row-level security the push would change could not be read, so none is listed."));
                    outWarn("");
                }
                if (policyLines.notes.length > 0) {
                    for (const line of policyLines.notes) out(chalk.gray(line));
                    out("");
                }
                if (authTableNotes.length > 0) {
                    for (const line of authTableNotes) out(chalk.gray(line));
                    out("");
                }
                if (prebuilt.length > 0) {
                    out(chalk.gray(`  ${prebuilt.length} foreign-key index(es) on existing tables would be built first,`));
                    out(chalk.gray("  CONCURRENTLY, so the apply would not build them under a write lock (the plan"));
                    out(chalk.gray("  above lists them because they do not exist yet):"));
                    for (const name of prebuilt) {
                        out(chalk.gray(`       ${name}`));
                    }
                    out("");
                }
                if (rebuildable.length > 0) {
                    out(chalk.gray(`  ${rebuildable.length} generated column(s) would be dropped before the apply and`));
                    out(chalk.gray("  rebuilt from search.sql after it — Postgres cannot retype a column"));
                    out(chalk.gray("  while one reads it:"));
                    for (const conflict of rebuildable) {
                        out(chalk.gray(`       ${describeConflict(conflict)}`));
                    }
                    out("");
                }
                if (policyBlocked.length > 0) {
                    out(chalk.gray(`  ${policyBlocked.length} retype(s) would run first, each in one transaction with the`));
                    out(chalk.gray("  policies that read the column dropped and recreated around it — Postgres"));
                    out(chalk.gray("  cannot retype a column a policy reads:"));
                    for (const blocked of policyBlocked) out(chalk.gray(`       ${describeBlocked(blocked)}`));
                    out("");
                }
                if (unowned.length > 0) {
                    outWarn(formatForeignGeneratedColumnBanner(unowned));
                }
                if (destructive.length > 0) {
                    outWarn(chalk.yellow(`  ⚠️  ${destructive.length} of those need confirming: ${describeDestructiveFindings(destructive)}.`));
                    for (const line of destructiveLines(destructive)) outWarn(line);
                    outWarn("");
                    outWarn(chalk.yellow("  Applying them needs `cora db push --allow-destructive`. Back up first: cora db backup"));
                    outWarn(chalk.gray("  (`--yes` still approves them in this release, with a deprecation warning; from the next it will not.)"));
                    outWarn("");
                }
                if (databaseUrl) reportSqlFiles(await applySqlFiles(databaseUrl, sqlFilesDir(schemaDir), { dryRun: true }), true, draftSqlFiles(sqlFilesDir(schemaDir)));
                out(chalk.gray("  The auth schema step was skipped, because it writes. A real push runs it first."));
                out("");
                return;
            }

            // Before the destructive gate, and separately from it: this is not a
            // change the operator can approve their way through. Corabase has no
            // copy of the expression, so there is nothing to put back.
            if (unowned.length > 0) {
                outError(formatForeignGeneratedColumnBanner(unowned));
                throw new CommandStopped("A generated column Corabase does not own blocks the push.");
            }

            const optIn = destructiveOptInFlag(argsList);
            const decision = decidePushSafety({
                destructiveCount: destructive.length + pruned.length,
                allowDestructive: optIn !== undefined,
                interactive: process.stdin.isTTY === true
            });

            if (destructive.length + pruned.length > 0) {
                if (destructive.length > 0) {
                    outWarn(chalk.yellow(`  ⚠️  This push includes ${destructive.length} change(s) that need confirming: ${describeDestructiveFindings(destructive)}.`));
                    outWarn("");
                    for (const line of destructiveLines(destructive)) outWarn(line);
                    outWarn("");
                    outWarn(chalk.yellow("  Full planned changes:"));
                    outWarn(chalk.gray(planListing.split("\n").map((l) => `       ${l}`).join("\n")));
                    outWarn("");
                }
                if (pruned.length > 0) {
                    const { prunedPolicyLines } = await import("./schema/prune-policies");
                    const [heading, ...lines] = prunedPolicyLines(pruned);
                    outWarn(chalk.yellow(`  ⚠️ ${heading}`));
                    for (const line of lines) outWarn(chalk.gray(line));
                    outWarn("");
                }

                if (decision === "refuse") {
                    outError(chalk.red("  ✗ Aborting: destructive changes require confirmation."));
                    outError(chalk.gray("    Re-run interactively, or pass --allow-destructive to proceed. Back up first: cora db backup"));
                    throw new CommandStopped("Destructive changes need confirmation.");
                }
                if (decision === "confirm") {
                    const confirmed = await promptConfirm(
                        chalk.yellow("  Type 'yes' to apply these destructive changes (this cannot be undone): ")
                    );
                    if (!confirmed) {
                        out(chalk.gray("  Aborted. No changes were made."));
                        throw new CommandStopped("The destructive push was declined.");
                    }
                } else {
                    // decision === "apply" via --allow-destructive or --yes
                    outWarn(chalk.yellow(`  Proceeding because ${optIn ?? "--allow-destructive"} was passed.`));
                    warnIfYesApprovedDestructive(optIn, destructive.length + pruned.length);
                }
            }

            if (policyPlan?.summary) {
                out(chalk.gray(policyPlan.summary));
                out("");
            }
            if (authTableNotes.length > 0) {
                for (const line of authTableNotes) out(chalk.gray(line));
                out("");
            }

            // Without a database URL there is nothing to drop or rebuild: runAtlas
            // refuses to run without one anyway.
            const rebuildCount = databaseUrl ? rebuildable.length : 0;
            await applyPushPlan({ dryRun: plan, rebuildable: rebuildCount }, {
                dropRebuildable: async () => {
                    if (!databaseUrl) return;
                    for (const conflict of rebuildable) {
                        out(chalk.gray(`  Dropping ${describeConflict(conflict)} — it reads a column this push retypes.`));
                    }
                    await withCompatViewsLiftedAt(databaseUrl, () => dropGeneratedColumns(databaseUrl, dropGeneratedColumnStatements(rebuildable)));
                },
                // Thrown, not exited: an exit from inside runAtlas skipped the
                // rebuild below entirely, so a failed apply left the search
                // columns it had just dropped dropped.
                //
                // With the compatibility views over the framework's tables
                // lifted: Atlas manages the app's tables in `corabase`, and a
                // `cora.<table>` or `rebase.<table>` view of `SELECT *` refuses
                // every retype and dropped column on it. A no-op wrapper on a
                // database that never moved.
                atlasApply: async () => {
                    const apply = async (): Promise<void> => {
                        if (databaseUrl && policyBlocked.length > 0) {
                            for (const blocked of policyBlocked) {
                                out(chalk.gray(`  Retyping ${describeBlocked(blocked)} — with those policies dropped and recreated around it.`));
                            }
                            await retypeAroundPolicies(databaseUrl, policyBlocked);
                        }
                        await runAtlas("schema", ["apply", "--to", DESIRED_STATE_URL, "--auto-approve"], schemaDir, { throwOnFailure: true, omitPlanEcho: true });
                    };
                    await (databaseUrl ? withCompatViewsLiftedAt(databaseUrl, apply) : apply());
                },
                reportSynced: () => out("Schema is synced, no changes to be made"),
                rebuildAfterFailure: async () => {
                    if (!databaseUrl) return;
                    out(chalk.gray("  The apply failed — rebuilding the generated columns it needed out of the way."));
                    await applySearchDdl(databaseUrl);
                },
                afterApply: async () => {
                    out("");
                    if (!databaseUrl) {
                        outWarn(chalk.yellow("  ⚠️  DATABASE_URL not found in environment, skipping RLS policies application."));
                        return;
                    }
                    // First, before anything below can fail. Atlas has just
                    // committed any new table with RLS off and the user role
                    // already holding DML on it; every later step may refuse.
                    await lockManagedTables(databaseUrl, schemaDir);
                    // The auth tables live in the default database, and only
                    // there: another database holds the tables routed to it.
                    if (target.isDefault) await ensureAuthTables(databaseUrl, schemaDir);
                    // After the tables exist and before the policies: the vector and
                    // search columns are `ALTER TABLE ... ADD COLUMN`, and a policy
                    // may reference the table they are added to.
                    // A changed `dimensions` retypes the column, which the
                    // compatibility view over a moved table pins.
                    // (Atlas never sees a vector column: excluded.)
                    if (readVectorDdl()) await withCompatViewsLiftedAt(databaseUrl, () => applyVectorDdl(databaseUrl));
                    await applySearchDdl(databaseUrl);
                    await applyTriggersDdl(databaseUrl);
                    // After every table a view could read.
                    await applyViewsDdl(databaseUrl);
                    // The project's own SQL (functions, triggers, checks), after
                    // the tables and views it acts on and before the policies,
                    // which may call a function one of the files defines.
                    reportSqlFiles(await applySqlFiles(databaseUrl, sqlFilesDir(schemaDir)), false, draftSqlFiles(sqlFilesDir(schemaDir)));
                    // Before the policies: where the server-or-admin policies go
                    // (TO cora_admin or TO public) follows from whether the admin
                    // switch is live, which this sets up as a boot would. After
                    // them, a fresh database got them TO public and its first boot
                    // moved every one.
                    await ensureRlsUserRole(databaseUrl, schemaDir);
                    await applyPolicies(databaseUrl, schemaDir, pruned);
                    await reconcilePolicies(databaseUrl, schemaDir);
                    if (target.isDefault) {
                        await retireLegacyAuthSchema(databaseUrl);
                        // Last: the push has applied the whole schema, tables and
                        // policies, so it records the version a boot would. Only
                        // the default database is stamped, as only it is at boot.
                        await stampSchemaVersion(databaseUrl, schemaDir);
                    }
                }
            });
        } else if (subcommand === "migrate") {
            const databaseUrl = target.url;
            // Move a database to the current layout first; the revisions table
            // and every migration after this one live in `corabase`.
            if (databaseUrl) await moveToCoraSchemaForCli(databaseUrl, { dryRun: false });
            // `--baseline <version>` records the version as already applied and
            // starts from the next one. The database a Corabase boot has
            // provisioned is exactly the case it is for, and without it
            // `migrate apply` there is unusable — see `formatBaselineRemedy`,
            // which is what prints when it is missing. Atlas's own `--baseline`
            // does it on a database with no revision history and ignores it in
            // silence on one that has any, so the history is read first and
            // `planBaseline` picks the way that works.
            const baseline = argsList["--baseline"];
            const baselineProblem = baseline ? baselineVersionProblem(baseline, listMigrationFiles(), migrationsDir()) : null;
            if (baselineProblem) {
                const [message, ...detail] = baselineProblem.split("\n");
                outError(chalk.red(`  ✗ ${message}`));
                for (const line of detail) outError(chalk.gray(`    ${line}`));
                throw new CommandStopped("The baseline names no migration.");
            }
            if (!baseline && databaseUrl) await refuseProvisionedWithoutHistory(databaseUrl);
            const baselinePlan = baseline
                ? planBaseline(baseline, databaseUrl ? await latestRecordedMigration(databaseUrl) : null)
                : null;
            const atlasBaseline = baselinePlan?.kind === "atlas-baseline" ? baseline : undefined;
            // Opt-in, and first: a refused run writes nothing at all. Atlas's
            // own dry-run lists exactly the statements the apply would run, in
            // the files still pending — the same reading `db push` gates on.
            if (argsList["--refuse-destructive"] === true) {
                const plan = await runAtlas(
                    "migrate",
                    [...migrateApplyArgs(argsList._, atlasBaseline, migrationsDirArg()), "--dry-run"],
                    schemaDir,
                    { captureStdout: true }
                );
                const destructive = detectDestructiveStatements(plan, await columnTypesOrNone(databaseUrl), await constraintsOrNone(databaseUrl));
                if (destructive.length > 0) {
                    outError(chalk.red(`  ✗ Refusing to migrate: the pending migrations include ${destructive.length} destructive change(s):`));
                    outError("");
                    for (const line of destructiveLines(destructive)) outError(line);
                    outError("");
                    outError(chalk.gray("    Nothing was applied. Run `cora db migrate` without --refuse-destructive to apply them."));
                    outError(chalk.gray("    Back up first: cora db backup"));
                    process.exit(1);
                }
                out(chalk.gray(`  --refuse-destructive: ${extractPlanStatements(plan).length} pending statement(s), none destructive.`));
                out("");
            }
            if (databaseUrl) {
                await ensureAuthSchemaAndFunctions(databaseUrl);
                // An index made by hand that is identical to a declared one
                // takes the declared name first, and the migration's
                // `CREATE INDEX IF NOT EXISTS` then finds it.
                if (schemaDir) await adoptIdenticalIndexes(databaseUrl, schemaDir, false);
            }
            if (baseline && baselinePlan) {
                out(chalk.gray(`  ${describeBaselinePlan(baseline, baselinePlan)}`));
                out("");
                if (baselinePlan.kind === "set") {
                    await runAtlas("migrate", ["set", baseline, "--dir", migrationsDirArg()], schemaDir);
                }
            }
            // A migration may retype or drop a column of a table that moved:
            // the compatibility views that pin them are lifted
            // around it, and put back even when it fails (thrown, not exited,
            // so the restore runs; the failure is already reported).
            const applyMigrations = () => runAtlas(
                "migrate",
                migrateApplyArgs(argsList._, atlasBaseline, migrationsDirArg()),
                schemaDir,
                { throwOnFailure: true }
            );
            if (databaseUrl) await withCompatViewsLiftedAt(databaseUrl, applyMigrations);
            else await applyMigrations();
            if (databaseUrl) {
                await ensureRlsUserRole(databaseUrl, schemaDir);
                if (target.isDefault) await retireLegacyAuthSchema(databaseUrl);
                // As push stamps what it applies, so the first boot after a
                // migrate does not re-apply every policy once.
                const adminRoleAvailable = await readAdminPoliciesLive(databaseUrl);
                if (!adminRoleAvailable) await moveAdminPoliciesToPublic(databaseUrl, schemaDir);
                await dropStaleCompanions(databaseUrl, schemaDir, adminRoleAvailable);
                const { stampMigratedPolicies } = await import("./schema/migrate-policy-stamps");
                await stampMigratedPolicies(databaseUrl, schemaDir, adminRoleAvailable);
            }
        }

        out("");
        out(chalk.green(`  ✓ cora db ${subcommand}${target.commandSuffix} completed successfully.`));
        out("");
    }
}

/**
 * Build, CONCURRENTLY and before Atlas plans, the derived foreign-key indexes
 * an existing table is missing — see `schema/push-index-prebuild.ts`. With
 * `dryRun`, only find them.
 *
 * Never fatal: an index not built here is one Atlas builds inside the push, as
 * it always did.
 *
 * @returns `schema.index` of each one missing when this started.
 */
/**
 * Appends to `schema.sql` the live DEFAULT of every column declared
 * `databaseDefault: true`, so Atlas plans no `DROP DEFAULT` for it.
 *
 * Fails CLOSED, like the exclude lists: without the catalogue the desired state
 * says "no DEFAULT", and the push would drop each of them. A project declaring
 * no such column reads nothing.
 */
async function keepDatabaseOwnedDefaults(databaseUrl: string, schemaDir: string): Promise<void> {
    const { loadTables } = await import("./schema/load-tables");
    const { databaseOwnedDefaultColumns, readKeptDefaults, withKeptDefaults } = await import("./schema/push-kept-defaults");
    const columns = databaseOwnedDefaultColumns(await loadTables(schemaDir));
    if (columns.length === 0) return;

    let kept: Awaited<ReturnType<typeof readKeptDefaults>>;
    try {
        kept = await withAppClient(databaseUrl, client => readKeptDefaults(
            { query: async (text) => ({ rows: (await client.query(text)).rows }) },
            columns
        ));
    } catch (err) {
        outError(chalk.red("\n✗ Aborting push: could not read the DEFAULTs of the columns declared `databaseDefault: true`."));
        outError(chalk.gray(`  ${err instanceof Error ? err.message : String(err)}`));
        outError(chalk.gray("  Refusing to plan without them: the push would drop each of those DEFAULTs."));
        const hint = diagnoseDbError(err, databaseUrl);
        if (hint) outError(hint);
        throw new CommandStopped("Could not read the DEFAULTs to keep.");
    }
    if (kept.length === 0) return;

    const desiredSqlFile = path.join(generatedSqlDir(), "schema.sql");
    fs.writeFileSync(desiredSqlFile, withKeptDefaults(fs.readFileSync(desiredSqlFile, "utf-8"), kept));
    out(chalk.gray(`  Keeping ${kept.length} DEFAULT(s) the database holds, for columns declared \`databaseDefault: true\`:`));
    for (const each of kept) {
        out(chalk.gray(`       ${each.table}.${each.column}  DEFAULT ${each.expression}`));
    }
    out("");
}

/** What `applySqlFiles` did, or with `dryRun` would do, with `backend/sql`. */
function reportSqlFiles(plan: SqlFilesPlan, dryRun: boolean, drafts: string[] = []): void {
    if (drafts.length > 0) {
        out(chalk.gray(`  Not applied, drafts in backend/sql (rename without the leading \`_\` once reviewed): ${drafts.join(", ")}`));
        out("");
    }
    if (plan.apply.length > 0) {
        out(chalk.gray(`  ${dryRun ? "Would apply" : "Applied"} ${plan.apply.length} file(s) from backend/sql:`));
        for (const file of plan.apply) out(chalk.gray(`       ${file.name}${file.changed ? " (changed)" : ""}`));
        out("");
    }
    if (plan.removed.length > 0) {
        outWarn(chalk.yellow(`  ⚠️  ${plan.removed.length} file(s) applied earlier are gone from backend/sql: ${plan.removed.join(", ")}.`));
        outWarn(chalk.gray("     Removing a file undoes nothing it did. Drop what it created by hand, in a new file if you like."));
        outWarn("");
    }
}

/** Renames relation columns that carry their pre-0.13 derived name, as boot does; a dry-run only names them. */
async function renameLegacyForeignKeys(databaseUrl: string, schemaDir: string, dryRun: boolean): Promise<void> {
    let renames: LegacyRename[];
    try {
        const { loadTables } = await import("./schema/load-tables");
        const { legacyForeignKeyRenames } = await import("./schema/push-legacy-renames");
        const tables = await loadTables(schemaDir);
        renames = await withAppClient(databaseUrl, client => legacyForeignKeyRenames(
            { query: async (text) => ({ rows: (await client.query(text)).rows }) },
            tables
        ));
    } catch {
        // Not knowing leaves Atlas's plan as it was, and its destructive gate with it.
        return;
    }
    if (renames.length === 0) return;
    out(chalk.gray(dryRun
        ? `  ${renames.length} relation column(s) carry the name Corabase derived before 0.13; a push renames them first,`
        : `  Renaming ${renames.length} relation column(s) that carry the name Corabase derived before 0.13 (data, indexes and`));
    out(chalk.gray(dryRun
        ? "  keeping their data (the plan below still shows them as a drop and an add, because nothing ran):"
        : "  constraints are kept — the same rename `cora dev` runs):"));
    for (const rename of renames) {
        out(chalk.gray(`       ${rename.table}: "${rename.legacy}" → "${rename.expected}"`));
    }
    if (!dryRun) {
        await withAppClient(databaseUrl, async client => {
            for (const rename of renames) await client.query(rename.sql);
        });
    }
    out(chalk.gray("  To keep an old name instead, name the column on the relation (`localKey`, or `through` on a many-to-many)."));
    out("");
}

/** Renames identical existing indexes to the declared ones' names, as boot does; a dry-run only names them. */
async function adoptIdenticalIndexes(databaseUrl: string, schemaDir: string, dryRun: boolean): Promise<void> {
    let adoptions: IndexAdoption[];
    try {
        const { loadTables } = await import("./schema/load-tables");
        const { pushIndexAdoptions } = await import("./schema/push-index-adoption");
        const tables = await loadTables(schemaDir);
        adoptions = await withAppClient(databaseUrl, client => pushIndexAdoptions(
            { query: async (text) => ({ rows: (await client.query(text)).rows }) },
            tables
        ));
    } catch {
        // Not knowing builds the declared indexes as before, beside any twin.
        return;
    }
    if (adoptions.length === 0) return;
    out(chalk.gray(dryRun
        ? `  ${adoptions.length} existing index(es) match a declared index; a push renames each to the declared name instead of`
        : `  Adopting ${adoptions.length} existing index(es) that match a declared index (renamed, not rebuilt):`));
    if (dryRun) out(chalk.gray("  building it again (the plan below still creates them, because nothing ran):"));
    for (const adoption of adoptions) {
        out(chalk.gray(`       ${adoption.schema}.${adoption.table}: "${adoption.from}" → "${adoption.to}"`));
    }
    if (!dryRun) {
        await withAppClient(databaseUrl, async client => {
            for (const adoption of adoptions) await client.query(indexAdoptionStatement(adoption));
        });
    }
    out("");
}

/** Names the enum labels the database keeps after the tables dropped them. See `schema/enum-labels-kept.ts`. */
async function reportKeptEnumLabels(databaseUrl: string, schemaDir: string): Promise<void> {
    try {
        const { loadTables } = await import("./schema/load-tables");
        const { keptEnumLabels, formatKeptEnumLabelsNotice } = await import("./schema/enum-labels-kept");
        const tables = await loadTables(schemaDir);
        const kept = await withAppClient(databaseUrl, client => keptEnumLabels(
            { query: async (text) => ({ rows: (await client.query(text)).rows }) },
            tables
        ));
        if (kept.length > 0) outWarn(chalk.yellow(formatKeptEnumLabelsNotice(kept)));
    } catch {
        // A notice, not a gate: not knowing changes nothing the push does.
    }
}

async function prebuildForeignKeyIndexes(databaseUrl: string, schemaDir: string, dryRun: boolean): Promise<string[]> {
    let missing: DeferredIndexBuild[];
    try {
        const { loadTables } = await import("./schema/load-tables");
        const { missingForeignKeyIndexes } = await import("./schema/push-index-prebuild");
        const tables = await loadTables(schemaDir);
        missing = await withAppClient(databaseUrl, client => missingForeignKeyIndexes(
            { query: async (text) => ({ rows: (await client.query(text)).rows }) },
            tables
        ));
    } catch {
        // Not knowing changes nothing that matters: Atlas plans whatever is missing.
        return [];
    }
    const names = missing.map(index => `${index.schema}.${index.indexName}`);
    if (missing.length === 0 || dryRun) return names;

    out(chalk.gray(`  Building ${missing.length} foreign-key index(es) on existing tables first — CONCURRENTLY, so writes go on:`));
    try {
        const { buildDeferredIndexes } = await import("./schema/deferred-index-build");
        // This process's one connection, which is the dedicated session the
        // builder needs: it lifts `statement_timeout` and resets it, and takes
        // and releases its claims, on the same backend.
        const outcome = await withAppClient(databaseUrl, client => buildDeferredIndexes(
            async () => ({
                dedicated: true,
                query: async (text) => ({ rows: (await client.query(text)).rows }),
                release: () => undefined
            }),
            missing,
            { log: message => out(chalk.gray(`    ${message}`)) }
        ));
        for (const failure of outcome.failed) {
            outWarn(chalk.yellow(`  ⚠️  ${failure.index} was not built ahead (${failure.error}); the push builds it inside its transaction instead.`));
        }
    } catch (err) {
        outWarn(chalk.yellow(`  ⚠️  The foreign-key indexes were not built ahead (${err instanceof Error ? err.message : String(err)}); the push builds them inside its transaction instead.`));
    }
    out("");
    return names;
}

async function ensureAuthSchemaAndFunctions(databaseUrl: string): Promise<void> {
    try {
        await withAppClient(databaseUrl, async client => {
            // Creates the `cora` and `corabase` schemas as its first
            // statements, which also covers the schema Atlas puts its revision
            // table in (`--revisions-schema corabase`). That used to need a separate,
            // deliberately migration-stream-excluded statement here, because the
            // helper functions lived in `auth` and creating the framework's schema
            // from the preamble would have made Atlas plan a DROP for it. The
            // generator now always declares `cora` in the desired schema, so there is
            // nothing to keep out.
            await client.query(rlsBootstrapSql());
        });
    } catch (err) {
        // A database that cannot be reached is the whole answer, in the banner
        // every db command prints for it. As a warning first, it said the same
        // thing twice: `⚠️ Failed to bootstrap the RLS helper functions:
        // connect ECONNREFUSED…`, then the banner from the next step.
        if (isEconnrefused(err) || isAuthFailure(err) || isSslNotEnabled(err)) {
            outError(diagnoseDbError(err, databaseUrl) ?? `  ✗ ${err instanceof Error ? err.message : String(err)}`);
            process.exit(1);
        }
        outWarn(chalk.yellow(`  ⚠️  Failed to bootstrap the RLS helper functions: ${err instanceof Error ? err.message : String(err)}`));
    }
}

/**
 * Switch row-level security on for every table backend/schema declares, right
 * after Atlas has applied the schema.
 *
 * Atlas cannot carry `ENABLE ROW LEVEL SECURITY` in `schema.sql`: its free tier
 * neither plans it nor reads it back, so a table it creates is born with RLS
 * off — and `cora_user`, the role every authenticated request runs as, holds
 * DML on it from that moment through the schema's default privileges. RLS used
 * to arrive with the policies, the last step of the push; a refusal from the
 * vector, search or trigger step in between left the new table readable and
 * writable by every caller, with no policy, until a later push or boot fixed
 * it — and a deployment with `CORABASE_MIGRATE_ON_BOOT=none` never did. Locked
 * first, a failure later leaves a table that denies, not one that is open.
 *
 * Fatal when a table cannot be locked, and before the steps that follow: the
 * role provisioning at the end re-grants on every table in the schema, which
 * would undo the revoke that is the fallback here.
 */
async function lockManagedTables(databaseUrl: string, schemaDir: string): Promise<void> {
    let unsecured: TableLockResult["unsecured"];
    let userRole: string;
    try {
        const { lockTables } = await import("./schema/ensure-policies");
        const { loadTables } = await import("./schema/load-tables");
        const { readRecordedRequestRoles } = await import("./security/rls-enforcement");
        const { cliRlsSettings } = await import("./security/rls-settings");
        const tables = await loadTables(schemaDir);
        ({ unsecured, userRole } = await withAppClient(databaseUrl, async client => {
            const runSql = async (text: string) => (await client.query(text)).rows as Record<string, unknown>[];
            const roles = cliRlsSettings(await readRecordedRequestRoles(runSql)).roles;
            const locked = await lockTables(
                { query: async (text) => ({ rows: (await client.query(text)).rows }) },
                tables
            );
            return { unsecured: locked.unsecured, userRole: roles.join(", ") };
        }));
    } catch (err) {
        outError(chalk.red(
            `\n  ✗ The schema was applied, but row-level security could not be switched on for its tables: ` +
            `${err instanceof Error ? err.message : String(err)}`
        ));
        outError(chalk.gray(
            "    A table this push created may be readable and writable by every authenticated request\n" +
            "    until it is. Re-run `cora db push` — it locks every declared table before anything else."
        ));
        process.exit(1);
    }
    if (unsecured.length === 0) return;

    outError(chalk.red("\n  ✗ The schema was applied, but row-level security could not be switched on for:"));
    for (const u of unsecured) {
        outError(chalk.red(`      ${u.table}: ${u.error}`));
        outError(chalk.gray(u.grantWithdrawn
            ? `        Its privileges were taken back from ${userRole}, so it is unreachable rather than unprotected.`
            : `        ${userRole} still holds its privileges: every authenticated request can read and write every row.`));
    }
    outError(chalk.gray("    Nothing after the schema apply ran. Fix the cause — the connection role must own these\n" +
        "    tables, or be able to ALTER them — and run `cora db push` again, or as their owner:"));
    for (const u of unsecured) {
        const [schema, ...table] = u.table.split(".");
        outError(chalk.bold(`      ALTER TABLE "${schema}"."${table.join(".")}" ENABLE ROW LEVEL SECURITY;`));
    }
    process.exit(1);
}

/**
 * Create the framework auth tables (e.g. `corabase.users`) that the generated RLS
 * policies reference, before `applyPolicies` runs. Mirrors what the server does
 * at boot (`PostgresBootstrapper.initializeAuth` → `ensureAuthTablesExist`).
 *
 * Without this, `cora db push` against a database that has never booted the
 * server fails while applying policies with `relation "cora.users" does not
 * exist` — the documented first-run does `db push` *before* the first `dev`.
 * `ensureAuthTablesExist` is idempotent (CREATE TABLE IF NOT EXISTS), so it is
 * safe to run on every push and harmless once the server has also created them.
 */
/**
 * Record the schema version this push applied, as a provisioning boot does
 * (`corabase.schema_meta`, key `collections_schema_version`), computed the way
 * the server computes it (`defaultDatabaseSchemaVersion`). Without it a
 * database a push provisioned read as unstamped to every process, and one a
 * pre-0.31 runtime stamped kept its `v1:` version, which every boot reports
 * as a mismatch — the restamp the server's message tells the operator to do
 * with `cora db push`. Never fatal: the stamp is a diagnostic.
 */
async function stampSchemaVersion(databaseUrl: string, schemaDir: string): Promise<void> {
    try {
        const { drizzle } = await import("drizzle-orm/node-postgres");
        const { defaultDatabaseSchemaVersion, loadTableSchema } = await import("./schema/load-tables");
        const { stampTablesSchemaVersion, SCHEMA_META_SCHEMA } = await import("./schema/tables-schema-version");
        const version = defaultDatabaseSchemaVersion(await loadTableSchema(schemaDir));
        await withAppClient(databaseUrl, client => stampTablesSchemaVersion(drizzle(client), SCHEMA_META_SCHEMA, version));
        out(chalk.gray(`  ✓ Stamped the schema version (${version}), so every process can check itself against this database.`));
    } catch (err) {
        outWarn(chalk.yellow(`  ⚠️  Could not record the schema version: ${err instanceof Error ? err.message : String(err)}`));
    }
}

async function ensureAuthTables(databaseUrl: string, schemaDir: string): Promise<void> {
    try {
        const { drizzle } = await import("drizzle-orm/node-postgres");
        const { ensureAuthTablesExist } = await import("./auth/ensure-tables");
        const { loadTableSchema } = await import("./schema/load-tables");

        // The table defined with `defineAuthTable`: its descriptor carries `auth`.
        const { descriptors } = await loadTableSchema(schemaDir);
        const authTable = descriptors.find((descriptor) => descriptor.auth !== undefined);

        await withAppClient(databaseUrl, client => ensureAuthTablesExist(drizzle(client), authTable));
    } catch (err) {
        outWarn(chalk.yellow(`  ⚠️  Failed to ensure framework auth tables: ${err instanceof Error ? err.message : String(err)}`));
    }
}

/**
 * Provision the restricted `cora_user` role right after schema changes land,
 * so grants cover freshly created tables (default privileges cover future
 * ones). Only needed — and only possible without extra setup — when the
 * connection would bypass RLS (superuser / BYPASSRLS / table owner).
 */
async function ensureRlsUserRole(databaseUrl: string, schemaDir: string): Promise<void> {
    // Every failure in here used to escape uncaught, and `db migrate`'s caller
    // turns that into a bare `process.exit(1)` — so the migration would apply,
    // print `-- ok`, and then the command would die with NO output whatsoever
    // and a non-zero status. Seen with a module-resolution error inside the
    // dynamic import, where the entire diagnosis was one silent exit code.
    //
    // Reported rather than rethrown, and deliberately not fatal: the schema
    // change has already landed at this point, so failing the command implies a
    // rollback that did not happen. What is actually lost is the role
    // provisioning, and the message says so and how to finish it by hand.
    // No `auth`: the RLS helpers live in `cora` now (the tables in
    // `corabase`), and a schema the
    // framework no longer creates must not be granted on — on a Supabase
    // database that would hand the end-user role USAGE on their auth schema.
    const schemas = ["public", CORABASE_TABLE_SCHEMA, CORABASE_FUNCTION_SCHEMA];
    let rls: typeof import("./security/rls-enforcement");
    try {
        rls = await import("./security/rls-enforcement");
    } catch (err) {
        // A module-resolution failure here is a build problem, not a database
        // one, and it is exactly the case that used to produce the silent exit.
        outError(chalk.red(
            `\n  ✗ Could not load the RLS provisioning module: ${err instanceof Error ? err.message : String(err)}`
        ));
        return;
    }

    // The project's tables, so one named like a Corabase table (`public.jobs`,
    // served with `rls: "unmanaged"`) is granted rather than taken back by the
    // internal-table sweep, as at boot. Unreadable here only means the sweep
    // falls back to RLS alone to tell them apart: the push has loaded these
    // tables already, so it is not a new failure to report.
    let declaredTables: import("./security/rls-enforcement").ManagedTable[] | undefined;
    try {
        const { loadTables } = await import("./schema/load-tables");
        declaredTables = (await loadTables(schemaDir))
            .filter(({ descriptor }) => descriptor.kind !== "view")
            .map(({ descriptor }) => ({ schema: descriptor.schema, table: descriptor.table }));
    } catch {
        declaredTables = undefined;
    }

    let connectionRole: string | undefined;
    let settings: import("./security/rls-settings").RlsSettings | undefined;
    try {
        await withAppClient(databaseUrl, async client => {
            const runSql = async (text: string) => (await client.query(text)).rows as Record<string, unknown>[];
            const posture = await rls.detectConnectionPosture(runSql);
            connectionRole = posture.role;
            if (posture.privileged) {
                const recorded = await rls.readRecordedRequestRoles(runSql);
                settings = (await import("./security/rls-settings")).cliRlsSettings(recorded);
                rls.assertRecordedRequestRoles(settings.roles, recorded, await rls.roleHoldsTableGrants(runSql, schemas));
                // Nothing recorded reads as the default role, as at boot.
                const differs = recorded
                    ? recorded.join(",") !== settings.roles.join(",")
                    : settings.roles.join(",") !== rls.CORABASE_USER_ROLE;
                if (differs) await rls.recordRequestRoles(runSql, settings.roles);
                for (const role of settings.roles) {
                    await rls.ensureAppRole(runSql, schemas, { role, provisionRole: settings.provisionRole, grants: settings.grants, declaredTables });
                }
                // The admin request roles and the connection's cora_admin, as
                // the boot settles them (`settleAdminSwitch`), so the policies
                // this command writes or stamps land where the boot expects them.
                await rls.settleAdminSwitch(runSql, schemas, settings, { provision: true });
                out(chalk.gray(`  ✓ RLS role ${settings.roles.map((r) => `"${r}"`).join(", ")} provisioned/refreshed.`));
            }
        });
    } catch (err) {
        // An `AppRoleSetupError` already ends with the SQL that fixes it.
        const setup = err instanceof rls.AppRoleSetupError;
        outError(chalk.red(
            `\n  ✗ The schema change was applied, but the "${settings?.defaultRole ?? rls.CORABASE_USER_ROLE}" role could not be ` +
            `provisioned: ${setup ? err.message.slice(0, -err.instructions.length).trimEnd() : err instanceof Error ? err.message : String(err)}`
        ));
        outError(chalk.gray(setup ? err.instructions : rls.appRoleSetupInstructions(connectionRole, schemas, settings?.defaultRole, settings?.grants)));
    }
}

/**
 * Retire the pre-1.0 `auth` schema, once nothing depends on it any more.
 *
 * Runs last on purpose. Postgres refuses to drop a function an RLS policy still
 * calls, so this only succeeds after the policies above have been rewritten to
 * `cora.uid()`. See `dropLegacyAuthSchema` for what it reports when something
 * hand-written is still holding the schema open, and DROP_LEGACY_AUTH_SCHEMA_SQL
 * for the guards that keep it off a Supabase `auth` schema.
 */
async function retireLegacyAuthSchema(databaseUrl: string): Promise<void> {
    try {
        await withAppClient(databaseUrl, client => dropLegacyAuthSchema(
            async (text) => (await client.query(text)).rows as Record<string, unknown>[],
            {
                info: (m) => out(chalk.gray(`  ${m}`)),
                warn: (m) => outWarn(chalk.yellow(`  ⚠️  ${m}`))
            }
        ));
    } catch {
        // Connection-level failure only; the schema is inert either way.
    }
}

async function applyPolicies(databaseUrl: string, schemaDir: string, pruned: readonly PolicyRef[] = []): Promise<void> {
    try {
        const policiesPath = path.join(generatedSqlDir(), "policies.sql");
        if (!fs.existsSync(policiesPath)) {
            if (pruned.length > 0) outWarn(chalk.yellow("  ⚠️  No policies.sql was generated, so --prune-policies dropped nothing."));
            return;
        }
        
        out(chalk.gray("  Step 3/3: Applying RLS policies to database..."));
        out("");
        
        let policiesContent = fs.readFileSync(policiesPath, "utf-8");
        // The server-or-admin policies are `TO cora_admin` only where the
        // admin switch is set up for this database's request roles, as the
        // boot decides: written there while admin requests still run as the
        // request role, they refuse every admin caller. Otherwise the ones the
        // compiler put there go `TO public`, as they were before.
        const adminRoleAvailable = policiesContent.includes(`"${CORABASE_ADMIN_ROLE}"`)
            ? await readAdminPoliciesLive(databaseUrl)
            : true;
        if (!adminRoleAvailable) {
            out(chalk.gray(
                `  The server-or-admin policies are written TO public: the admin request roles are not set up for this ` +
                `database (\`cora doctor --database\` says what is missing). A server boot that sets them up moves them TO ${CORABASE_ADMIN_ROLE}.`
            ));
            // Its own preamble would refuse the whole file where the role cannot be made.
            policiesContent = (await policiesToPublic(schemaDir, policiesContent)).split(`${ADMIN_POLICY_ROLE_SQL};`).join("");
        }
        const stamping = await policyStamping(databaseUrl, schemaDir, policiesContent, adminRoleAvailable);
        // `--prune-policies`: in the same transaction, so a table gets its
        // declared policies and loses the undeclared ones at once, or neither.
        const { describePrunedPolicy, prunePoliciesSql } = await import("./schema/prune-policies");
        if (pruned.length > 0) policiesContent = `${policiesContent}\n${prunePoliciesSql(pruned)}\n`;
        const { stampError } = await withAppClient(databaseUrl, client => applyPoliciesFile(client, policiesContent, stamping));
        out(chalk.green("  ✓ RLS policies applied successfully."));
        for (const policy of pruned) out(chalk.gray(`  ✓ Dropped policy ${describePrunedPolicy(policy)}, which no table declares (--prune-policies)`));
        if (stampError) {
            // The policies are in; only the boot's shortcut is not. See applyPoliciesFile.
            outWarn(chalk.yellow(`  ⚠️  The policies could not be stamped (${stampError}); the next boot applies them again.`));
        }
    } catch (err) {
        const hint = diagnoseDbError(err, databaseUrl);
        if (hint) {
            outError(hint);
        } else {
            outError(chalk.red(`  ✗ Failed to apply RLS policies: ${err instanceof Error ? err.message : String(err)}`));
        }
        process.exit(1);
    }
}

/**
 * Whether the server-or-admin policies belong `TO cora_admin` on this
 * database (`adminPoliciesLiveForCli`): the one answer the push writes, plans
 * and reconciles against, so its dry run and the next push agree with what it
 * wrote. Anything unreadable answers `false`, `TO public`.
 *
 * Judged on this connection. A push run as a different, privileged login can
 * see a switch the server's own login cannot use; that server's boot then
 * writes the policies `TO public` itself.
 */
async function readAdminPoliciesLive(databaseUrl: string): Promise<boolean> {
    try {
        const { adminPoliciesLiveForCli } = await import("./security/rls-enforcement");
        return await withAppClient(databaseUrl, client => adminPoliciesLiveForCli(
            async (text) => (await client.query(text)).rows as Record<string, unknown>[]
        ));
    } catch {
        return false;
    }
}

/**
 * After a migration: drop the admin-request companions no current rule earns
 * (`dropStaleAdminRequestCompanions`). Fatal when it fails — a stale one
 * admits every admin to every row, and a boot without provisioning never
 * takes it back.
 */
async function dropStaleCompanions(databaseUrl: string, schemaDir: string, adminRoleAvailable: boolean): Promise<void> {
    const { loadTables } = await import("./schema/load-tables");
    const { dropStaleAdminRequestCompanions } = await import("./security/policy-drift");
    const tables = await loadTables(schemaDir);
    try {
        const dropped = await withAppClient(databaseUrl, client => dropStaleAdminRequestCompanions(client, tables, { adminRoleAvailable }));
        for (const p of dropped) out(chalk.gray(`  ✓ Dropped stale admin-request policy "${p.name}" on ${p.schema}.${p.table}`));
    } catch (err) {
        outError(chalk.red(`  ✗ Could not drop stale admin-request policies: ${err instanceof Error ? err.message : String(err)}`));
        outError(chalk.gray("    A rule changed since they were written, and they still admit every admin to every row. Run `cora db push`, or boot the server with provisioning on."));
        process.exit(1);
    }
}

/**
 * After a migration: the server-or-admin policies it wrote `TO cora_admin`
 * go `TO public` where the admin switch is not live, as `applyPolicies` writes
 * them on a push. Fatal when it fails — those policies refuse every admin
 * caller, and a boot without provisioning would leave them so.
 */
async function moveAdminPoliciesToPublic(databaseUrl: string, schemaDir: string): Promise<void> {
    const { loadTables } = await import("./schema/load-tables");
    const { moveMigratedAdminPoliciesToPublic } = await import("./schema/migrate-policy-stamps");
    const tables = await loadTables(schemaDir);
    try {
        const moved = await withAppClient(databaseUrl, client => moveMigratedAdminPoliciesToPublic(
            { query: async (text, values) => ({ rows: (await client.query(text, values)).rows }) },
            tables,
            (message) => outWarn(chalk.yellow(`  ⚠️  ${message}`))
        ));
        if (moved > 0) {
            out(chalk.gray(
                `  The server-or-admin policies are written TO public: the admin request roles are not set up for this ` +
                `database (\`cora doctor --database\` says what is missing). A server boot that sets them up moves them TO ${CORABASE_ADMIN_ROLE}.`
            ));
        }
    } catch (err) {
        outError(chalk.red(`  ✗ Could not write the server-or-admin policies TO public: ${err instanceof Error ? err.message : String(err)}`));
        outError(chalk.gray(`    They are TO ${CORABASE_ADMIN_ROLE}, which admin requests cannot use here, so admins read no rows. Run \`cora db push\` or boot the server with provisioning on.`));
        process.exit(1);
    }
}

/**
 * The stamps a boot looks for, for the policies `policies.sql` is about to
 * create — see `applyPoliciesFile`. None when the tables cannot be read
 * here, which costs only the shortcut: the next boot re-applies, as before.
 */
/**
 * `policies.sql` with each policy the compiler wrote `TO cora_admin`
 * rewritten `TO public` — statement for statement, from the two plans, so a
 * rule that names `cora_admin` itself is left exactly as written.
 */
async function policiesToPublic(schemaDir: string, policiesSql: string): Promise<string> {
    const { loadTables } = await import("./schema/load-tables");
    const { planTablePolicies } = await import("./schema/generate-postgres-ddl-logic");
    const tables = await loadTables(schemaDir);
    const fallback = new Map(planTablePolicies(tables, { adminRoleAvailable: false })
        .flatMap(plan => plan.policies.map(policy => [`${plan.qualified}.${policy.name}`, policy.statements] as const)));
    let sql = policiesSql;
    for (const plan of planTablePolicies(tables)) {
        for (const policy of plan.policies) {
            if (!policy.adminTarget) continue;
            const replacement = fallback.get(`${plan.qualified}.${policy.name}`) ?? [];
            policy.statements.forEach((statement, i) => {
                if (replacement[i]) sql = sql.split(statement).join(replacement[i]);
            });
        }
    }
    return sql;
}

async function policyStamping(databaseUrl: string, schemaDir: string, policiesSql: string, adminRoleAvailable = true): Promise<PolicyStamping> {
    try {
        const { loadTables } = await import("./schema/load-tables");
        const { planTablePolicies } = await import("./schema/generate-postgres-ddl-logic");
        const { policyStampSql } = await import("./schema/ensure-policies");
        // The rule the boot's connections follow: `search_path=public` unless
        // the URL pins one of its own, in which case this connection has it too.
        const { pinSearchPath } = await import("./connection");
        const tables = await loadTables(schemaDir);
        const statements = stampableTables(planTablePolicies(tables, { adminRoleAvailable }), policiesSql)
            .map(plan => policyStampSql(plan))
            .filter((statement): statement is string => statement !== undefined);
        return { statements, searchPath: pinSearchPath(databaseUrl) === databaseUrl ? undefined : "public" };
    } catch {
        return { statements: [] };
    }
}

/**
 * `planPolicyPush` for this database and these tables, read under the
 * `search_path` the push stamps policies under, as the lines the dry run
 * prints and the one the push does; `undefined`, having said why, when it
 * cannot be read.
 */
async function readPolicyPushPlan(databaseUrl: string, schemaDir: string, options: { prunePolicies?: boolean } = {}): Promise<{
    changes: string[];
    notes: string[];
    summary: string | null;
    /** What `--prune-policies` drops: exactly what the plan lists. */
    prune: PolicyRef[];
} | undefined> {
    try {
        const { formatPolicyPushPlan, planPolicyPush, summarizePolicyPushPlan } = await import("./schema/push-policy-plan");
        const { loadTables } = await import("./schema/load-tables");
        const { pinSearchPath } = await import("./connection");
        const tables = await loadTables(schemaDir);
        const adminRoleAvailable = await readAdminPoliciesLive(databaseUrl);
        const plan = await withAppClient(databaseUrl, client => planPolicyPush(
            { query: async (text, values) => ({ rows: (await client.query(text, values)).rows }) },
            tables,
            { searchPath: pinSearchPath(databaseUrl) === databaseUrl ? undefined : "public", adminRoleAvailable, prunePolicies: options.prunePolicies }
        ));
        return { ...formatPolicyPushPlan(plan), summary: summarizePolicyPushPlan(plan), prune: plan.prune };
    } catch (err) {
        outWarn(chalk.yellow(`  ⚠️  Could not read the database's row-level security: ${err instanceof Error ? err.message : String(err)}`));
        return undefined;
    }
}

/**
 * Remove the policies an earlier push superseded but never dropped.
 *
 * `policies.sql` only DROPs the names it is about to CREATE, and a rule's
 * generated name contains a hash of its own semantics — so editing a rule
 * writes a *new* policy and abandons the old one. Postgres ORs PERMISSIVE
 * policies together, which makes an abandoned grant outrank every tightening
 * that replaced it, and push reported success the whole time.
 *
 * Runs after `applyPolicies` so the current policies are already in place: the
 * drift check then sees exactly the set that should survive, and anything else
 * on a managed table is by definition left over.
 */
async function reconcilePolicies(databaseUrl: string, schemaDir: string): Promise<void> {
    try {
        const { checkPolicyDrift, dropOrphanedPolicies, formatPolicyDrift, hasDrift } =
            await import("./security/policy-drift");
        const { loadTables } = await import("./schema/load-tables");

        const tables = await loadTables(schemaDir);
        const adminRoleAvailable = await readAdminPoliciesLive(databaseUrl);
        await withAppClient(databaseUrl, async client => {
            const drift = await checkPolicyDrift(client, tables, { adminRoleAvailable });
            const { dropped, kept } = await dropOrphanedPolicies(client, drift, tables);

            for (const p of dropped) {
                out(chalk.gray(`  ✓ Dropped superseded policy "${p.name}" on ${p.schema}.${p.table}`));
            }
            if (dropped.length > 0) {
                out(chalk.green(`  ✓ Removed ${dropped.length} superseded RLS ${dropped.length === 1 ? "policy" : "policies"}.`));
            }

            // Custom-named orphans are indistinguishable from policies someone
            // wrote in SQL deliberately, so they are reported, never dropped.
            if (kept.length > 0) {
                outWarn(chalk.yellow("  ⚠️  Policies in the database that no table describes:"));
                for (const p of kept) {
                    outWarn(chalk.yellow(`       • ${p.schema}.${p.table} → "${p.name}" (${p.command} TO ${p.roles.join(", ")})`));
                }
                outWarn(chalk.yellow("       Each is still in force. To keep one, describe it in its table's `rls` (backend/schema)"));
                outWarn(chalk.yellow("       (Studio's RLS view imports it); if it is stale, drop it by hand."));
            }

            // Missing/diverged are not push's to fix, but staying silent about
            // them is how a database ends up not matching its config.
            const remaining = { ...drift, orphaned: kept };
            if (hasDrift(remaining) && (remaining.missing.length > 0 || remaining.diverged.length > 0)) {
                outWarn(chalk.yellow("  ⚠️  RLS policies do not match your tables:"));
                outWarn(formatPolicyDrift({ ...remaining, orphaned: [] }));
            }
        });
    } catch (err) {
        outWarn(chalk.yellow(`  ⚠️  Could not reconcile RLS policies: ${err instanceof Error ? err.message : String(err)}`));
    }
}

/**
 * Flags the `branch` subcommands take.
 *
 * Declared as an `arg` spec rather than picked out of argv by hand, which is
 * both how the rest of this file parses flags and how the documentation
 * verifier discovers them: it reads `arg({ … })` specs out of this source, so a
 * flag parsed any other way is one it reports as unrunnable in every page that
 * documents it. Hand-rolled parsing here cost exactly that — `--older-than`
 * worked and the docs check called it a command a reader cannot run.
 */
const BRANCH_FLAGS = {
    "--older-than": String,
    "--include-dev-diff": Boolean,
    "--from": String,
    "--json": Boolean,
    "--sample-limit": Number,
    "--on-conflict": String,
    "--skip-blocked": Boolean,
    "--yes": Boolean,
    "-y": "--yes"
} as const;

/** The source `branch create --from <source>` names, if it names one. */
function createSource(rawArgs: readonly string[]): string | undefined {
    return branchSourceIn(rawArgs.slice(2));
}

async function branchCommand(rawArgs: string[]): Promise<void> {
    const branchAction = rawArgs[2]; // create, list, delete, info

    if (!branchAction || branchAction === "--help") {
        printBranchHelp();
        return;
    }

    // Before anything connects: a name that is not the name asked for is worth
    // refusing, and it costs a database round-trip to discover later.
    const extras = unexpectedBranchArgs(rawArgs.slice(2));
    // And read from here with its switches' values resolved: `prune` parses
    // permissively, and `arg` reads `--yes=false` as a yes.
    rawArgs = resolveBranchSwitches(rawArgs);
    if (extras.length > 0) {
        outError("");
        outError(chalk.red(`  ✗ Unexpected argument${extras.length > 1 ? "s" : ""}: ${redactConnectionPasswords(extras.join(" "))}`));
        outError("");
        outError(chalk.gray(`  ${chalk.bold("cora db branch")} takes one name. A branch name may contain letters,`));
        outError(chalk.gray("  digits, underscores and hyphens — no spaces."));
        const named = branchNameIn(rawArgs.slice(2));
        if (named) {
            outError(chalk.gray(`  Did you mean: ${chalk.cyan(redactConnectionPasswords(`cora db branch ${branchAction} ${[named, ...extras].join("-")}`))}`));
        }
        outError("");
        process.exit(1);
    }

    // Load .env for DATABASE_URL
    try {
        const dotenv = await import("dotenv");
        const envPath = process.env.DOTENV_CONFIG_PATH;
        if (envPath) {
            dotenv.config({ path: envPath, quiet: true });
        } else {
            dotenv.config({ quiet: true });
        }
    } catch {
        // dotenv may not be installed
    }

    const databaseUrl = process.env.DATABASE_URL || process.env.ADMIN_CONNECTION_STRING;
    if (!databaseUrl) {
        outError(chalk.red("✗ DATABASE_URL is not set. Make sure your .env file is configured."));
        process.exit(1);
    }

    // Dynamic imports to avoid loading heavy deps when not needed
    const { DatabasePoolManager } = await import("./databasePoolManager");
    const { BranchService, reopenClosedDatabases, reopenedDatabasesNotice } = await import("./services/BranchService");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { Pool } = await import("pg");

    // Before anything else, the databases this command can copy from opened
    // again if a forced create was killed with them closed — the main one, a
    // `--from` source, the branch this checkout is on. Every connection below,
    // the check just after this included, would otherwise fail on them.
    const healed = await reopenClosedDatabases(databaseUrl, [
        branchAction === "create" ? createSource(rawArgs) : undefined,
        process.env[ACTIVE_BRANCH_DATABASE_ENV]
    ]);
    for (const line of reopenedDatabasesNotice(healed)) outWarn(chalk.yellow(`  ${line}`));

    // A database that is not running is said the way `db push` says it, not
    // as the Drizzle wrapper of whatever statement met it first.
    await checkDatabaseConnectivity(databaseUrl);
    // …and the probe's connection let go at once. It is the one the other
    // commands keep between steps, and this one does not use it again — while
    // open it is a session on the source database, and `CREATE DATABASE …
    // TEMPLATE` refuses a source with active connections, so every
    // `branch create` failed with "the source database has active connections".
    await closeAppClients();

    const pool = new Pool({ connectionString: databaseUrl,
max: 3 });
    const db = drizzle(pool);
    const poolManager = new DatabasePoolManager(databaseUrl);
    const branchService = new BranchService(db, poolManager);
    // The SQL and branch halves of an admin, on this command's own pools: a
    // diff or a merge reads each database through `database`.
    const branchAdmin = (): DatabaseAdmin => ({
        executeSql: async (text, options) =>
            (await poolManager.getPool(options?.database ?? poolManager.defaultDatabaseName).query(text, options?.params)).rows,
        createBranch: (branchName, options) => branchService.createBranch(branchName, options),
        deleteBranch: (branchName) => branchService.deleteBranch(branchName),
        listBranches: () => branchService.listBranches(),
        getBranchInfo: async (branchName) =>
            await branchService.hasBranchRegistry() ? branchService.getBranchInfo(branchName) : undefined
    });

    try {
        // The registry table, for the actions that write to it. `list` and
        // `info` only read, and run no DDL: a database without the table has
        // no branches.
        if (branchAction === "create" || branchAction === "delete" || branchAction === "prune") {
            await branchService.ensureBranchMetadataTable();
        }
        switch (branchAction) {
            case "create": {
                const name = branchNameIn(rawArgs.slice(2));
                if (!name) {
                    outError(chalk.red("✗ Branch name is required."));
                    out(chalk.gray("  Usage: cora db branch create <name> [--from <source>]"));
                    process.exit(1);
                }
                const source = createSource(rawArgs);
                const force = rawArgs.includes("--force");
                out("");
                out(chalk.bold("  🌿 Creating database branch..."));
                out(chalk.gray(`  Name:   ${name}`));
                if (source) out(chalk.gray(`  Source: ${source}`));
                if (force) out(chalk.gray("  Force:  other connections to the source will be disconnected"));
                out("");
                const branch = await branchService.createBranch(name, { source, force });
                out(chalk.green(`  ✓ Branch "${branch.name}" created successfully.`));
                out(chalk.gray(`    Database: rb_${branch.name}`));
                out(chalk.gray(`    Parent:   ${branch.parentDatabase}`));
                out("");
                break;
            }

            case "list": {
                const branches = await branchService.hasBranchRegistry() ? await branchService.listBranches() : [];
                out("");
                if (branches.length === 0) {
                    out(chalk.gray("  No branches found. Create one with: cora db branch create <name>"));
                } else {
                    out(chalk.bold(`  🌿 ${branches.length} branch(es):`));
                    out("");
                    // The one this checkout is switched to, as the CLI says.
                    const current = process.env[ACTIVE_BRANCH_DATABASE_ENV]?.trim();
                    for (const b of branches) {
                        const size = b.sizeBytes != null
                            ? chalk.gray(` (${formatBytes(b.sizeBytes)})`)
                            : "";
                        const age = chalk.gray(` — created ${timeAgo(b.createdAt)}`);
                        const here = current && b.database === current ? chalk.cyan(" (current — this checkout is on it)") : "";
                        out(`  ${chalk.green("●")} ${chalk.bold(b.name)}${here}${size}${age}`);
                        out(chalk.gray(`    from ${b.parentDatabase}`));
                    }
                }
                out("");
                break;
            }

            case "delete": {
                const name = branchNameIn(rawArgs.slice(2));
                if (!name) {
                    outError(chalk.red("✗ Branch name is required."));
                    out(chalk.gray("  Usage: cora db branch delete <name>"));
                    process.exit(1);
                }
                const deleteFlags = arg(BRANCH_FLAGS, { argv: rawArgs.slice(3), permissive: true });
                if (deleteFlags["--yes"] !== true) {
                    // Dropping a branch is not undoable, and it may be the only
                    // copy of an afternoon's work — the same reason prune asks.
                    if (!process.stdin.isTTY) {
                        outError(chalk.red(`  ✗ Branch "${name}" was not deleted: there is no terminal to confirm on.`));
                        outError(chalk.gray("    Re-run with --yes to delete it."));
                        process.exit(1);
                    }
                    if (!(await promptConfirm(`  Delete branch "${name}" and its database? (y/N) `))) {
                        out(chalk.gray("  Nothing was changed."));
                        break;
                    }
                }
                out("");
                out(chalk.bold(`  🗑️  Deleting branch "${name}"...`));
                await branchService.deleteBranch(name, { force: rawArgs.includes("--force") });
                out(chalk.green(`  ✓ Branch "${name}" deleted.`));
                out("");
                break;
            }

            case "info": {
                const name = branchNameIn(rawArgs.slice(2));
                if (!name) {
                    outError(chalk.red("✗ Branch name is required."));
                    out(chalk.gray("  Usage: cora db branch info <name>"));
                    process.exit(1);
                }
                const info = await branchService.hasBranchRegistry() ? await branchService.getBranchInfo(name) : undefined;
                out("");
                if (!info) {
                    // Exit 1, like `delete` on a branch that is not there.
                    // These two answered the same question — "is there a branch
                    // called this?" — and disagreed about how to say no: delete
                    // failed, info printed `✗ Branch "x" not found.` and exited
                    // 0. Anything reading the status saw success, so
                    // `cora db branch info "$b" && deploy_against "$b"` ran
                    // the deploy against a branch that does not exist.
                    outError(chalk.red(`  ✗ Branch "${name}" not found.`));
                    out("");
                    process.exit(1);
                } else {
                    out(chalk.bold(`  🌿 Branch: ${info.name}`));
                    out(chalk.gray(`    Database: rb_${info.name}`));
                    out(chalk.gray(`    Parent:   ${info.parentDatabase}`));
                    out(chalk.gray(`    Created:  ${info.createdAt.toISOString()}`));
                    if (info.sizeBytes != null) {
                        out(chalk.gray(`    Size:     ${formatBytes(info.sizeBytes)}`));
                    }
                }
                out("");
                break;
            }

            case "diff": {
                const name = branchNameIn(rawArgs.slice(2));
                if (!name || name.startsWith("-")) {
                    outError(chalk.red("✗ Branch name is required."));
                    out(chalk.gray("  Usage: cora db branch diff <name> [--json] [--sample-limit <n>]"));
                    process.exit(1);
                }
                const parsed = arg(BRANCH_FLAGS, { argv: rawArgs.slice(3), permissive: true });
                const { diffDatabaseBranch } = await import("./branching/branch-diff");
                const { branchDiffReport } = await import("./branching/branch-diff-report");
                const admin = branchAdmin();
                let diff: BranchDiff;
                try {
                    diff = await diffDatabaseBranch(admin, name, { sampleLimit: parsed["--sample-limit"] });
                } catch (error: unknown) {
                    outError(chalk.red(`  ✗ ${error instanceof Error ? error.message : String(error)}`));
                    process.exit(1);
                }
                if (parsed["--json"] === true) {
                    out(JSON.stringify(diff, null, 2));
                } else {
                    out("");
                    for (const line of branchDiffReport(diff)) out(`  ${line}`);
                    out("");
                }
                break;
            }

            case "merge": {
                // Land a branch's rows on the database it was made from: the
                // diff is computed and shown first, and the merge names that
                // diff's fingerprint, so it writes exactly what was reviewed or
                // nothing — a target that moved since is refused, not merged.
                // Schema and policy changes are never merged (`db push` and
                // migrations carry those); the result says how many there were.
                const name = branchNameIn(rawArgs.slice(2));
                if (!name || name.startsWith("-")) {
                    outError(chalk.red("✗ Branch name is required."));
                    out(chalk.gray("  Usage: cora db branch merge <name> [--on-conflict abort|branch|target] [--skip-blocked] [--yes]"));
                    process.exit(1);
                }
                const parsed = arg(BRANCH_FLAGS, { argv: rawArgs.slice(3), permissive: true });
                const onConflict = parsed["--on-conflict"] ?? "abort";
                if (onConflict !== "abort" && onConflict !== "branch" && onConflict !== "target") {
                    outError(chalk.red(`  ✗ --on-conflict takes abort, branch or target (got "${onConflict}").`));
                    process.exit(1);
                }
                const { diffDatabaseBranch, mergeDatabaseBranch } = await import("./branching/branch-diff");
                const { branchDiffReport } = await import("./branching/branch-diff-report");
                const admin = branchAdmin();
                let diff: BranchDiff;
                try {
                    diff = await diffDatabaseBranch(admin, name, { sampleLimit: parsed["--sample-limit"] });
                } catch (error: unknown) {
                    outError(chalk.red(`  ✗ ${error instanceof Error ? error.message : String(error)}`));
                    process.exit(1);
                }
                out("");
                for (const line of branchDiffReport(diff)) out(`  ${line}`);
                out("");
                if (parsed["--yes"] !== true) {
                    if (!process.stdin.isTTY) {
                        outError(chalk.red(`  ✗ Branch "${name}" was not merged: there is no terminal to confirm on.`));
                        outError(chalk.gray("    Read the diff above, then re-run with --yes to merge it."));
                        process.exit(1);
                    }
                    if (!(await promptConfirm(`  Merge these rows from "${name}" into ${diff.targetDatabase}? (y/N) `))) {
                        out(chalk.gray("  Nothing was merged."));
                        out("");
                        break;
                    }
                }
                let result: BranchMergeResult;
                try {
                    result = await mergeDatabaseBranch(admin, name, {
                        expectedFingerprint: diff.fingerprint,
                        onConflict,
                        skipBlocked: parsed["--skip-blocked"] === true,
                        ...(parsed["--sample-limit"] !== undefined ? { maxRowsPerTable: parsed["--sample-limit"] } : {})
                    });
                } catch (error: unknown) {
                    outError(chalk.red(`  ✗ ${error instanceof Error ? error.message : String(error)}`));
                    process.exit(1);
                }
                if (parsed["--json"] === true) {
                    out(JSON.stringify(result, null, 2));
                    break;
                }
                for (const table of result.tables) {
                    out(`  ${chalk.green("✓")} ${table.schema}.${table.table}  ${chalk.gray(`+${table.inserted} ~${table.updated} -${table.deleted}`)}`);
                }
                for (const skipped of result.skipped) {
                    out(`  ${chalk.yellow("○")} ${skipped.schema}.${skipped.table}  ${chalk.gray(`not merged: ${typeof skipped.reason === "string" ? skipped.reason : JSON.stringify(skipped.reason)}`)}`);
                }
                if (result.conflictsKept > 0) out(chalk.gray(`  ${result.conflictsKept} row(s) both sides changed kept the target's version.`));
                if (result.schemaChangesNotMerged > 0) {
                    out(chalk.yellow(`  ${result.schemaChangesNotMerged} schema or policy change(s) on the branch were not merged: apply them with migrations.`));
                }
                for (const warning of result.warnings) out(chalk.yellow(`  ⚠ ${warning}`));
                out(chalk.green(`  ✓ Merged "${name}" into ${result.targetDatabase}.`));
                out("");
                break;
            }

            case "prune": {
                const parsed = arg(BRANCH_FLAGS, { argv: rawArgs.slice(3), permissive: true });
                const olderThanRaw = parsed["--older-than"] ?? null;
                const olderThanDays = olderThanRaw == null ? null : parseOlderThan(olderThanRaw);
                if (olderThanRaw != null && olderThanDays == null) {
                    outError(chalk.red(`  ✗ --older-than "${olderThanRaw}" is not a duration.`));
                    out(chalk.gray("    Use a number of days (14), or 14d / 2w."));
                    process.exit(1);
                }

                const includeDevDiff = parsed["--include-dev-diff"] === true;
                const { rows, databases } = await branchService.pruneCandidates();
                const plan = planPrune({ rows, databases, branchPrefix: "rb_" }, {
                    olderThanDays,
                    activeDatabase: process.env[ACTIVE_BRANCH_DATABASE_ENV]?.trim() || null
                });
                // Kept as `delete` keeps it, and said, whichever way the plan goes.
                const keptActive = (): void => {
                    if (!plan.active) return;
                    out(`  ${chalk.gray("○")} ${chalk.bold(plan.active.name)} ${chalk.gray("— this checkout is switched to it, so it is kept")}`);
                    out(chalk.gray(`    To prune it, leave it first: ${chalk.cyan("cora db branch switch --off")}`));
                };

                out("");
                if (planIsEmpty(plan, includeDevDiff)) {
                    keptActive();
                    out(chalk.gray("  Nothing to prune."));
                    if (!olderThanDays && rows.length > 0) {
                        out(chalk.gray(`  ${rows.length} branch(es) are healthy — --older-than 14 also removes old ones.`));
                    }
                    if (!includeDevDiff && plan.devDiff.length > 0) {
                        out(chalk.gray(`  ${plan.devDiff.length} Atlas scratch database(s) left over from db push;`));
                        out(chalk.gray("  --include-dev-diff removes those too."));
                    }
                    out("");
                    break;
                }

                out(chalk.bold("  🧹 Prune plan"));
                out("");
                for (const row of plan.staleRows) {
                    out(`  ${chalk.yellow("○")} ${chalk.bold(row.name)} ${chalk.gray("— registered, but its database is gone; the entry will be removed")}`);
                }
                for (const dbName of plan.orphanDatabases) {
                    out(`  ${chalk.yellow("○")} ${chalk.bold(dbName)} ${chalk.gray("— a branch database with no entry; the database will be dropped")}`);
                }
                for (const { branch, ageDays } of plan.expired) {
                    out(`  ${chalk.red("●")} ${chalk.bold(branch.name)} ${chalk.gray(`— ${ageDays} days old; branch and database will be dropped`)}`);
                }
                keptActive();
                if (includeDevDiff) {
                    for (const dbName of plan.devDiff) {
                        out(`  ${chalk.red("●")} ${chalk.bold(dbName)} ${chalk.gray("— Atlas scratch database; will be dropped")}`);
                    }
                } else if (plan.devDiff.length > 0) {
                    out(chalk.gray(`  (${plan.devDiff.length} Atlas scratch database(s) not listed — --include-dev-diff)`));
                }
                out("");

                if (parsed["--yes"] !== true) {
                    // Without a terminal nobody can answer, and "Nothing was
                    // changed." with exit 0 read as a prune that found nothing
                    // to do. Refused, as `db reset` and `db pull` refuse.
                    if (!process.stdin.isTTY) {
                        outError(chalk.red("  ✗ Nothing was pruned: there is no terminal to confirm on."));
                        outError(chalk.gray("    Re-run with --yes to remove what is listed above."));
                        outError("");
                        process.exit(1);
                    }
                    // Dropping a database is not undoable and a branch may be
                    // the only copy of an afternoon's work.
                    const confirmed = await promptConfirm("  Remove these? (y/N) ");
                    if (!confirmed) {
                        out(chalk.gray("  Nothing was changed."));
                        out("");
                        break;
                    }
                }

                let removed = 0;
                for (const row of plan.staleRows) {
                    await branchService.forgetBranchRow(row.name);
                    removed += 1;
                }
                for (const dbName of plan.orphanDatabases) {
                    await branchService.dropDatabase(dbName);
                    removed += 1;
                }
                for (const { branch } of plan.expired) {
                    await branchService.deleteBranch(branch.name);
                    removed += 1;
                }
                if (includeDevDiff) {
                    for (const dbName of plan.devDiff) {
                        await branchService.dropDatabase(dbName);
                        removed += 1;
                    }
                }

                out(chalk.green(`  ✓ Pruned ${removed} item(s).`));
                out("");
                break;
            }

            default:
                outError(chalk.red(`Unknown branch action: "${branchAction}".`));
                printBranchHelp();
                process.exit(1);
        }
    } finally {
        await poolManager.shutdown();
        await pool.end();
    }
}

function printBranchHelp() {
    out(`
${chalk.bold("cora db branch")} — Database branching commands

${chalk.green.bold("Usage")}
  cora db branch ${chalk.blue("<command>")} [options]

${chalk.green.bold("Commands")}
  ${chalk.blue.bold("create")} <name> [--from <source>]   Create a new branch
  ${chalk.blue.bold("list")}                              List all branches
  ${chalk.blue.bold("switch")} [<name>|--off]             Point this checkout at a branch
  ${chalk.blue.bold("delete")} <name>                     Delete a branch
  ${chalk.blue.bold("info")} <name>                       Show branch details
  ${chalk.blue.bold("diff")} <name> [--json]              What the branch changed: schema, policies, rows
  ${chalk.blue.bold("merge")} <name>                      Write the branch's row changes onto its parent, after the diff
  ${chalk.blue.bold("prune")} [--older-than <14|14d|2w>]  Remove branches nothing is using

${chalk.green.bold("Why prune")}
  Every branch is a full-size copy — CREATE DATABASE ... TEMPLATE duplicates the
  files on disk, so five branches of a 100GB database cost 500GB. Prune also
  finds the two ways branches drift: an entry whose database was dropped
  outside Corabase, and a branch database whose entry never got written.

${chalk.green.bold("Options")}
  ${chalk.blue.bold("--force")}                           Disconnect other sessions first.
                                    Postgres refuses to copy or drop a database
                                    anything else is connected to — usually your
                                    own \`cora dev\`.
  ${chalk.blue.bold("--json")}                            diff: print the whole diff as JSON, with up
                                    to --sample-limit rows a table (default 100).
  ${chalk.blue.bold("--include-dev-diff")}                Also prune the Atlas scratch databases
                                    \`db push\` leaves behind.
  ${chalk.blue.bold("--on-conflict")} <abort|branch|target> merge: a row both sides changed — write nothing
                                    (abort, the default), take the branch's, or keep the parent's.
  ${chalk.blue.bold("--skip-blocked")}                    merge: merge the tables that can be, skip the rest.
  ${chalk.blue.bold("--sample-limit")} <n>                diff/merge: rows compared per table (default 100).
  ${chalk.blue.bold("--yes, -y")}                         Skip delete's, merge's and prune's prompt. Dropping
                                    a branch is not undoable, so this is the flag
                                    a CI job passes and a person usually should not.

${chalk.green.bold("Examples")}
  ${chalk.gray("# Create a branch and work on it")}
  cora db branch create feature_auth
  cora db branch switch feature_auth

  ${chalk.gray("# Create a branch from a specific source")}
  cora db branch create staging --from production

  ${chalk.gray("# Remove branches older than two weeks, and anything orphaned")}
  cora db branch prune --older-than 2w

  ${chalk.gray("# List all branches")}
  cora db branch list

  ${chalk.gray("# Delete a branch")}
  cora db branch delete feature_auth
`);
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** A branch's age, for "…created 6d ago". */
function timeAgo(date: Date): string {
    // No horizon: a branch created a year ago should still report an age here,
    // rather than fall back to a bare date in a one-line list entry.
    return formatRelativeTime(date, { maxMs: Number.POSITIVE_INFINITY }) ?? "unknown";
}



/**
 * Whether DATABASE_URL is the managed development database (PGlite), as the
 * CLI resolved it and says in `CORABASE_DEV_DATABASE_KIND`.
 */
function managedDatabase(): boolean {
    return process.env.CORABASE_DEV_DATABASE_KIND === "managed";
}

/**
 * The Atlas scratch database this process created, dropped once the db
 * command that needed it succeeds — see `ScratchDatabase`.
 *
 * When it cannot be created, `cora` — which spawned this process and said it
 * answers — is asked for a throwaway empty database instead (see
 * `atlas-dev-database-request.ts`).
 */
const scratchDatabase = new ScratchDatabase({
    create: createDevDatabase,
    drop: dropDevDatabase,
    fallback: async (error, devDatabaseUrl) => {
        const answer = await requestAtlasDevDatabase();
        if (!answer) return undefined;
        if ("error" in answer) throw new Error(answer.error);
        const reason = error instanceof Error ? error.message : String(error);
        out(chalk.gray(`  Could not create "${databaseNameIn(devDatabaseUrl)}" (${reason}): planning against a throwaway local database instead.`));
        return answer.url;
    }
});

/** The database a connection string names, for a message; never its credentials. */
function databaseNameIn(url: string): string {
    try {
        return decodeURIComponent(new URL(url).pathname.slice(1));
    } catch {
        return "<db>_dev_diff";
    }
}

/** The role a connection string logs in as, for the SQL an admin can paste; undefined when it names none. */
function roleIn(url: string): string | undefined {
    try {
        return decodeURIComponent(new URL(url).username) || undefined;
    } catch {
        return undefined;
    }
}

async function runAtlas(
    domain: "schema" | "migrate",
    args: string[],
    schemaDir?: string,
    opts: {
        captureStdout?: boolean;
        /**
         * Throw instead of exiting once the failure has been explained, so a
         * caller with something to put back — the generated columns a push
         * dropped out of Atlas's way — gets to do it. The error is marked
         * `alreadyReported`: everything worth saying is on stderr already.
         */
        throwOnFailure?: boolean;
        /**
         * Show the apply's report without the plan Atlas prints before it —
         * see `schema/atlas-apply-report.ts`. For the apply a push has already
         * planned, which otherwise shows each statement twice.
         */
        omitPlanEcho?: boolean;
    } = {}
): Promise<string> {
    const atlasBin = resolveLocalBin("atlas");
    if (!atlasBin) {
        // Two very different causes, and the advice for one is a loop for the
        // other — see `diagnoseMissingBin`. This used to say "Install it with:
        // pnpm add -D @ariga/atlas" unconditionally, which is the exact command
        // that produces the far more common of the two states.
        outError(chalk.red("\n✗ The atlas binary is missing, so the schema cannot be applied.\n"));

        // On Windows every remedy below is a loop: the npm package has no
        // Windows build, so no install or allowlist ever produces the binary.
        if (process.platform === "win32") {
            for (const line of describeAtlasWindowsInstall()) outError(line);
            outError("");
            process.exit(1);
        }

        // Every remedy below is package-manager specific, and this used to print
        // pnpm's unconditionally. npm 12 blocks a dependency's install scripts
        // the same way pnpm 10 does, so an npm reader was handed `pnpm
        // approve-builds` and a `"pnpm"` package.json key — correct advice, for
        // somebody else. Read the lockfile and answer the reader in front of us.
        const manager = detectProjectPackageManager();

        const diagnosis = diagnoseMissingBin("@ariga/atlas");

        if (diagnosis === "bin-link-missing") {
            // The binary IS on disk; only the `node_modules/.bin` shim that
            // points at it is not. pnpm produces this when it writes the link
            // before the script that creates the target ("Failed to create bin
            // … ENOENT"), and so does a tree copied without its symlinks.
            // Sending this reader to `approve-builds` does nothing: nothing is
            // blocked.
            outError(chalk.yellow("  @ariga/atlas and its binary are both on disk — only the\n"
                + "  node_modules/.bin/atlas link that puts it on PATH is missing.\n"));
            outError(chalk.gray(
                "  Usually a half-written install: the link is created before the script that\n"
                + "  downloads the target, so an interrupted or copied tree keeps the binary and\n"
                + "  loses the shim.\n"
            ));
            outError("  Fix it with:\n");
            outError(chalk.bold(`    ${describeReinstallCommand(manager)}\n`));
        } else if (diagnosis === "build-script-blocked") {
            outError(chalk.yellow("  @ariga/atlas IS installed — only its binary is missing.\n"));
            outError(chalk.gray(
                "  It downloads that binary in a `preinstall` script, and pnpm 10+ and npm 12+\n" +
                "  do not run a dependency's scripts unless you allow it. The install still\n" +
                "  exits 0, so the only sign is a line several screens up: pnpm's\n" +
                "  `Ignored build scripts: @ariga/atlas`, or npm's `install scripts blocked`.\n"
            ));
            outError("  Fix it with either:\n");
            for (const line of describeBuildScriptRemedy("@ariga/atlas", manager)) {
                outError(line ? chalk.bold(line) : "");
            }
            outError("");
        } else {
            outError(chalk.gray("  It is not installed in this project.\n"));
            const member = workspaceMemberDir();
            outError(member === null ? "  Install it with:\n" : "  Install it with (from the project root):\n");
            outError(chalk.bold(`    ${describeDevAddCommand("@ariga/atlas", manager, member)}\n`));
            outError(chalk.gray(
                "  If the install then reports blocked or ignored build scripts, allow them too —\n" +
                "  the package carries a `preinstall` script that fetches the binary.\n"
            ));
        }
        process.exit(1);
    }

    const env = { ...process.env as Record<string, string> };
    try {
        const dotenv = await import("dotenv");
        const envPaths = [
            process.env.DOTENV_CONFIG_PATH,
            path.resolve(process.cwd(), ".env"),
            path.resolve(process.cwd(), "../.env"),
            path.resolve(process.cwd(), "../../.env")
        ].filter(Boolean) as string[];

        for (const p of envPaths) {
            if (fs.existsSync(p)) {
                const parsed = dotenv.config({ path: p, quiet: true });
                if (parsed.parsed) {
                    for (const [key, val] of Object.entries(parsed.parsed)) {
                        if (env[key] === undefined) {
                            env[key] = val;
                        }
                    }
                    break;
                }
            }
        }
    } catch {
        // ignore
    }

    // The database this command acts on (`withDatabaseTarget`), or
    // DATABASE_URL outside one.
    const target = scopedDatabaseTarget();
    const databaseUrl = target ? target.url : env.DATABASE_URL;
    if (!databaseUrl) {
        outError(chalk.red(`✗ ${target?.urlSource ?? "DATABASE_URL"} is not set. Make sure your .env file is configured.`));
        process.exit(1);
    }

    // Pre-flight: verify the database is reachable before running Atlas.
    // This catches ECONNREFUSED / auth failures with a friendly banner
    // instead of letting Atlas surface a raw error.
    await checkDatabaseConnectivity(databaseUrl);

    let devDatabase: { url: string; named: boolean };
    try {
        devDatabase = atlasDevDatabaseUrl(databaseUrl, env);
    } catch (err) {
        outError(chalk.red(`✗ ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
    }
    let devDatabaseUrl = devDatabase.url;
    // Only for the calls that plan against it: `migrate apply`, `hash` and
    // `status` never read `--dev-url`, so `db migrate` makes no scratch copy.
    // A database `CORABASE_ATLAS_DEV_URL` names is someone else's: not made here.
    if (takesDevUrl(domain, args) && !devDatabase.named) {
        try {
            devDatabaseUrl = await scratchDatabase.ensure(databaseUrl, devDatabaseUrl);
        } catch (err) {
            if (!(err instanceof DevDatabaseUnavailable)) throw err;
            // Stopped here, on the cause: Atlas would go on to fail with
            // `database "…_dev_diff" does not exist (3D000)`.
            outError(describeDevDatabaseFailure(err.cause, databaseNameIn(err.devDatabaseUrl), roleIn(databaseUrl), err.fallbackError));
            throw new CommandStopped("No empty database to plan against.");
        }
    }

    // Atlas speaks libpq, which rejects the `sslmode=no-verify` that
    // node-postgres accepts, and defaults to `require` where node-postgres
    // asks for no SSL — see `forAtlas`. Rewritten only for the argv, so
    // everything above still connects with the URL as configured.
    const atlasUrl = forAtlas(databaseUrl);
    const atlasDevUrl = forAtlas(devDatabaseUrl);

    // Everything Atlas must keep its hands off, in one list.
    //
    // Gathered only for the invocations that accept the flag — which is
    // `schema apply` and nothing else. `atlas migrate diff` and `migrate apply`
    // both reject `--exclude` outright with `unknown flag`, and passing it there
    // took `cora db generate` and `cora db migrate` down for every project
    // declaring a `search` block; the diff keeps the same objects out of the
    // migration afterwards instead, with `stripCarvedOutStatements`. See
    // `acceptsExcludeFlag`.
    const excludes: string[] = [];
    if (schemaDir && acceptsExcludeFlag(domain, args)) {
        // Search and vector objects are Corabase's, not Atlas's: the desired state
        // does not carry them, so an apply left to itself would drop them.
        excludes.push(...await getSearchExcludes(schemaDir));
        excludes.push(...await getVectorExcludes(schemaDir));
        excludes.push(...await getTriggerExcludes(schemaDir));

        // Fail CLOSED: the exclude list is the only thing shielding
        // non-collection tables from the auto-approved apply. If we can't
        // introspect the database to build it, abort rather than proceed with
        // a partial list that would let Atlas drop unmanaged tables.
        try {
            excludes.push(...await getTableExcludes(databaseUrl, schemaDir));
        } catch (err) {
            if (err instanceof ExcludeIntrospectionError) {
                outError(chalk.red("\n✗ Aborting push: could not determine which tables to protect."));
                outError(chalk.gray(`  ${err.message}`));
                outError(chalk.gray("  Refusing to apply — a partial exclude list could drop tables Corabase does not manage."));
                const hint = diagnoseDbError(err.cause ?? err, databaseUrl);
                if (hint) outError(hint);
                throw new CommandStopped("Could not determine which tables to protect.");
            }
            throw err;
        }

        // And the indexes on those tables that Corabase did not create. Same
        // fail-closed contract as the table list above, for the same reason: a
        // partial answer here silently drops somebody's index.
        try {
            excludes.push(...await getForeignIndexExcludes(databaseUrl, schemaDir));
        } catch (err) {
            if (err instanceof ExcludeIntrospectionError) {
                outError(chalk.red("\n✗ Aborting push: could not determine which indexes to protect."));
                outError(chalk.gray(`  ${err.message}`));
                outError(chalk.gray("  Refusing to apply — a partial exclude list could drop an index Corabase does not manage."));
                const hint = diagnoseDbError(err.cause ?? err, databaseUrl);
                if (hint) outError(hint);
                throw new CommandStopped("Could not determine which indexes to protect.");
            }
            throw err;
        }

        // And the CHECK and EXCLUDE constraints, which a collection cannot
        // declare: left out of the plan, Atlas drops every one of them in the
        // first push after `schema introspect`. Same fail-closed contract.
        try {
            const desiredSqlFile = path.join(generatedSqlDir(), "schema.sql");
            const desiredSql = fs.existsSync(desiredSqlFile) ? fs.readFileSync(desiredSqlFile, "utf-8") : "";
            excludes.push(...await getUndeclaredConstraintExcludes(databaseUrl, desiredSql));
        } catch (err) {
            if (err instanceof ExcludeIntrospectionError) {
                outError(chalk.red("\n✗ Aborting push: could not determine which constraints to protect."));
                outError(chalk.gray(`  ${err.message}`));
                outError(chalk.gray("  Refusing to apply — a partial exclude list could drop a CHECK or EXCLUDE constraint the database enforces."));
                const hint = diagnoseDbError(err.cause ?? err, databaseUrl);
                if (hint) outError(hint);
                throw new CommandStopped("Could not determine which constraints to protect.");
            }
            throw err;
        }
    }

    const atlasArgs = buildAtlasArgs({
        domain, args, url: atlasUrl, devUrl: atlasDevUrl, excludes, singleSession: managedDatabase()
    });

    // The managed database is one session every connection shares, so the
    // `search_path` Atlas gives the connection it creates its revisions table
    // on is never applied, and the table lands in `public` while Atlas reads it
    // from `corabase`. Made here, qualified, Atlas finds it where it looks — see
    // `schema/atlas-revisions.ts`.
    if (managedDatabase() && readsRevisions(domain, args)) await ensureAtlasRevisionsTable(databaseUrl);

    // On the managed database a connection is the scarce thing. PGlite is one
    // session behind a socket server that accepts only a few, a running
    // `cora dev` holds some of them, and `schema apply` and `migrate apply`
    // open two each. The one over the limit is closed unanswered, and Atlas
    // says only `Error: EOF`. So the connection this process keeps between
    // steps is let go while Atlas runs; the next step opens another, which
    // locally costs milliseconds.
    if (managedDatabase()) await closeAppClients();

    // Stream stdout live but tee stderr so we can inspect Atlas's error text
    // for known, actionable failure modes (e.g. a dependency-drop that leaves
    // the schema half-applied) after the process exits. When capturing (used
    // for the destructive-change dry-run), pipe stdout and collect it instead.
    const subprocess = execa(atlasBin, atlasArgs, {
        cwd: process.cwd(),
        stdout: opts.captureStdout || opts.omitPlanEcho ? "pipe" : "inherit",
        stderr: "pipe",
        env
    });
    let stdoutText = "";
    if (opts.captureStdout) {
        subprocess.stdout?.on("data", (chunk: Buffer) => {
            stdoutText += chunk.toString();
        });
    } else if (opts.omitPlanEcho) {
        const report = createApplyReportFilter();
        subprocess.stdout?.on("data", (chunk: Buffer) => process.stdout.write(report.push(chunk.toString())));
        subprocess.stdout?.on("end", () => process.stdout.write(report.flush()));
    }
    let stderrText = "";
    subprocess.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        stderrText += text;
        // Atlas has the URLs on its command line, and an error such as a URL
        // it cannot parse quotes one back, password and all.
        process.stderr.write(redactConnectionPasswords(text));
    });
    try {
        await subprocess;
    } catch {
        // What Atlas was planning against is the one thing worth reading after
        // its own failure, so the scratch database outlives this command —
        // unless Atlas never got as far as planning, when it holds nothing.
        await scratchDatabase.afterAtlasFailure(stderrText);
        outError(chalk.red(`\n✗ atlas ${domain} ${args.join(" ")} failed.\n`));
        // Surface actionable recovery guidance for recognized failures. The
        // Atlas-shaped ones first: they read the invocation as well as the
        // text, so they can tell `migrate apply` hitting an already-provisioned
        // database (which wants a baseline) from `schema apply` hitting a real
        // conflict. `diagnoseDbError` is the connection-level fallback, shared
        // with the boot path.
        const atlasHint = await diagnoseAtlasFailure({
            domain,
            args,
            stderr: stderrText,
            databaseUrl,
            latestMigrationVersion: latestMigrationVersion(),
            managedDatabase: managedDatabase()
        });
        const hint = atlasHint ?? diagnoseDbError({ message: stderrText }, databaseUrl);
        if (hint) {
            outError(hint);
        }
        if (opts.throwOnFailure) {
            throw Object.assign(new Error(`atlas ${domain} ${args.join(" ")} failed`), { alreadyReported: true });
        }
        process.exit(1);
    }
    // Atlas prints the plan to stdout, but fall back to stderr so the
    // destructive-change detector never misses a plan on a version/build that
    // routes it differently.
    if (opts.captureStdout) {
        return stdoutText.trim().length > 0 ? stdoutText : stderrText;
    }
    return "";
}

async function generatePostgresDdlCommand(
    rawArgs: string[],
    options: { retireLegacyCopies?: boolean } = {}
): Promise<void> {
    const argsList = arg(
        {
            "--schema-dir": String,
            "--output": String,
            "-o": "--output"
        },
        {
            argv: rawArgs.slice(2),
            permissive: true
        }
    );

    const inProcess = generatesInProcess();
    const ddl = inProcess ? undefined : resolveChildScript("generate-postgres-ddl");
    if (ddl && !ddl.ok) {
        outError(chalk.red(childScriptError("DDL generator", ddl.reason)));
        process.exit(1);
    }

    const schemaDir = argsList["--schema-dir"] || DEFAULT_SCHEMA_DIR;
    const outputPath = argsList["--output"] || path.join(GENERATED_SQL_DIR, "schema.sql");

    // Only for the default location: an explicit `--output` is somebody's own
    // arrangement, and its directory is theirs to manage.
    if (!argsList["--output"]) {
        const retire = options.retireLegacyCopies !== false;
        const retired = prepareGeneratedSqlDir(process.cwd(), { retire });
        if (retired.length > 0 && !retire) {
            out(chalk.gray(
                `  The next \`cora db push\` or \`cora db generate\` removes the old copies an earlier ` +
                `release committed:\n    ${retired.join(", ")}`
            ));
        } else if (retired.length > 0) {
            out(chalk.gray(
                `  Generated SQL is written to ${GENERATED_SQL_DIR}/ now, which is not committed. ` +
                `Removed the old copies — commit the deletion:\n    ${retired.join(", ")}`
            ));
        }
    }

    // The database a `db` command acts on: its tables only. Passed by name
    // as well as through the scope, because the child process below does not
    // inherit the scope.
    const database = scopedDatabaseTarget()?.key;

    if (!ddl) {
        await generateInProcess("Postgres DDL generator", "Postgres DDL", async ({ writePostgresDdl }) => {
            await writePostgresDdl({
                schemaDir: path.resolve(process.cwd(), schemaDir),
                outputPath: path.resolve(process.cwd(), outputPath),
                database
            });
        });
        return;
    }

    const cmdParts = [
        ddl.bin,
        ...ddl.args,
        `--schema-dir=${schemaDir}`,
        `--output=${outputPath}`,
        ...(database ? [`--database=${database}`] : [])
    ];

    try {
        await execa(cmdParts[0], cmdParts.slice(1), {
            cwd: process.cwd(),
            stdio: "inherit",
            env: { ...process.env as Record<string, string> }
        });
    } catch (err: unknown) {
        // The generator runs with inherited stdio, so on a non-zero exit its
        // own message is already the last useful thing on the terminal and
        // execa's wrapper ("Command failed with exit code 1: …/tsx …") would
        // bury it. Repeat it only when the child never got as far as speaking.
        if (typeof (err as { exitCode?: number }).exitCode === "number") {
            outError(chalk.red("✗ Postgres DDL generation failed — nothing was applied."));
        } else {
            outError(chalk.red(`✗ Failed to run Postgres DDL generator: ${err instanceof Error ? err.message : String(err)}`));
        }
        process.exit(1);
    }
}

/**
 * `schema stale [--fix]` — is the generated Drizzle schema older than the rule
 * that derives its foreign-key names?
 *
 * This exists for one upgrade path and is worth the command. 0.13 derives
 * `category_id` where 0.12 derived `categorie_id`; boot-ensure renames the
 * database column to match, and the project's checked-in
 * `backend/src/schema.generated.ts` is then wrong in a way nothing the developer
 * did would explain. Relation validation refuses to boot on it, permanently,
 * because the rename has already been applied and will not run again.
 *
 * `cora dev` calls this with `--fix` before starting the backend, so the
 * upgrade behaves the way the release note says it does: the column moves and the
 * project keeps working. Without `--fix` it reports and exits non-zero, which is
 * what a build or a CI step wants.
 */
async function schemaStaleCommand(rawArgs: string[]): Promise<void> {
    const argsList = arg(
        {
            "--schema-dir": String,
            "--output": String,
            "--fix": Boolean,
            "-o": "--output",
            // Both spellings, on every command that writes a file. See
            // `OUTPUT_FLAG_ALIASES` in cli-flags.ts.
            "--out": "--output"
        },
        { argv: rawArgs.slice(2), permissive: true }
    );

    const schemaDir = argsList["--schema-dir"] || DEFAULT_SCHEMA_DIR;
    const outputPath = argsList["--output"] || path.join("src", "schema.generated.ts");
    const schemaFile = path.resolve(process.cwd(), outputPath);

    const fix = Boolean(argsList["--fix"]);
    const generatedExists = fs.existsSync(schemaFile);

    const { loadTables } = await import("./schema/load-tables");
    const { findLegacyForeignKeyNames, compareGeneratedDeclarations, staleVerdict } =
        await import("./schema/generated-schema-staleness");
    const { generateSchema } = await import("./schema/generate-drizzle-schema-logic");

    let stale: ReturnType<typeof findLegacyForeignKeyNames> = [];
    let differences: ReturnType<typeof compareGeneratedDeclarations> = [];
    let unreadable: string | undefined;
    if (generatedExists) {
        try {
            const tables = await loadTables(schemaDir);
            const onDisk = fs.readFileSync(schemaFile, "utf8");
            stale = findLegacyForeignKeyNames(onDisk, tables.map(table => table.descriptor));
            // The check the command's own summary promises, and the one it did
            // not make: render what these tables generate and compare it,
            // declaration by declaration, with the file on disk. Without this
            // the verdict rested entirely on `findLegacyForeignKeyNames`, which
            // looks for one historical naming defect — so a file the generator
            // visibly rewrites was reported as a match.
            if (tables.length > 0) {
                differences = compareGeneratedDeclarations(generateSchema(tables), onDisk);
            }
        } catch (err) {
            // Best-effort by design: a schema directory that will not load
            // is a real error, but it is one the boot reports far better than
            // this does. Said out loud all the same — this command used to exit
            // 0 in silence here, which is indistinguishable from a clean run.
            unreadable = err instanceof Error ? err.message : String(err);
            // Imported here, not at the top: the server is a 1.2 MB bundle plus
            // hono, drizzle and zod, and every driver command — `db push`, the
            // two runs in each `cora dev` start — paid ~0.4 s under tsx to
            // load it before parsing its argv, for this one debug line.
            const { logger } = await import("@corabase/server");
            logger.debug(`schema stale: skipped (${unreadable})`);
        }
    }

    // The decision lives in `generated-schema-staleness.ts` so it can be tested:
    // this file uses `import.meta`, which the driver's jest suite cannot load,
    // and three of this command's four paths were silent because of it.
    const verdict = staleVerdict({ outputPath, generatedExists, stale, differences, unreadable, fix });

    for (const line of verdict.lines) {
        if (!line) out("");
        else if (line.includes("⚠️")) outWarn(chalk.yellow(line));
        else if (verdict.exitCode !== 0) outError(chalk.red(line));
        else if (line.includes("✓")) out(chalk.green(line));
        else out(chalk.gray(line));
    }

    if (verdict.exitCode !== 0) process.exit(verdict.exitCode);
    if (!verdict.regenerate) return;

    await schemaCommand("generate", ["schema", "generate", `--schema-dir=${schemaDir}`, `--output=${outputPath}`]);
}

async function schemaCommand(
    subcommand: string,
    rawArgs: string[],
    options: { nextStep?: boolean } = {}
): Promise<void> {
    // The same second line of defence `dbCommand` above carries, for the same
    // reason: this file is also its own CLI, spawned directly by
    // `resolvePluginCliScript` and executable on its own. Nothing here had a
    // `--help` case, so `schema generate --help` regenerated the schema and
    // `schema introspect --help` rewrote the collection files — a flag whose
    // entire job is to print text, overwriting authored source.
    //
    // Guarded by a real subcommand: the internal callers below re-enter this
    // function with a synthesised argv, and none of them can carry `--help`.
    if (subcommand && (rawArgs.includes("--help") || rawArgs.includes("-h"))) {
        out("");
        out(chalk.bold(`  cora schema ${subcommand}`));
        out(chalk.gray("  Run `cora schema --help` for the full page — this is the driver's own entry point."));
        out("");
        return;
    }

    if (subcommand === "stale") {
        await schemaStaleCommand(rawArgs);
        return;
    }

    if (subcommand === "generate") {
        const argsList = arg(
            {
                "--schema-dir": String,
                "--output": String,
                "--watch": Boolean,
                "-o": "--output",
                "--out": "--output",
                "-w": "--watch"
            },
            {
                argv: rawArgs.slice(2), // db generate ... or schema generate ...
                permissive: true
            }
        );

        const schemaDir = argsList["--schema-dir"] || DEFAULT_SCHEMA_DIR;
        const outputPath = argsList["--output"] || path.join("src", "schema.generated.ts");
        const watch = argsList["--watch"] || false;

        // One-shot generation runs here, in this process: see `generate-files.ts`.
        // `--watch` keeps its own process, which re-imports the tables on
        // every save — this process's module cache would not.
        if (!watch && generatesInProcess()) {
            out("");
            out(chalk.bold("  🔧 Corabase Schema Generator"));
            out("");
            await generateInProcess("schema generator", "Drizzle schema", async ({ writeDrizzleSchema }) => {
                await writeDrizzleSchema({
                    schemaDir: path.resolve(process.cwd(), schemaDir),
                    outputPath: path.resolve(process.cwd(), outputPath),
                    nextStep: options.nextStep
                });
            });
            return;
        }

        // Here we just invoke the local generate-drizzle-schema.ts since we are inside the postgresql-backend
        // If installed in node_modules, __cliDirname is node_modules/@corabase/server-postgres/dist or src.
        const generator = resolveChildScript("generate-drizzle-schema");
        if (!generator.ok) {
            outError(chalk.red(childScriptError("schema generator", generator.reason)));
            process.exit(1);
        }

        out("");
        out(chalk.bold("  🔧 Corabase Schema Generator"));
        out("");

        const cmdParts = [
            generator.bin,
            ...generator.args,
            `--schema-dir=${schemaDir}`,
            `--output=${outputPath}`
        ];
        if (watch) {
            cmdParts.push("--watch");
        }
        if (options.nextStep === false) {
            cmdParts.push("--no-next-step");
        }

        try {
            await execa(cmdParts[0], cmdParts.slice(1), {
                cwd: process.cwd(),
                stdio: "inherit",
                env: { ...process.env as Record<string, string> }
            });
        } catch (err: unknown) {
            // Same contract as the DDL generator above: a child that exited
            // non-zero has already printed the cause on inherited stdio.
            if (typeof (err as { exitCode?: number }).exitCode === "number") {
                outError(chalk.red("✗ Drizzle schema generation failed — nothing was applied."));
            } else {
                outError(chalk.red(`✗ Failed to run schema generator: ${err instanceof Error ? err.message : String(err)}`));
            }
            process.exit(1);
        }
    } else if (subcommand === "introspect") {
        const argsList = arg(
            {
                "--schema-dir": String,
                "--force": Boolean,
                "--schema": String,
                "--data-inference": Boolean,
                "--no-data-inference": Boolean,
                "--from": String,
                "--users": Boolean,
                "-f": "--force"
            },
            {
                argv: rawArgs.slice(2),
                permissive: true
            }
        );

        const introspect = resolveChildScript("introspect-db");
        if (!introspect.ok) {
            outError(chalk.red(childScriptError("introspection script", introspect.reason)));
            process.exit(1);
        }

        // Where the tables are written: `backend/schema` (the driver runs in
        // `backend/`), or the directory `--schema-dir` names.
        const schemaDir = argsList["--schema-dir"] || DEFAULT_SCHEMA_DIR;

        out("");
        out(chalk.bold("  🔍 Corabase Schema Introspector"));
        out("");

        const cmdParts = [
            introspect.bin,
            ...introspect.args,
            `--schema-dir=${schemaDir}`,
            ...(argsList["--force"] ? ["--force"] : []),
            ...(argsList["--schema"] ? [`--schema=${argsList["--schema"]}`] : []),
            // The introspector reads these itself; without one it asks.
            ...(argsList["--data-inference"] ? ["--data-inference"] : []),
            ...(argsList["--no-data-inference"] ? ["--no-data-inference"] : []),
            ...(argsList["--users"] ? ["--users"] : []),
            ...(argsList["--from"] ? [`--from=${argsList["--from"]}`] : [])
        ];

        try {
            await execa(cmdParts[0], cmdParts.slice(1), {
                cwd: process.cwd(),
                stdio: "inherit",
                env: { ...process.env as Record<string, string> }
            });
        } catch (err: unknown) {
            // A child that ran and exited non-zero already said why, through
            // the inherited stdio; repeating execa's "Command failed with exit
            // code 1: node --import …" under it only buried that. A child that
            // never started printed nothing, so that one is said here.
            const exitCode = typeof err === "object" && err !== null ? Reflect.get(err, "exitCode") : undefined;
            if (typeof exitCode !== "number") {
                outError(chalk.red(`✗ Failed to run schema introspector: ${err instanceof Error ? err.message : String(err)}`));
            }
            process.exit(1);
        }
    } else {
        outError(chalk.red("Unknown schema command."));
        process.exit(1);
    }
}

async function doctorPluginCommand(rawArgs: string[]): Promise<void> {
    const parsedArgs = arg(
        {
            "--schema-dir": String,
            "--schema": String,
            "--sdk": String,
            "--policies": Boolean,
            "--database": Boolean,
            "-s": "--schema",
            "-k": "--sdk"
        },
        {
            argv: rawArgs.slice(1), // skip "doctor"
            permissive: true
        }
    );

    const doctor = resolveChildScript("doctor-cli");
    if (!doctor.ok) {
        outError(chalk.red(childScriptError("doctor script", doctor.reason)));
        process.exit(1);
    }

    const schemaDir = parsedArgs["--schema-dir"] || DEFAULT_SCHEMA_DIR;
    const schemaPath = parsedArgs["--schema"] || path.join("src", "schema.generated.ts");
    const sdkPath = parsedArgs["--sdk"] || path.join("..", "generated", "sdk", "database.types.ts");

    const cmdParts = [
        doctor.bin,
        ...doctor.args,
        `--schema-dir=${schemaDir}`,
        `--schema=${schemaPath}`,
        `--sdk=${sdkPath}`,
        // Only the RLS checks: skips the schema/SDK diff, so it can run against
        // a deployed database as a CI gate.
        ...(parsedArgs["--policies"] ? ["--policies"] : []),
        // Only the database preflight: the request role(s) under the project's
        // `rls` settings, read from the catalogue.
        ...(parsedArgs["--database"] ? ["--database"] : [])
    ];

    try {
        await execa(cmdParts[0], cmdParts.slice(1), {
            cwd: process.cwd(),
            stdio: "inherit",
            env: { ...process.env as Record<string, string> }
        });
    } catch {
        process.exit(1);
    }
}


// Entry point when called directly. Two paths compared, not a URL with a
// path: see `isProcessEntry` — the template-string version never matched in a
// project whose path holds a space, and every driver command exited 0 unrun.
if (isProcessEntry(import.meta.url)) {
    // Drop node and script path
    runPluginCommand(process.argv.slice(2)).catch((error: unknown) => {
        reportCommandFailure(error);
        process.exit(1);
    });
}
