import { INTROSPECTED_LEFT_BEHIND_FILE } from "./sql-files";
import chalk from "chalk";
import fs from "fs";
import path from "path";
import pg from "pg";
import arg from "arg";
import * as dotenv from "dotenv";

import { printIndexModule, tableIdentifier } from "@corabase/common";
import { parseEnvBoolean } from "@corabase/types";

import {
    buildTablesMap,
    describeRlsOffTables,
    DEFAULT_AUTH_TABLE,
    generateAuthTableModule,
    wireCustomizationsIntoApp,
    generateSchemaModules,
    mergeIndexModule,
    safeHostFromUrl
} from "./introspect-db-logic";
import { detectCmsDir, projectEnvNames } from "./introspect-db-project";
import { countRowsUpTo, isUsableFileName, quoteRelation, readSchemaMetadata } from "./introspect-db-queries";
import { classifyTables, lookupCandidates, LOOKUP_MAX_ROWS } from "./introspect-db-structure";
import { parseCheckConstraints } from "./introspect-db-constraints";
import { looksLikeSupabase, renderLeftBehindSql } from "./introspect-foreign";
import { out, outWarn, outError } from "../cli-output";
import { promptConfirm } from "../cli-prompt";
import { diagnoseDbError } from "../cli-errors";
import { pinSearchPath } from "../connection";
import { DEFAULT_SCHEMA_DIR } from "../cli-schema-dir";

/** A relative import between two files, POSIX-separated, without the extension. */
function relativeImport(fromDir: string, toFile: string): string {
    const relative = path.relative(fromDir, toFile).split(path.sep).join("/").replace(/\.tsx?$/, "");
    return relative.startsWith(".") ? relative : `./${relative}`;
}

