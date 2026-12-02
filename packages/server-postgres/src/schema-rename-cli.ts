/**
 * `cora db schema-rename [--revert]`: the moves that bring a database to the
 * current layout, on their own — the pre-0.40 `rebase` schema to `cora`, and
 * the tables from `cora` to `corabase` — and back, one step per run, for a
 * rollback to 0.41 or 0.39.
 *
 * A provisioning boot, `cora db push` and `cora db migrate` already move a
 * database forward the first time they meet it; this is the same move for a
 * deployment whose servers do not provision (`CORABASE_MIGRATE_ON_BOOT=none`,
 * `provision: false`), or whose connection role may not, and the only way back.
 * The line parser is pure, because `db-command-line.ts` judges every
 * `cora db …` line before the CLI starts a database; the command loads the schema modules only when it runs.
 */
import type arg from "arg";
import chalk from "chalk";

import { parseCommandFlags } from "./cli-flags";
import { out, outError } from "./cli-output";
import { promptConfirm } from "./cli-prompt";
import { redactConnectionPasswords } from "./utils/connection-string";

/** The flags of `cora db schema-rename`. Named `…FLAGS` so the docs verifier reads them. */
export const SCHEMA_RENAME_FLAGS = {
    "--database-url": String,
    "--revert": Boolean,
    "--yes": Boolean,
    "-y": "--yes"
} satisfies arg.Spec;

export interface SchemaRenameLine {
    revert: boolean;
    yes: boolean;
    /** `--database-url`, relayed by the CLI or passed to the driver directly. */
    databaseUrl?: string;
}

/** Parse `["db", "schema-rename", …]`. Throws, with nothing run, on a stray word or an undeclared flag. */
export function parseSchemaRenameLine(rawArgs: readonly string[]): SchemaRenameLine {
    const args = parseCommandFlags(SCHEMA_RENAME_FLAGS, [...rawArgs.slice(2)], "db schema-rename");
    if (args._.length > 0) {
        throw new Error(
            `\`cora db schema-rename\` takes no argument "${redactConnectionPasswords(args._[0])}". Nothing was run.`
        );
    }
    const databaseUrl = args["--database-url"];
    return { revert: args["--revert"] === true, yes: args["--yes"] === true, ...(databaseUrl ? { databaseUrl } : {}) };
}

/**
 * `cora db schema-rename [--revert] [--yes]`. Closes the connection it opened
 * before it returns, so a caller running it in its own process — the CLI,
 * outside a project — exits when it is done.
 */
export async function schemaRenameCommand(rawArgs: string[]): Promise<void> {
    const line = parseSchemaRenameLine(rawArgs);
    try {
        await runSchemaRename(line);
    } finally {
        const { closeAppClients } = await import("./cli-helpers");
        await closeAppClients();
    }
}

