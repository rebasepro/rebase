/**
 * CLI handlers for `cora db backup`, `cora db restore`, and
 * `cora db backups list`. Kept out of the main `cli.ts` dispatcher so the
 * backup surface stays self-contained.
 */
import type arg from "arg";
import path from "path";
import fs from "fs";
import os from "os";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import chalk from "chalk";
// Aliased: `out` is already a local in two of the commands below (the `--out`
// backup destination).
import { out as print, outWarn, outError } from "../cli-output";
import { closestWord, parseCommandFlags } from "../cli-flags";
import { redactConnectionPasswords } from "../utils/connection-string";
import { promptConfirm } from "../cli-prompt";
import { checkDatabaseConnectivity } from "../cli-errors";
import type { StorageController } from "@corabase/server";
import {
    BackupDestination,
    type CorabaseSchemaMove,
    findCorabaseSchemaMove,
    globalsFileForDump,
    parseBackupDestination,
    parseDbNameFromUrl,
    resolveConnectionString,
    type TargetCorabaseSchemas,
    withCorabaseSchemaMove,
    withDatabaseName
} from "./pg-tools";
import {
    applyGlobals,
    BackupToolError,
    CleanRestoreFailed,
    createDump,
    discardPartialDump,
    ensureDatabaseExists,
    findCleanExtras,
    findRestoreConflicts,
    listBackups,
    preflight,
    readDumpObjects,
    restoreDump,
    restoreDumpReplacing,
    uploadBackup,
    validateDump
} from "./backup-service";
import { resolvePgBinary } from "./pg-binary";

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** A web stream's chunks, for piping into a file. */
async function* webChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
    const reader = stream.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            yield value;
        }
    } finally {
        reader.releaseLock();
    }
}

/**
 * The controller for an object-storage destination, or `null` for a local one.
 *
 * Built by `backupStorageFromEnv` from `@corabase/server` — the function the
 * Backups panel's routes use — so the CLI and the panel read a bucket the same
 * way. This file had its own copy, and the two had already drifted once
 * (`S3_FORCE_PATH_STYLE` read as `=== "true"`, so a MinIO backup addressed the
 * bucket as a host).
 *
 * Exported for its test.
 */
export async function resolveStorageForDestination(
    dest: BackupDestination,
    env: Record<string, string | undefined>
): Promise<StorageController | null> {
    if (dest.kind === "local") return null;
    const { backupStorageFromEnv } = await import("@corabase/server");
    try {
        return backupStorageFromEnv(dest, env);
    } catch (error) {
        throw new BackupToolError(
            error instanceof Error ? error.message : String(error),
            "Set the same S3_* variables your backend uses for storage."
        );
    }
}

/**
 * The directory `cora` was run from, which `cora` puts here for the driver.
 *
 * The driver runs in the project's `backend/`, so a relative path resolved
 * against its own working directory named a different place from the one the
 * user typed it in: `cora db backup --out ./backups` wrote to `<root>/backups`
 * (the CLI resolves explicit paths itself) while `cora db backups list`
 * looked in `<root>/backend/backups`. Spelled the same in
 * `packages/cli/src/commands/db.ts`.
 */
export const INVOCATION_CWD_ENV = "CORABASE_INVOCATION_CWD";

/** Where a relative path the user typed is relative to: where they ran `cora`. */
export function invocationDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
    const dir = env[INVOCATION_CWD_ENV]?.trim();
    return dir && path.isAbsolute(dir) ? dir : process.cwd();
}

/**
 * Where `db backup` writes and `db backups list` reads, by one rule.
 *
 * - `--out` is relative to where `cora` was run, like any path typed on a
 *   command line.
 * - `BACKUP_DESTINATION` is relative to the backend directory, because the
 *   server reads the same variable there: the Backups panel and the scheduled
 *   backup have to find what the CLI wrote.
 * - With neither, `./backups` where `cora` was run, as the help says.
 *
 * An `s3://` or `gs://` destination is returned as given.
 */
export function resolveBackupLocation(opts: {
    flag?: string;
    configured?: string;
    invocationDir: string;
    backendDir: string;
}): string {
    const flag = opts.flag?.trim();
    if (flag) return isRemoteDestination(flag) ? flag : path.resolve(opts.invocationDir, flag);
    const configured = opts.configured?.trim();
    if (configured) return isRemoteDestination(configured) ? configured : path.resolve(opts.backendDir, configured);
    return path.join(opts.invocationDir, "backups");
}

function isRemoteDestination(value: string): boolean {
    return parseBackupDestination(value).kind !== "local";
}

/** {@link resolveBackupLocation} for this process. */
function backupLocation(flag: string | undefined): string {
    return resolveBackupLocation({
        flag,
        configured: process.env.BACKUP_DESTINATION,
        invocationDir: invocationDir(),
        backendDir: process.cwd()
    });
}

function requireConnection(): string {
    const conn = resolveConnectionString(process.env);
    if (!conn) {
        outError(chalk.red("✗ DATABASE_URL is not set. Make sure your .env file is configured."));
        process.exit(1);
    }
    return conn;
}

// ─────────────────────────────────────────────────────────────────────────
// cora db backup
// ─────────────────────────────────────────────────────────────────────────
const BACKUP_FLAGS = {
    "--out": String,
    // The same alias `build` and `cloud env pull` carry. `--output` is the
    // canonical spelling in this CLI, and `cora db backup --output ./backups`
    // has to write there.
    "--output": "--out",
    "--exclude-schema": [String],
    "--no-owner": Boolean,
    "--enable-row-security": Boolean,
    "--row-security-role": String,
    "-o": "--out"
} satisfies arg.Spec;

/**
 * Parse a `cora db backup …` line. An undeclared flag is refused (see
 * `parseCommandFlags`), and so is a positional: `cora db backup ./backups`
 * means `--out ./backups`, and taken as nothing it wrote to the default
 * directory.
 */