async function main() {
    const args = arg(
        {
            "--schema-dir": String,
            "--force": Boolean,
            "--schema": String,
            "--data-inference": Boolean,
            "--no-data-inference": Boolean,
            "--from": String,
            // Also write `backend/schema/users.ts` for `rebase.users`.
            "--users": Boolean,
            "-f": "--force"
        },
        { permissive: true }
    );

    // Absolute, because it is printed. Relative to where the driver runs —
    // `backend/` — so the default is `backend/schema`, as every other driver
    // command reads it. The project's `frontend/src/cms`, when it has one, is
    // found from there (`detectCmsDir`).
    const outDir = path.resolve(process.cwd(), args["--schema-dir"] || DEFAULT_SCHEMA_DIR);
    const cmsDir = detectCmsDir(outDir);
    const force = args["--force"] || false;
    const pgSchema = args["--schema"] || "public";
    const from = args["--from"];
    const writeUsers = args["--users"] === true;
    if (from !== undefined && from !== "supabase") {
        outError(chalk.red(`✗ --from takes "supabase", not "${from}".`));
        process.exit(1);
    }

    // Load env
    const envPaths = [
        process.env.DOTENV_CONFIG_PATH,
        path.resolve(process.cwd(), ".env"),
        path.resolve(process.cwd(), "../.env"),
        path.resolve(process.cwd(), "../../.env")
    ].filter(Boolean) as string[];

    let envFileUsed: string | undefined;
    for (const p of envPaths) {
        if (fs.existsSync(p)) {
            dotenv.config({ path: p, quiet: true });
            envFileUsed = p;
            break;
        }
    }

    const databaseUrl = process.env.DATABASE_URL || process.env.ADMIN_CONNECTION_STRING;
    if (!databaseUrl) {
        outError(chalk.red("✗ DATABASE_URL is not set. Make sure your .env file is configured."));
        process.exit(1);
    }

    // Pinned to `public`, as the server's connections are. Postgres spells an
    // expression it read back — a policy's USING, a CHECK, a column default —
    // with every name on the search path unqualified, and under the default
    // `"$user", public` a role named `rebase` puts the `rebase` schema on it:
    // `rebase.roles()` came back as `roles()`, which the push, pinned to
    // `public`, could not find.
    const client = new pg.Client({ connectionString: pinSearchPath(databaseUrl) });

    try {
        await client.connect();
    } catch (err) {
        // The banner `db push` prints for the same failure, when it is one of
        // the ones it knows.
        const banner = diagnoseDbError(err, databaseUrl);
        if (banner) {
            outError(banner);
        } else {
            outError(chalk.red(`✗ Failed to connect to database: ${err instanceof Error ? err.message : String(err)}`));
            outError(chalk.gray("  Check your DATABASE_URL and ensure the database is reachable."));
        }
        process.exit(1);
    }

    // Only once there is something to write into: created before connecting,
    // a run against a database that was down left an empty directory behind.
    if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
    }

    // Log the host portion safely — handle URLs without "@"
    const hostPart = safeHostFromUrl(databaseUrl);
    out(chalk.gray(`Connected to database: ${hostPart}`));
    out(chalk.gray(`Introspecting schema '${pgSchema}'...`));

    try {
        const metadata = await readSchemaMetadata(client, pgSchema, { forGeneration: true });
        const tablesMap = buildTablesMap(metadata.tables, metadata.columns, metadata.pks, metadata.fks);

        // Only tables that could structurally be a code list are counted, and
        // each count stops at the threshold — see `countRowsUpTo`. Introspection
        // runs against a database it does not own, so "cheap on a table of any
        // size" is a requirement, not an optimization.
        for (const table of lookupCandidates(metadata, tablesMap)) {
            try {
                metadata.rowCounts[table] = await countRowsUpTo(client, pgSchema, table, LOOKUP_MAX_ROWS);
            } catch (err) {
                // A table this run cannot read is simply not classified as a code
                // list; everything else about it still generates.
                out(chalk.gray(`  (skipped row count for ${table}: ${err instanceof Error ? err.message : String(err)})`));
            }
        }

        const classifications = classifyTables(metadata, tablesMap);
        const checkFacts = parseCheckConstraints(metadata.checks);
        const joinTables = new Set(
            Array.from(classifications.values())
                .filter((c) => c.role === "junction")
                .map((c) => c.table)
        );

        const roleCount = (role: string) =>
            Array.from(classifications.values()).filter((c) => c.role === role).length;

        out(chalk.blue(`Found ${tablesMap.size} tables.`));
        out(chalk.gray(
            `  ${roleCount("entity")} entities, ${joinTables.size} join tables (folded into relations), ` +
            `${roleCount("lookup")} code lists, ${roleCount("owned-child")} owned by another table (hidden from navigation).`
        ));

        let runDataInference = false;
        if (args["--no-data-inference"]) {
            runDataInference = false;
        } else if (args["--data-inference"] !== undefined) {
            runDataInference = args["--data-inference"];
        } else if (!process.stdin.isTTY) {
            // No terminal to answer the question below (scaffolding scripts, CI,
            // `corabase init --introspect`) — asking would hang forever.
            out(chalk.gray("Skipping data inference (non-interactive run; pass --data-inference to enable)."));
        } else {
            runDataInference = await promptConfirm(chalk.yellow("? Do you want to sample rows to suggest validation and how the panel edits each column? (y/N) "));
        }

        // ── The name has to be usable as a filename ────────────────
        //
        // A table name came out of `pg_class` in a database this tool did
        // not create — adopting somebody else's database is the whole point
        // of introspection — and it is about to be joined onto a path.
        // Postgres will happily hold a table called `../../../etc/cron.d/x`,
        // and `path.join` resolves it. Skipped rather than sanitised: a file
        // named something other than its table does not round-trip.
        const unusable = new Set(Array.from(tablesMap.keys()).filter((t) => !joinTables.has(t) && !isUsableFileName(t)));
        for (const tableName of unusable) {
            outWarn(chalk.yellow(
                `⚠ Skipping table ${JSON.stringify(tableName)}: its name cannot be used as a ` +
                "filename. Rename the table, or write this table by hand."
            ));
        }

        // One table at a time: there is one connection, and sampling ten at
        // once over it is what node-postgres warns about.
        const samples = new Map<string, Record<string, unknown>[]>();
        if (runDataInference) {
            out(chalk.gray("Sampling database rows for data inference..."));
            for (const tableName of tablesMap.keys()) {
                if (joinTables.has(tableName) || unusable.has(tableName)) continue;
                try {
                    // Quoted by `quoteRelation`, which doubles an embedded quote.
                    const { rows } = await client.query(`SELECT * FROM ${quoteRelation(pgSchema, tableName)} LIMIT 100`);
                    samples.set(tableName, rows);
                } catch (err) {
                    outError(chalk.yellow(`⚠ Failed to sample data for table ${tableName}: ${err instanceof Error ? err.message : String(err)}`));
                }
            }
        }

        const generation = generateSchemaModules({
            metadata,
            classifications,
            checkFacts,
            samples,
            leaveOut: unusable,
            ...(from === "supabase" ? { from: "supabase" as const } : {}),
            ...(cmsDir ? { cms: { tableImport: (table: string) => relativeImport(cmsDir, path.join(outDir, `${table}.ts`)) } } : {})
        });
        for (const { table, reason } of generation.failed) {
            outWarn(chalk.yellow(`⚠ Skipping table ${JSON.stringify(table)}: ${reason}`));
        }

        const generatedFiles: { identifier: string; table: string }[] = [];
        const skippedFiles: string[] = [];
        const notes: string[] = [];
        const customizations: string[] = [];
        for (const generated of generation.tables) {
            // ── File overwrite protection ──────────────────────────────
            const filePath = path.join(outDir, `${generated.table}.ts`);
            if (fs.existsSync(filePath) && !force) {
                skippedFiles.push(generated.table);
                continue;
            }
            fs.writeFileSync(filePath, generated.schemaModule, "utf-8");
            generatedFiles.push({ identifier: generated.identifier, table: generated.table });
            for (const note of generated.notes) notes.push(`${generated.table}: ${note}`);
            out(chalk.green(`  ✓ ${filePath}`));

            if (cmsDir && generated.customization) {
                const cmsPath = path.join(cmsDir, `${generated.table}.tsx`);
                if (fs.existsSync(cmsPath) && !force) continue;
                fs.mkdirSync(cmsDir, { recursive: true });
                fs.writeFileSync(cmsPath, generated.customization, "utf-8");
                customizations.push(generated.table);
                out(chalk.green(`  ✓ ${cmsPath}`));
            }
        }

        // The users table auth created (`rebase.users`), written as the
        // project's `defineAuthTable` — only when asked (`--users`). Without
        // the file the server already serves `rebase.users` as the auth table,
        // so Users is a table in the admin either way; the file is how a
        // project adds columns, roles and hooks to it. Never `rebase` itself:
        // that schema is auth's.
        if (pgSchema !== DEFAULT_AUTH_TABLE.schema && !generatedFiles.some((file) => file.table === DEFAULT_AUTH_TABLE.table)) {
            const usersPath = path.join(outDir, `${DEFAULT_AUTH_TABLE.table}.ts`);
            // A project has at most one auth table: one already declared under
            // another file name is the project's, and a second would refuse the boot.
            const declaresAuthTable = fs.readdirSync(outDir).some((file) => /\.[mc]?[jt]s$/.test(file)
                && fs.readFileSync(path.join(outDir, file), "utf-8").includes("defineAuthTable("));
            if (declaresAuthTable) {
                // Nothing to write or suggest: the project has its auth table.
            } else if (!writeUsers) {
                const authMetadata = await readSchemaMetadata(client, DEFAULT_AUTH_TABLE.schema, { forGeneration: true });
                if (authMetadata.tables.some((row) => row.table_name === DEFAULT_AUTH_TABLE.table)) {
                    out(chalk.gray("  rebase.users is not written: it is served as the users table as it is."));
                    out(chalk.gray("  To add columns to it, or roles and hooks, run again with --users."));
                }
            } else if (fs.existsSync(usersPath) && !force) {
                if (!skippedFiles.includes(DEFAULT_AUTH_TABLE.table)) skippedFiles.push(DEFAULT_AUTH_TABLE.table);
            } else {
                const authMetadata = await readSchemaMetadata(client, DEFAULT_AUTH_TABLE.schema, { forGeneration: true });
                const usersModule = generateAuthTableModule(authMetadata);
                if (usersModule) {
                    fs.writeFileSync(usersPath, usersModule.schemaModule, "utf-8");
                    generatedFiles.push({ identifier: usersModule.identifier, table: usersModule.table });
                    out(chalk.green(`  ✓ ${usersPath}`));
                } else {
                    outWarn(chalk.yellow("⚠ --users: this database has no rebase.users, so there is no users table to write."));
                }
            }
        }

        // Every column the planner will not reproduce exactly, before anyone
        // pushes. Each line is also at the top of its file.
        if (notes.length > 0) {
            outWarn("");
            outWarn(chalk.yellow(`⚠ ${notes.length} note(s) on what \`corabase db push\` would not reproduce exactly:`));
            for (const note of [...notes].sort()) outWarn(chalk.gray(`  - ${note}`));
            outWarn(chalk.gray("  Read these before the first push. Run `corabase db push --dry-run` to see the plan."));
        }

        // And the tables whose access the push changes whatever their files
        // say: no table keeps row-level security off.
        const written = new Set(generatedFiles.map((file) => file.table));
        const rlsOff = describeRlsOffTables(generation.rlsOff.filter((table) => written.has(table)));
        if (rlsOff) {
            const [headline, ...rest] = rlsOff.split("\n");
            outWarn("");
            outWarn(chalk.yellow(`⚠ ${headline}`));
            for (const line of rest) outWarn(chalk.gray(`  ${line}`));
            outWarn(chalk.gray("  `corabase db push --dry-run` lists every policy it would create."));
        }

        // backend/schema/index.ts: its exports are the tables the backend
        // serves, so every generated one is exported.
        if (generatedFiles.length > 0) {
            const indexPath = path.join(outDir, "index.ts");
            const entries = generatedFiles
                .map((file) => ({ identifier: file.identifier, importPath: `./${file.table}` }))
                .sort((a, b) => a.importPath.localeCompare(b.importPath));
            if (fs.existsSync(indexPath) && !force) {
                fs.writeFileSync(indexPath, mergeIndexModule(fs.readFileSync(indexPath, "utf-8"), entries), "utf-8");
            } else {
                // --force replaces the tables derived from the database, but the
                // directory can also hold hand-written ones with no table in the
                // introspected schema. An index listing only introspected tables
                // would silently stop serving them.
                const siblings = fs.readdirSync(outDir)
                    .filter((f) => f.endsWith(".ts") && f !== "index.ts")
                    .map((f) => f.replace(/\.ts$/, ""))
                    .filter((name) => !entries.some((entry) => entry.importPath === `./${name}`))
                    .map((name) => ({ identifier: tableIdentifier(name), importPath: `./${name}` }));
                const all = [...entries, ...siblings].sort((a, b) => a.importPath.localeCompare(b.importPath));
                fs.writeFileSync(indexPath, printIndexModule(all), "utf-8");
            }
            out(chalk.green(`  ✓ ${indexPath}`));
        }

        // Supabase's conventions, seen in a run that was not asked to translate
        // them: said, because left as they are the first push into a new
        // database fails (`schema "auth" does not exist`) or keeps policies for
        // roles it does not have.
        if (from !== "supabase" && looksLikeSupabase(metadata)) {
            outWarn("");
            outWarn(chalk.yellow("⚠ This schema uses Supabase's conventions (auth.uid() defaults, auth.users foreign keys, TO anon / TO authenticated)."));
            outWarn(chalk.gray("  Leaving Supabase? Run again with --from supabase to translate them for a Corabase database."));
            outWarn(chalk.gray("  Keep them as they are only if Corabase will run on this same database, beside Supabase."));
        }

        // What the files do not carry, said rather than left to silence: a
        // run that listed nothing read as "everything came across" while seven
        // functions and two triggers stayed behind. The SQL that recreates each
        // one Postgres can print goes to one file, to review and apply after
        // the first push.
        if (generation.leftBehind.length > 0) {
            outWarn("");
            outWarn(chalk.yellow(`⚠ Not carried over (${generation.leftBehind.length}): these are not part of a table definition.`));
            for (const item of generation.leftBehind) {
                outWarn(chalk.gray(`  - ${item.kind} ${item.table ? `${item.table}.` : ""}${item.name}: ${item.why}`));
            }
            const withSql = generation.leftBehind.filter((item) => item.sql);
            if (withSql.length > 0) {
                const sqlPath = path.join(path.dirname(outDir), "sql", INTROSPECTED_LEFT_BEHIND_FILE);
                fs.mkdirSync(path.dirname(sqlPath), { recursive: true });
                if (!fs.existsSync(sqlPath) || force) {
                    fs.writeFileSync(sqlPath, renderLeftBehindSql(pgSchema, withSql), "utf-8");
                    outWarn(chalk.gray(`  The SQL for ${withSql.length} of them is in ${sqlPath}, a draft \`corabase db push\` does not apply.`));
                    outWarn(chalk.gray("  Review it, make it safe to run again (DROP TRIGGER IF EXISTS before CREATE TRIGGER), and rename it"));
                    outWarn(chalk.gray("  without the leading `_`: every push then applies it, again whenever it changes."));
                } else {
                    outWarn(chalk.gray(`  ${sqlPath} exists; pass --force to rewrite it.`));
                }
            }
        }

        out("");
        if (skippedFiles.length > 0) {
            out(chalk.yellow(`⚠ Skipped ${skippedFiles.length} existing file(s): ${skippedFiles.join(", ")}`));
            out(chalk.gray("  Use --force to overwrite existing files."));
            out("");
        }
        out(chalk.bold.green(`✓ Introspected ${tablesMap.size} tables — generated ${generatedFiles.length} table(s).`));
        if (generatedFiles.length > 0) {
            out(chalk.gray(`  Review the generated files in ${outDir}.`));
        }
        if (customizations.length > 0 && cmsDir) {
            const appPath = path.join(path.dirname(cmsDir), "App.tsx");
            const wired = fs.existsSync(appPath)
                ? wireCustomizationsIntoApp(fs.readFileSync(appPath, "utf-8"), customizations.map((table) => ({
                    identifier: `${tableIdentifier(table)}Cms`,
                    importPath: `./${path.basename(cmsDir)}/${table}`
                })))
                : undefined;
            if (wired !== undefined) {
                fs.writeFileSync(appPath, wired, "utf-8");
                out(chalk.gray(`  ${customizations.length} panel customization(s) in ${cmsDir}, passed to <RebaseCMS> in ${appPath}.`));
            } else if (!fs.existsSync(appPath) || !/tableCustomizations=\{\[/.test(fs.readFileSync(appPath, "utf-8"))) {
                out(chalk.gray(`  ${customizations.length} panel customization(s) in ${cmsDir}: pass them to <RebaseCMS tableCustomizations={[…]} />.`));
            }
        }
        // The database just read is usually the one being left: a migration's
        // source. DATABASE_URL still names it, so the next `db push` would
        // write the generated tables back into it. Not inside `corabase init
        // --introspect`, where the database is the one the new project runs on.
        if (generatedFiles.length > 0 && parseEnvBoolean(process.env.CORABASE_INIT_SCAFFOLD) !== true && projectEnvNames(envFileUsed, databaseUrl)) {
            out(chalk.yellow(`⚠ DATABASE_URL still points at the database this read (${hostPart}).`));
            out(chalk.gray("  If it is the source of a migration, point DATABASE_URL at the new database before `corabase db push`;"));
            out(chalk.gray("  pushing now writes the generated tables back into the one just introspected."));
        }
        out("");

    } catch (e) {
        outError(chalk.red(`✗ Error introspecting database: ${e instanceof Error ? e.message : String(e)}`));
        process.exit(1);
    } finally {
        await client.end();
    }
}

main().catch((err) => {
    outError(String(err));
    process.exit(1);
});