async function runSchemaRename(line: SchemaRenameLine): Promise<void> {
    const databaseUrl = line.databaseUrl || process.env.DATABASE_URL || process.env.ADMIN_CONNECTION_STRING;
    if (!databaseUrl) {
        outError(chalk.red("✗ DATABASE_URL is not set. Make sure your .env file is configured."));
        process.exit(1);
    }
    const { withAppClient } = await import("./cli-helpers");
    const {
        assertLegacySchemaMovable,
        assertTablesMovable,
        LegacySchemaOwnerRequiredError,
        moveLegacySchema,
        moveTablesToCorabase,
        readCoraSchemaState,
        readTableSchemaState,
        revertCoraSchema,
        revertTablesToCora,
        syncCompatSchema,
        TableMoveRightsError,
        TableSchemaConflictError
    } = await import("./schema/legacy-schema");
    const { assertCoraRequestRoleReachable } = await import("./security/legacy-roles");
    const { AppRoleSetupError } = await import("./security/rls-enforcement");
    const { cliRlsSettings } = await import("./security/rls-settings");

    out("");
    out(chalk.bold(`  cora db schema-rename${line.revert ? " --revert" : ""}`));
    out("");

    await withAppClient(databaseUrl, async (client) => {
        const run = async (text: string) => (await client.query(text)).rows as Record<string, unknown>[];
        const facts = await readCoraSchemaState(run);
        const tables = facts.state === "legacy" ? undefined : await readTableSchemaState(run);

        if (!line.revert) {
            if (facts.state !== "legacy" && tables?.state !== "pending") {
                out(chalk.green(`  ✓ This database is already on the corabase and cora schemas${facts.state === "fresh" ? " (or has neither yet)" : ""}. Nothing to do.`));
                if (facts.state === "current") await syncCompatSchema(run);
                return;
            }
            try {
                if (facts.state === "legacy") {
                    await assertLegacySchemaMovable(run);
                    // The declared and environment settings only: what the database
                    // recorded is the old default, which is what is moving.
                    await assertCoraRequestRoleReachable(run, cliRlsSettings(undefined));
                } else {
                    await assertTablesMovable(run);
                }
            } catch (err) {
                if (err instanceof LegacySchemaOwnerRequiredError || err instanceof TableMoveRightsError || err instanceof TableSchemaConflictError) {
                    const [headline, ...rest] = err.message.split("\n");
                    outError(chalk.red(`  ✗ ${headline}`));
                    outError(chalk.gray(rest.join("\n").trim().replace(/^/gm, "    ")));
                    process.exitCode = 1;
                    return;
                }
                if (!(err instanceof AppRoleSetupError)) throw err;
                outError(chalk.red(`  ✗ ${err.message.slice(0, -err.instructions.length).trimEnd()}`));
                outError(chalk.gray(err.instructions));
                process.exitCode = 1;
                return;
            }
            if (facts.state === "legacy") {
                const moved = await moveLegacySchema(run);
                out(chalk.green(`  ✓ Moved the rebase schema to cora. ${moved.views.length} compatibility view(s) keep the rebase names working.`));
                try {
                    await assertTablesMovable(run);
                } catch (err) {
                    if (!(err instanceof TableMoveRightsError || err instanceof TableSchemaConflictError)) throw err;
                    const [headline, ...rest] = err.message.split("\n");
                    outError(chalk.red(`  ✗ ${headline}`));
                    outError(chalk.gray(rest.join("\n").trim().replace(/^/gm, "    ")));
                    process.exitCode = 1;
                    return;
                }
            }
            const result = await moveTablesToCorabase(run);
            out(chalk.green(
                `  ✓ Moved ${result.objects.length} table(s) and other data objects from cora to corabase; the SQL functions stay in cora. ` +
                `${result.rewritten.length} function bod${result.rewritten.length === 1 ? "y" : "ies"} rewritten, ` +
                `${result.views.length} compatibility view(s) keep cora.<table> working.`
            ));
            out(chalk.gray("    The next boot moves the request role and writes the policies against corabase."));
            return;
        }

        if (facts.state === "legacy" || facts.state === "fresh") {
            out(chalk.green("  ✓ This database is not on the cora schema. Nothing to revert."));
            return;
        }
        // One step back per run: from the corabase layout to 0.41's, and from
        // there to 0.39's.
        const toCora = await (async () => {
            const [row] = await run("SELECT to_regnamespace('corabase') IS NOT NULL AS present");
            return row?.present === true;
        })();
        if (toCora) {
            out("  This moves the tables back to the cora schema, for a runtime of 0.40 or 0.41:");
            out(chalk.gray("    • drops the cora.<table> compatibility views (refused, naming them, if anything of yours depends on one)"));
            out(chalk.gray("    • moves every table and other data object from corabase back to cora, rewrites the function bodies that name them"));
            out(chalk.gray("    • lowers the auth schema stamp to 3 and drops the corabase schema"));
            out(chalk.gray("  A runtime of this release started afterwards moves it forward again: stop them first."));
            out(chalk.gray("  Run it again afterwards to go on back to the rebase schema of 0.39."));
        } else {
            out("  This moves the database back to the rebase schema, for a runtime of 0.39 or earlier:");
            out(chalk.gray("    • drops the rebase compatibility schema (refused, naming them, if anything of yours depends on it)"));
            out(chalk.gray("    • renames cora to rebase, lowers the auth schema stamp to 2"));
            out(chalk.gray("    • puts back the request roles the previous release recorded"));
            out(chalk.gray("  A runtime of 0.40 or later started afterwards moves it forward again: stop them first."));
        }
        out("");
        if (!line.yes) {
            if (!process.stdin.isTTY) {
                outError(chalk.red("  ✗ Nothing was changed: there is no terminal to confirm on. Re-run with --yes."));
                process.exitCode = 1;
                return;
            }
            const prompt = toCora ? "  Type 'yes' to move the tables back to cora: " : "  Type 'yes' to move this database back to rebase: ";
            if (!(await promptConfirm(chalk.yellow(prompt)))) {
                out(chalk.gray("  Aborted. No changes were made."));
                return;
            }
        }
        try {
            const result = toCora ? await revertTablesToCora(run) : await revertCoraSchema(run);
            if (result.reverted) {
                out(chalk.green(toCora
                    ? "  ✓ The tables are in the cora schema again. Deploy 0.41 now, or run --revert again for 0.39."
                    : "  ✓ This database is on the rebase schema again. Deploy the previous release now."));
            } else {
                out(chalk.green(`  ✓ Nothing to revert: ${result.reason ?? "no change needed"}.`));
            }
        } catch (err) {
            outError(chalk.red(`  ✗ Nothing was changed: ${err instanceof Error ? err.message : String(err)}`));
            const detail = err instanceof Error && "detail" in err && typeof err.detail === "string" ? err.detail : undefined;
            if (detail) outError(chalk.gray(`    ${detail.replace(/\n/g, "\n    ")}`));
            process.exitCode = 1;
        }
    });
}