export function parseBackupLine(rawArgs: string[]) {
    const args = parseCommandFlags(BACKUP_FLAGS, rawArgs.slice(2), "db backup");
    const [typed] = args._;
    if (typed !== undefined) {
        const stray = redactConnectionPasswords(typed);
        throw new Error(
            `\`cora db backup\` takes no argument "${stray}". Nothing was run. ` +
            `To choose where the backup goes, pass --out ${stray}.`
        );
    }
    const dropsCorabase = (args["--exclude-schema"] ?? []).find(excludesCorabaseSchema);
    if (dropsCorabase !== undefined) throw new Error(excludesCorabaseMessage(dropsCorabase));
    return args;
}

/**
 * A `pg_dump --exclude-schema` pattern as the regular expression pg_dump
 * hands the server, by pg_dump's own rules (`patternToSQLRegex` in
 * PostgreSQL's `fe_utils/string_utils.c`):
 *
 * - outside double quotes, an upper-case letter is folded to lower case, `*`
 *   is `.*`, `?` is `.`, and every other character, regular-expression syntax
 *   included (`[r]`, `(a|b)`, `+`), passes through as it is;
 * - inside double quotes, case is kept and every special character is
 *   matched literally; `""` is one quote;
 * - `$` is always literal, and `[]` is always the two characters;
 * - an unquoted `.` separates a database from the schema, so `shop.rebase`
 *   is matched on `rebase`.
 *
 * The result is anchored, as pg_dump anchors it: `^(…)$`.
 */
export function schemaPatternRegex(pattern: string): string {
    let regex = "";
    let inQuotes = false;
    for (let index = 0; index < pattern.length; index += 1) {
        const char = pattern[index];
        if (char === "\"") {
            if (inQuotes && pattern[index + 1] === "\"") {
                regex += "\"";
                index += 1;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (!inQuotes && char >= "A" && char <= "Z") {
            regex += char.toLowerCase();
        } else if (!inQuotes && char === "*") {
            regex += ".*";
        } else if (!inQuotes && char === "?") {
            regex += ".";
        } else if (!inQuotes && char === ".") {
            // What came before was the database: the schema is what follows.
            regex = "";
        } else if (char === "$") {
            regex += "\\$";
        } else if (inQuotes && "|*+?()[]{}.^$\\".includes(char)) {
            regex += `\\${char}`;
        } else if (char === "[" && pattern[index + 1] === "]") {
            regex += "\\[";
        } else {
            regex += char;
        }
    }
    return `^(${regex})$`;
}

/**
 * Whether a `pg_dump --exclude-schema` pattern matches one of Corabase's schemas, by
 * pg_dump's own rules (see {@link schemaPatternRegex}).
 *
 * Evaluated here with JavaScript's regular expressions, which read the syntax
 * people write in a pattern (`[r]ebase`, `(rebase|x)`, `reb.+`) as the
 * server does. The server's engine has syntax JavaScript reads otherwise
 * (`[[:alpha:]]`, `\m`), so `db backup` asks the server too before it dumps
 * (see `backupCommand`); this check is the one that answers before anything
 * connects. A pattern JavaScript cannot compile is left to that one.
 */
export function excludesCorabaseSchema(pattern: string): boolean {
    try {
        const regex = new RegExp(schemaPatternRegex(pattern));
        return FRAMEWORK_BACKUP_SCHEMAS.some(schema => regex.test(schema));
    } catch {
        return false;
    }
}

/**
 * @deprecated Renamed to {@link excludesCorabaseSchema} in 0.40, when the
 * schema became `cora`. It answers for both schemas, as the new name does.
 */
export const excludesRebaseSchema = excludesCorabaseSchema;

/**
 * The schemas a backup cannot leave out: `corabase` (the tables), `cora`
 * (the SQL helper functions, and the views that keep `cora.<table>`
 * answering), and `rebase`, the compatibility schema holding the pre-0.40
 * names (wrappers your own SQL and functions may still call).
 */
const FRAMEWORK_BACKUP_SCHEMAS = ["corabase", "cora", "rebase"] as const;

/**
 * Whether the server's regular-expression engine matches `name` with `regex`,
 * the way pg_dump's own query matches a schema pattern
 * (`nspname OPERATOR(pg_catalog.~) '^(…)$' COLLATE pg_catalog.default`).
 *
 * A regex the server will not compile matches nothing here; pg_dump then
 * refuses it in its own words.
 */
async function serverRegexMatches(connectionString: string, regex: string, name: string): Promise<boolean> {
    const { Client } = await import("pg");
    const client = new Client({ connectionString });
    await client.connect();
    try {
        const { rows } = await client.query<{ matches: boolean }>(
            "SELECT $1::text OPERATOR(pg_catalog.~) $2::text COLLATE pg_catalog.default AS matches",
            [name, regex]
        );
        return rows[0]?.matches === true;
    } catch (err) {
        // 2201B: invalid_regular_expression.
        if (err instanceof Error && "code" in err && err.code === "2201B") return false;
        throw err;
    } finally {
        await client.end();
    }
}

/** The refusal for a pattern that leaves out the cora schema (or its `rebase` compatibility schema). */
function excludesCorabaseMessage(pattern: string): string {
    return `--exclude-schema ${pattern} leaves out the cora schema (or its rebase compatibility schema), and a backup ` +
        "without it cannot be restored: it holds the users, roles and the functions every policy calls. Nothing was run.";
}

export async function backupCommand(rawArgs: string[]): Promise<void> {
    if (rawArgs.includes("--help")) {
        printBackupHelp();
        return;
    }
    const args = parseBackupLine(rawArgs);

    const connectionString = requireConnection();
    const dbName = parseDbNameFromUrl(connectionString) ?? "database";
    const out = backupLocation(args["--out"]);
    const dest = parseBackupDestination(out);

    print("");
    print(chalk.bold("  💾 Corabase DB Backup"));
    print(chalk.gray(`  Database:    ${dbName}`));
    print(chalk.gray(`  Destination: ${out}`));
    print("");

    // A database that is not running is said the way `db push` says it — the
    // host, the port and what to start — before pg_dump's version probe meets
    // it as a bare `connect ECONNREFUSED`.
    await checkDatabaseConnectivity(connectionString);

    // The server's word on each pattern, in the engine pg_dump's own query
    // runs it in. `parseBackupLine` has answered for the syntax JavaScript
    // reads the same way; this catches the rest (`[[:alpha:]]+`, `\mrebase`)
    // before pg_dump writes a dump that cannot be restored.
    for (const pattern of args["--exclude-schema"] ?? []) {
        const regex = schemaPatternRegex(pattern);
        let excluded = false;
        for (const schema of FRAMEWORK_BACKUP_SCHEMAS) excluded ||= await serverRegexMatches(connectionString, regex, schema);
        if (excluded) {
            outError(chalk.red(`  ✗ ${excludesCorabaseMessage(pattern)}`));
            process.exit(1);
        }
    }

    // Version pre-flight (doctor-style).
    const pf = await preflight("pg_dump", connectionString);
    if (!pf.compatible) {
        outError(chalk.red(`  ✗ ${pf.reason}`));
        process.exit(1);
    }
    print(chalk.gray(`  Using pg_dump ${pf.toolMajor} against server ${pf.serverMajor}.`));

    // Opt-in, and loud. With row security on, pg_dump stops refusing to read
    // rows it cannot see and starts leaving them out — an exit-0 backup that
    // is quietly short. Anyone choosing that should know they chose it.
    const rowSecurity = args["--enable-row-security"]
        ? { uid: "corabase-db-backup", roles: [args["--row-security-role"] || "admin"] }
        : undefined;

    if (rowSecurity) {
        outWarn("");
        outWarn(chalk.yellow("  ⚠  Dumping with row-level security ON."));
        outWarn(chalk.gray(`     Reading as roles [${rowSecurity.roles.join(", ")}], which satisfies the generated`));
        outWarn(chalk.gray("     `admin_full_access` policy. This backup contains exactly the rows those"));
        outWarn(chalk.gray("     policies admit — a table whose policies have no admin rule comes out short,"));
        outWarn(chalk.gray("     and pg_dump will not say so. Prefer granting the dumping role BYPASSRLS."));
        outWarn("");
    }

    try {
        if (dest.kind === "local") {
            // Honour an explicit `…/name.dump` path; otherwise treat it as a
            // directory and auto-name the file.
            const explicitFile = dest.path.endsWith(".dump");
            const dump = await createDump({
                connectionString,
                dbName,
                outDir: explicitFile ? path.dirname(dest.path) : dest.path,
                fileName: explicitFile ? path.basename(dest.path) : undefined,
                excludeSchemas: args["--exclude-schema"],
                noOwner: args["--no-owner"],
                inheritStdio: true,
                rowSecurity
            });
            await assertDumpValid(dump.localFile);
            print("");
            print(chalk.green(`  ✓ Backup written to ${dump.localFile} (${formatBytes(dump.sizeBytes)})`));
            if (dump.globalsFile) {
                print(chalk.gray(`    ✓ Roles captured to ${dump.globalsFile} (needed so RLS survives a restore).`));
            }
        } else {
            const storage = await resolveStorageForDestination(dest, process.env);
            const dump = await createDump({
                connectionString,
                dbName,
                excludeSchemas: args["--exclude-schema"],
                noOwner: args["--no-owner"],
                inheritStdio: true,
                rowSecurity
            });
            try {
                await assertDumpValid(dump.localFile);
                const uploaded = await uploadBackup(storage!, dump.localFile, dest);
                print("");
                print(chalk.green(`  ✓ Backup uploaded to ${uploaded.storageUrl} (${formatBytes(dump.sizeBytes)})`));
                // Upload the roles sidecar next to the dump so a restore can
                // recreate roles the dump's GRANT/RLS statements depend on.
                if (dump.globalsFile && fs.existsSync(dump.globalsFile)) {
                    const globalsUpload = await uploadBackup(storage!, dump.globalsFile, dest);
                    print(chalk.gray(`    ✓ Roles uploaded to ${globalsUpload.storageUrl} (needed so RLS survives a restore).`));
                }
                print(chalk.gray("    Ensure this bucket is private — backups may contain secrets and PII."));
            } finally {
                if (fs.existsSync(dump.localFile)) fs.unlinkSync(dump.localFile);
                if (dump.globalsFile && fs.existsSync(dump.globalsFile)) fs.unlinkSync(dump.globalsFile);
            }
        }
        print("");
    } catch (err) {
        reportError(err);
        process.exit(1);
    }
}

// ─────────────────────────────────────────────────────────────────────────
// cora db restore <backup>
// ─────────────────────────────────────────────────────────────────────────
const RESTORE_FLAGS = {
    "--target-db": String,
    "--create-db": Boolean,
    "--clean": Boolean,
    "--no-owner": Boolean,
    "--continue-on-error": Boolean,
    "--yes": Boolean,
    "-y": "--yes"
} satisfies arg.Spec;

/**
 * Parse a `cora db restore …` line; the one positional is the backup.
 *
 * Strict, because this is the command where a typo costs most: parsed
 * permissively, `--targt-db x` became a second positional, the target fell
 * back to DATABASE_URL's own database, and the restore ran against the live
 * one.
 */
export function parseRestoreLine(rawArgs: string[]) {
    const args = parseCommandFlags(RESTORE_FLAGS, rawArgs.slice(2), "db restore");
    if (args._.length > 1) {
        throw new Error(
            `\`cora db restore\` restores one backup, and was given ${args._.length}: ` +
            `${args._.map(word => `"${redactConnectionPasswords(word)}"`).join(", ")}. Nothing was run.`
        );
    }
    return args;
}

/**
 * The restore's one question, asked before anything can change.
 *
 * `--yes` skips it. On a terminal it asks for a typed 'yes'. With no terminal
 * nobody can answer, and the refusal says to pass `--yes`, as `db reset`,
 * `db pull` and `db branch prune` do: "Aborted. No changes were made." alone
 * read as though someone had answered no.
 *
 * @returns whether to go on. When not, it has said why.
 */
export async function confirmRestore(opts: {
    target: string;
    yes: boolean;
    interactive: boolean;
    ask: (question: string) => Promise<boolean>;
}): Promise<boolean> {
    if (opts.yes) return true;
    outWarn(chalk.yellow(`  ⚠️  This will restore into "${opts.target}" and may overwrite existing data.`));
    if (!opts.interactive) {
        outError(chalk.red("  ✗ Nothing was restored: there is no terminal to confirm on."));
        outError(chalk.gray(`    Re-run with --yes to restore into "${opts.target}".`));
        return false;
    }
    const confirmed = await opts.ask(chalk.yellow("     Type 'yes' to continue: "));
    if (!confirmed) print(chalk.gray("  Aborted. No changes were made."));
    return confirmed;
}

/** How many of the conflicting objects a refusal names before counting the rest. */
const CONFLICTS_NAMED = 5;

/**
 * What `db restore` says when the target already holds what the backup
 * creates, and the two ways round it: `--clean` replaces them with the
 * backup's copy, a new database restores beside them.
 *
 * `line` is the rest of what the user typed — the database it names, `--yes`,
 * `--no-owner` — which both commands keep, so the one copied runs against the
 * same database and does not stop again to ask. `--target-db` goes on the
 * `--clean` one only: the other names a new database.
 */
export function describeRestoreConflict(
    target: string,
    backupArg: string,
    conflicts: readonly string[],
    line: { targetDb?: string; carried?: readonly string[] } = {}
): { message: string; hint: string } {
    const named = conflicts.slice(0, CONFLICTS_NAMED).join(", ");
    const more = conflicts.length > CONFLICTS_NAMED ? `, and ${conflicts.length - CONFLICTS_NAMED} more` : "";
    const carried = line.carried?.length ? ` ${line.carried.join(" ")}` : "";
    const sameTarget = line.targetDb ? ` --target-db ${line.targetDb}` : "";
    return {
        message: `"${target}" already holds ${named}${more}, which this backup creates. ` +
            "Without --clean, pg_restore stops at the first of them. Nothing was restored or changed.",
        hint: [
            `To replace them with the backup's copy:  cora db restore ${backupArg}${sameTarget} --clean${carried}`,
            `To restore beside them, in a new database:  cora db restore ${backupArg} --create-db --target-db <new name>${carried}`
        ].join("\n    ")
    };
}

/** How many of the objects `--clean` drops beyond the backup's own it names before counting the rest. */
const EXTRAS_NAMED = 10;

/**
 * What `restore --clean` says, before it asks, about what it drops that the
 * backup does not hold — see `findCleanExtras`. Nothing when there is none.
 */
export function describeCleanExtras(schemas: readonly string[], extras: readonly string[]): string[] {
    if (extras.length === 0) return [];
    const replaced = schemas.filter((schema) => schema !== "public");
    const lead = replaced.length > 0
        ? `--clean replaces ${replaced.length === 1 ? "schema" : "schemas"} ${replaced.join(", ")} whole, so it also drops what this backup does not hold:`
        : "--clean also drops what this backup does not hold:";
    return [
        lead,
        ...extras.slice(0, EXTRAS_NAMED).map((extra) => `  ${extra}`),
        ...(extras.length > EXTRAS_NAMED ? [`  and ${extras.length - EXTRAS_NAMED} more`] : [])
    ];
}

/**
 * Which of Corabase's two schemas the restore target holds (see
 * {@link TargetCorabaseSchemas}). Neither, for a database that does not exist
 * yet, as `--create-db` finds it.
 */
async function readTargetCorabaseSchemas(connectionString: string): Promise<TargetCorabaseSchemas> {
    const { Client } = await import("pg");
    const client = new Client({ connectionString });
    try {
        await client.connect();
    } catch (err) {
        // 3D000: the database does not exist yet.
        if (err instanceof Error && "code" in err && err.code === "3D000") {
            return {
                cora: false,
                legacySchema: false,
                corabase: false
            };
        }
        throw err;
    }
    try {
        // Loaded here, not at the top: it imports the server's logger, which
        // no other path through this module needs (see cli-import-graph.test).
        const { readCoraSchemaState } = await import("../schema/legacy-schema");
        const run = async (text: string) => (await client.query<Record<string, unknown>>(text)).rows;
        const { state } = await readCoraSchemaState(run);
        const [tables] = await run("SELECT to_regnamespace('corabase') IS NOT NULL AS present");
        return {
            cora: state === "current" || state === "conflict",
            legacySchema: state === "legacy" || state === "conflict",
            corabase: tables?.present === true
        };
    } finally {
        await client.end();
    }
}

/**
 * What `db restore` says of a backup and a target on opposite sides of a
 * move — `rebase` to `cora` (0.40), or the tables from `cora` to `corabase` —
 * (see `findCorabaseSchemaMove`).
 *
 * - `refusal`: without `--clean`, before anything runs. Restored beside the
 *   target's schema, the backup's would leave both, which the next boot
 *   refuses — and, for a 0.39 backup, with advice (drop `rebase`) that throws
 *   the restored backup away.
 * - `continueOnError`: `--clean --continue-on-error`, which is pg_restore's own
 *   `--clean`: it drops only what the backup holds, and leaves the other
 *   schema behind just the same.
 * - `warning`: with `--clean`, before the question, about the schema it drops
 *   besides the backup's own.
 *
 * `line` is as {@link describeRestoreConflict} takes it.
 */
export function describeCorabaseSchemaMove(
    target: string,
    backupArg: string,
    move: CorabaseSchemaMove,
    line: { targetDb?: string; carried?: readonly string[] } = {}
): { refusal: { message: string; hint: string }; continueOnError: { message: string; hint: string }; warning: string } {
    const carried = line.carried?.length ? ` ${line.carried.join(" ")}` : "";
    const sameTarget = line.targetDb ? ` --target-db ${line.targetDb}` : "";
    const clean = `cora db restore ${backupArg}${sameTarget} --clean${carried}`;
    const unchanged = "Nothing was restored or changed.";
    const situation = move.backup === "pre-0.40"
        ? `This backup was taken before 0.40: it holds Corabase's schema as "rebase", and "${target}" has been moved since.`
        : move.backup === "0.41"
            ? `This backup was taken by 0.40 or 0.41: it holds Corabase's tables in "cora", and "${target}" keeps them in "corabase" now.`
            : `This backup was taken by 0.40 or later: it holds Corabase's schema as "cora", and "${target}" still has its pre-0.40 "rebase" schema.`;
    const beside = move.backup === "pre-0.40"
        ? `the backup's "rebase" beside ${move.drop.map((schema) => `"${schema}"`).join(" and ")}`
        : move.backup === "0.41" ? "the backup's tables in \"cora\" beside the target's in \"corabase\"" : "the backup's \"cora\" beside \"rebase\"";
    const afterwards = move.backup === "0.40"
        ? `so "${target}" holds exactly what the backup holds`
        : `so "${target}" holds exactly what the backup holds, and the next boot moves it forward again`;
    const dropped = move.drop.map((schema) => `"${schema}"`).join(" and ");
    return {
        refusal: {
            message: `${situation} Restored as it is, it would leave ${beside}: a database the next boot refuses. ${unchanged}`,
            hint: [
                `To replace it with the backup — --clean drops ${dropped} too, ${afterwards}:  ${clean}`,
                `To restore beside it, in a new database:  cora db restore ${backupArg} --create-db --target-db <new name>${carried}`
            ].join("\n    ")
        },
        continueOnError: {
            message: `${situation} --continue-on-error restores with pg_restore's own --clean, which drops only what the backup ` +
                `holds, and would leave ${beside}: a database the next boot refuses. ${unchanged}`,
            hint: `Run it without --continue-on-error, as one transaction that drops ${dropped} too:  ${clean}`
        },
        warning: `${situation} --clean also drops ${dropped}, ${afterwards}.`
    };
}

/**
 * What a `restore --clean` that stopped says: it ran as one transaction, so
 * nothing changed. The cluster roles the sidecar recreated are the exception,
 * and are said to be.
 */
export function describeCleanRestoreFailure(
    target: string,
    failure: { tool: "pg_restore" | "psql"; lockTimeout: boolean },
    rolesApplied: number
): { message: string; hint?: string } {
    const why = failure.tool === "pg_restore"
        ? "pg_restore could not read the whole backup"
        : failure.lockTimeout
            ? `it waited too long for a lock on "${target}"`
            : "a statement failed";
    const hints = [
        ...(failure.lockTimeout
            ? ["Something holds a lock on it — usually a `cora dev` serving from it. Stop that, then restore again."]
            : []),
        ...(rolesApplied > 0
            ? [`The ${rolesApplied} cluster role(s) recreated from the backup's sidecar before it stay.`]
            : [])
    ];
    return {
        message: `Nothing was restored or changed: the restore ran as one transaction, and it was rolled back when ${why} (above). ` +
            `"${target}" holds what it held before.`,
        hint: hints.length > 0 ? hints.join("\n    ") : undefined
    };
}

export async function restoreCommand(rawArgs: string[]): Promise<void> {
    if (rawArgs.includes("--help")) {
        printRestoreHelp();
        return;
    }
    const args = parseRestoreLine(rawArgs);

    const backupArg = args._[0];
    if (!backupArg) {
        printRestoreHelp();
        process.exit(1);
    }

    const baseConnection = requireConnection();

    // Choose the target connection: an explicit --target-db swaps the database
    // name so the live one isn't clobbered. Without it the target is
    // DATABASE_URL's own database, and `--create-db` only creates it when it is
    // missing.
    const targetDb = args["--target-db"] ?? parseDbNameFromUrl(baseConnection) ?? undefined;
    const targetConnection = args["--target-db"]
        ? withDatabaseName(baseConnection, args["--target-db"])
        : baseConnection;

    print("");
    print(chalk.bold("  ♻️  Corabase DB Restore"));
    print(chalk.gray(`  Source:  ${backupArg}`));
    print(chalk.gray(`  Target:  ${targetDb ?? "(from DATABASE_URL)"}`));
    print("");

    // Before anything is downloaded, and in `db push`'s words: see backupCommand.
    await checkDatabaseConnectivity(baseConnection);

    // Resolve the local file to restore from (download object-storage keys).
    // Also resolve the `.globals.sql` roles sidecar so cluster roles can be
    // recreated before the restore — without them the dump's GRANT/RLS
    // statements fail and RLS is silently lost.
    let localFile: string;
    let globalsSql: string | null = null;
    let cleanupTemp = false;
    try {
        if (/^(s3|gs):\/\//.test(backupArg)) {
            const dest = parseBackupDestination(backupArg.replace(/\/[^/]+$/, ""));
            const storage = await resolveStorageForDestination(dest, process.env);
            if (!storage) throw new BackupToolError("Could not resolve storage for the given URL.");
            const key = backupArg.replace(/^(s3|gs):\/\/[^/]+\//, "");
            const bucket = backupArg.replace(/^(s3|gs):\/\/([^/]+)\/.*$/, "$2");
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-restore-"));
            localFile = path.join(tmpDir, path.basename(key));
            cleanupTemp = true;
            // Streamed to disk: buffered, a dump was held twice in memory and
            // one over 2 GiB could not be written in one call at all.
            const object = storage.getObjectStream
                ? await storage.getObjectStream(key, { bucket })
                : await storage.getObject(key, bucket).then((file) => file && { stream: file.stream() });
            if (!object) throw new BackupToolError(`Backup not found in storage: ${backupArg}`);
            await pipeline(Readable.from(webChunks(object.stream)), fs.createWriteStream(localFile));
            const globalsObj = await storage.getObject(globalsFileForDump(key), bucket);
            if (globalsObj) globalsSql = Buffer.from(await globalsObj.arrayBuffer()).toString("utf-8");
        } else {
            localFile = path.resolve(invocationDir(), backupArg);
            if (!fs.existsSync(localFile)) throw new BackupToolError(`Backup file not found: ${localFile}`);
            const globalsPath = globalsFileForDump(localFile);
            if (fs.existsSync(globalsPath)) globalsSql = fs.readFileSync(globalsPath, "utf-8");
        }

        // Version pre-flight. Check against the base connection — the server
        // version is identical for every database, and the target may not
        // exist yet when --create-db is used.
        // Thrown, not exited, from here down: an exit skipped the `finally`
        // that removes a dump downloaded from object storage.
        const pf = await preflight("pg_restore", baseConnection);
        if (!pf.compatible) throw new BackupToolError(pf.reason ?? "pg_restore cannot restore into this server.");

        // `--create-db` needs a name before anything else can be decided.
        if (args["--create-db"] && !targetDb) {
            throw new BackupToolError("--create-db requires a resolvable target database name (use --target-db).");
        }

        // Destructive-action gate. Restores overwrite data; never run without
        // an explicit yes (interactive confirmation or --yes).
        //
        // Ahead of `--create-db`, not after it. Creating the database first
        // meant an aborted run had already changed the cluster, while printing
        // "No changes were made" — and it left an empty database behind that a
        // second, confirmed run then reported as "already exists". The gate is
        // now the first thing that can stop the command, so its own message is
        // true whichever way the answer goes.
        // Before the question and before anything is applied, roles included:
        // without --clean, pg_restore stops at the first object the target
        // already has, and said so in its own words and execa's, after the
        // roles had run. A target that does not exist yet holds nothing.
        const dumped = await readDumpObjects(localFile);
        const line = {
            targetDb: args["--target-db"],
            carried: [
                ...(args["--database-url"] ? ["--database-url", `"${args["--database-url"]}"`] : []),
                ...(args["--docker"] ? ["--docker"] : []),
                ...(args["--no-owner"] ? ["--no-owner"] : []),
                ...(args["--yes"] ? ["--yes"] : [])
            ]
        };
        // A backup from the other side of a move (`rebase` to `cora`, the
        // tables from `cora` to `corabase`): restored as it is, it leaves the
        // same tables in two schemas, and the next boot refuses the database.
        // `--clean` replaces the target's schemas too.
        const move = findCorabaseSchemaMove(dumped, await readTargetCorabaseSchemas(targetConnection));
        const moveSays = move && describeCorabaseSchemaMove(targetDb ?? "the target database", backupArg, move, line);
        if (moveSays && !args["--clean"]) {
            throw new BackupToolError(moveSays.refusal.message, moveSays.refusal.hint);
        }
        if (moveSays && args["--continue-on-error"]) {
            throw new BackupToolError(moveSays.continueOnError.message, moveSays.continueOnError.hint);
        }
        const objects = withCorabaseSchemaMove(dumped, move);
        if (!args["--clean"]) {
            const conflicts = await findRestoreConflicts(targetConnection, objects);
            if (conflicts.length > 0) {
                const { message, hint } = describeRestoreConflict(targetDb ?? "the target database", backupArg, conflicts, line);
                throw new BackupToolError(message, hint);
            }
        }

        // `--clean` replaces the backup's schemas whole, in one transaction
        // with the restore — see `restoreDumpReplacing`. `--continue-on-error`
        // asks for the opposite of one transaction, and gets pg_restore's own
        // `--clean`, statement by statement, as it asked.
        const replacing = args["--clean"] === true && args["--continue-on-error"] !== true;
        if (replacing) {
            if (!resolvePgBinary("psql")) {
                throw new BackupToolError(
                    "Could not find the 'psql' binary, which runs a --clean restore as one transaction. Nothing was restored or changed.",
                    "Install the PostgreSQL client tools (they ship psql beside pg_restore), or set PSQL_PATH to its full path."
                );
            }
            if (moveSays) outWarn(chalk.yellow(`  ⚠️  ${moveSays.warning}`));
            const extras = describeCleanExtras(objects.schemas, await findCleanExtras(targetConnection, objects));
            if (extras.length > 0) {
                outWarn(chalk.yellow(`  ⚠️  ${extras[0]}`));
                for (const extra of extras.slice(1)) outWarn(chalk.yellow(`     ${extra}`));
            }
        }

        const confirmed = await confirmRestore({
            target: targetDb ?? "the target database",
            yes: args["--yes"] === true,
            interactive: process.stdin.isTTY === true,
            ask: promptConfirm
        });
        if (!confirmed) {
            // An exit code, so the `finally` still removes a downloaded dump.
            process.exitCode = 1;
            return;
        }

        // Create the target database when requested.
        if (args["--create-db"]) {
            const created = await ensureDatabaseExists(baseConnection, targetDb!);
            print(chalk.gray(created ? `  ✓ Created database "${targetDb}".` : `  • Database "${targetDb}" already exists.`));
        }

        // Recreate cluster roles before restoring so GRANT/RLS statements in
        // the dump apply. Best-effort and idempotent (see applyGlobals).
        let rolesApplied = 0;
        if (globalsSql) {
            print(chalk.gray("  Recreating cluster roles from the backup's roles sidecar…"));
            const { applied, skipped } = await applyGlobals(
                targetConnection,
                globalsSql,
                (m) => print(chalk.gray(m))
            );
            rolesApplied = applied;
            print(chalk.gray(`  ✓ Roles: ${applied} applied, ${skipped} skipped (already present or not permitted).`));
        } else {
            outWarn(chalk.yellow("  ⚠️  No roles sidecar (.globals.sql) accompanies this backup."));
            outWarn(chalk.yellow("     If the dump grants to roles that don't exist (e.g. cora_user), the restore"));
            outWarn(chalk.yellow("     will fail — recreate those roles first, or use a backup that includes its globals."));
        }

        try {
            if (replacing) {
                await restoreDumpReplacing({
                    connectionString: targetConnection,
                    inputFile: localFile,
                    objects,
                    noOwner: args["--no-owner"],
                    inheritStdio: true
                });
            } else {
                await restoreDump({
                    connectionString: targetConnection,
                    inputFile: localFile,
                    clean: args["--clean"],
                    noOwner: args["--no-owner"],
                    // Fail loudly by default so a skipped GRANT never leaves RLS off.
                    exitOnError: !args["--continue-on-error"],
                    inheritStdio: true
                });
            }
        } catch (err) {
            if (err instanceof BackupToolError) throw err;
            if (err instanceof CleanRestoreFailed) {
                const { message, hint } = describeCleanRestoreFailure(targetDb ?? "the target database", err, rolesApplied);
                throw new BackupToolError(message, hint);
            }
            // pg_restore has printed its own error above; execa's repeats the
            // command line, which says nothing the reader can act on.
            throw new BackupToolError(
                `pg_restore stopped on the error above. What it restored before that stays in "${targetDb ?? "the target database"}".`,
                rolesApplied > 0
                    ? `The ${rolesApplied} cluster role(s) recreated from the backup's sidecar before it stay too.`
                    : undefined
            );
        }

        print("");
        print(chalk.green(`  ✓ Restore completed into "${targetDb ?? "the target database"}".`));
        print("");
    } catch (err) {
        reportError(err);
        // An exit code, not `process.exit`: exiting here skipped the `finally`
        // below, and a failed restore from object storage left its downloaded
        // dump, every row of the database, in the temp directory.
        process.exitCode = 1;
    } finally {
        if (cleanupTemp && typeof localFile! === "string" && fs.existsSync(localFile!)) {
            fs.rmSync(path.dirname(localFile!), { recursive: true, force: true });
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────
// cora db backups list
// ─────────────────────────────────────────────────────────────────────────
const BACKUPS_ACTIONS = ["list"] as const;

const BACKUPS_LIST_FLAGS = { "--out": String, "--output": "--out", "-o": "--out" } satisfies arg.Spec;

/**
 * Parse a `cora db backups list …` line, or its `cora db backup list …`
 * spelling: the flags start after `list`, the third word of either.
 */
export function parseBackupsListLine(rawArgs: readonly string[]) {
    return parseCommandFlags(BACKUPS_LIST_FLAGS, rawArgs.slice(3), "db backups list");
}

/** What `db backups <action>` says of an action it does not have: the sentence every `db` command says. */
export function unknownBackupsAction(action: string): string {
    const near = closestWord(action, BACKUPS_ACTIONS);
    return near
        ? `Unknown db backups command "${action}" — did you mean \`${near}\`? Run \`cora db backups --help\` for the rest.`
        : `Unknown db backups command "${action}". Run \`cora db backups --help\` for the ones there are.`;
}

export async function backupsCommand(rawArgs: string[]): Promise<void> {
    const action = rawArgs[2];
    if (!action || action === "--help") {
        printBackupsHelp();
        return;
    }
    if (action !== "list") {
        outError(chalk.red(`✗ ${unknownBackupsAction(action)}`));
        process.exit(1);
    }

    const args = parseBackupsListLine(rawArgs);
    const out = backupLocation(args["--out"]);
    const dest = parseBackupDestination(out);

    try {
        const storage = await resolveStorageForDestination(dest, process.env);
        const backups = await listBackups(dest, storage ?? undefined);
        print("");
        if (backups.length === 0) {
            print(chalk.gray(`  No backups found at ${out}.`));
            await mentionBackendBackups(out, args["--out"]);
        } else {
            print(chalk.bold(`  💾 ${backups.length} backup(s) at ${out}:`));
            print("");
            for (const b of backups) {
                const when = b.createdAt ? b.createdAt.toISOString() : "unknown date";
                const name = dest.kind === "local" ? path.basename(b.key) : b.key;
                // An empty file is called out rather than listed as a peer of
                // the real ones. Older failures could leave a 0-byte dump here
                // (fixed at the source now), and retention protects the newest
                // by date whatever they contain — so a corpse left in place can
                // hold a `keepMinimum` slot against a backup that matters.
                const empty = b.sizeBytes === 0;
                const size = b.sizeBytes === undefined ? "" : ` — ${formatBytes(b.sizeBytes)}`;
                if (empty) {
                    print(`  ${chalk.red("○")} ${chalk.bold(name)} ${chalk.gray(`— ${when}`)}${chalk.red(" — EMPTY, not restorable")}`);
                } else {
                    print(`  ${chalk.green("●")} ${chalk.bold(name)} ${chalk.gray(`— ${when}${size}`)}`);
                }
            }
            if (backups.some(b => b.sizeBytes === 0)) {
                print("");
                print(chalk.yellow("  ⚠  Empty files above are leftovers from a failed backup. Delete them:"));
                print(chalk.gray("     they count as recent backups for retention but restore nothing."));
            }
        }
        print("");
    } catch (err) {
        reportError(err);
        process.exit(1);
    }
}

/**
 * Point at `<backend>/backups` when the default listing is empty and that
 * directory holds dumps.
 *
 * Earlier releases resolved the default there, so after an upgrade the
 * backups a project already has are one directory away from the listing.
 */
async function mentionBackendBackups(listed: string, flag: string | undefined): Promise<void> {
    if (flag || process.env.BACKUP_DESTINATION?.trim()) return;
    const backendBackups = path.join(process.cwd(), "backups");
    if (path.resolve(listed) === backendBackups) return;
    const found = await listBackups({ kind: "local", path: backendBackups }).catch(() => []);
    if (found.length === 0) return;
    print(chalk.gray(`  ${found.length} backup(s) are in ${backendBackups}, where earlier releases of`));
    print(chalk.gray(`  \`cora db backup\` wrote by default. List them with:`));
    print(chalk.gray(`    cora db backups list --out ${path.relative(invocationDir(), backendBackups) || "."}`));
}

/**
 * Verify a freshly written dump; abort the command if it looks corrupt.
 *
 * Discards the artifact on the way out. Refusing to *report* success was never
 * enough on its own: the file stayed on disk, `cora db backups list` showed
 * it as an ordinary entry, and retention — which ranks by timestamp and never
 * looks at size — would protect it as one of the `keepMinimum` newest while
 * pruning a real backup underneath it. The roles sidecar goes too; the two are
 * uploaded and pruned as a pair, so half a pair is not a backup either.
 */
async function assertDumpValid(localFile: string): Promise<void> {
    const check = await validateDump(localFile);
    if (!check.ok) {
        discardPartialDump(globalsFileForDump(localFile));
        discardPartialDump(localFile);
        throw new BackupToolError(
            `The backup failed validation and was discarded: ${check.reason}`,
            "The dump was corrupt or truncated, so nothing was kept. Investigate before relying on this destination."
        );
    }
}

/**
 * Say why a backup command failed, with no password in it.
 *
 * What reaches here is often a client tool's failure, and execa's message
 * repeats the tool's command line. The tools get the password through
 * `PGPASSWORD` now, so it is not on that line, but a connection string can
 * still arrive inside a message from elsewhere; this is the last place to
 * stop it reaching a terminal or a CI log.
 */
function reportError(err: unknown): void {
    if (err instanceof BackupToolError) {
        outError(chalk.red(`  ✗ ${redactConnectionPasswords(err.message)}`));
        if (err.hint) outError(chalk.gray(`    ${redactConnectionPasswords(err.hint)}`));
    } else {
        outError(chalk.red(`  ✗ ${redactConnectionPasswords(err instanceof Error ? err.message : String(err))}`));
    }
}

function printBackupHelp(): void {
    print(`
${chalk.bold("cora db backup")} — Create a database backup (pg_dump, custom format)

${chalk.green.bold("Usage")}
  cora db backup [--out <path|s3://bucket/prefix>] [options]

${chalk.green.bold("Options")}
  ${chalk.blue("--out, -o")} <dest>        Local path or s3://…/gs://… URL (default: ./backups)
  ${chalk.blue("--exclude-schema")} <s>    Exclude a schema (repeatable). Never cora: a backup
                             without it cannot be restored
  ${chalk.blue("--no-owner")}              Omit ownership commands from the dump
  ${chalk.blue("--enable-row-security")}   Dump as an admin subject instead of failing on RLS
                             ${chalk.red("(may produce a partial dump — see below)")}
  ${chalk.blue("--row-security-role")} <r> Role to read as with the flag above (default: admin)

${chalk.green.bold("Row-level security")}
  On a managed Postgres the dumping role usually owns nothing and has no
  BYPASSRLS, so pg_dump refuses:

    ERROR: query would be affected by row-level security policy for table "..."

  That refusal is the safe behaviour. --enable-row-security replaces it by
  reading as an admin subject: Corabase sets app.uid/app.user_roles so the
  generated admin_full_access policy admits the dump. The dump then contains
  exactly what those policies admit ${chalk.red("and no error is raised for what they do not")} —
  a table whose policies lack an admin rule comes out short, silently.

  Granting the dumping role BYPASSRLS is the option that keeps a backup
  meaning "every row".

${chalk.green.bold("Notes")}
  Backups may contain secrets and PII. Use private storage destinations and
  enable encryption-at-rest. See docs/backups.md.
`);
}

function printRestoreHelp(): void {
    print(`
${chalk.bold("cora db restore")} — Restore a database from a backup (pg_restore)

${chalk.green.bold("Usage")}
  cora db restore <backup> [options]

${chalk.green.bold("Arguments")}
  <backup>                   Local .dump file, or s3://…/gs://… object key

${chalk.green.bold("Options")}
  ${chalk.blue("--target-db")} <name>      Restore into this database instead of DATABASE_URL's
  ${chalk.blue("--create-db")}             Create the target database first if it doesn't exist
  ${chalk.blue("--clean")}                 Replace what the backup holds, in one transaction with
                             the restore (runs the dump through psql)
  ${chalk.blue("--no-owner")}              Ignore ownership from the dump
  ${chalk.blue("--continue-on-error")}     Log and continue past errors ${chalk.red("(may leave RLS un-enforced!)")}
  ${chalk.blue("--yes, -y")}               Skip the interactive confirmation ${chalk.red("(destructive!)")}

${chalk.red.bold("Warning")}
  Restore is destructive and never runs automatically. Without --yes it
  asks for a typed 'yes' on a terminal, and with no terminal to ask on it
  refuses. Prefer --create-db/--target-db to restore into a fresh database
  rather than overwriting a live one. Into a database that already holds
  what the backup creates, it needs --clean, and refuses before changing
  anything without it. --clean drops each schema the backup creates whole,
  with what it holds that the backup does not (it names those first), and
  restores in the same transaction: a restore that stops changes nothing.

  By default the restore aborts on the first error (--exit-on-error) so a
  skipped GRANT never silently leaves RLS un-enforced. Roles are recreated
  from the backup's .globals.sql sidecar first; keep that file next to the
  dump. Use --continue-on-error only when you understand the consequences.
`);
}

function printBackupsHelp(): void {
    print(`
${chalk.bold("cora db backups")} — Manage stored backups

${chalk.green.bold("Usage")}
  cora db backups list [--out <path|s3://bucket/prefix>]
  cora db backup list  [--out <path|s3://bucket/prefix>]   ${chalk.gray("(the same thing)")}
`);
}
