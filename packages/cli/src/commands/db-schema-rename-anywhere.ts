import { argsFromCommand, commandWords } from "../utils/command-words";
import { UsageError } from "../utils/args";
import { findProjectRoot } from "../utils/project";

/** What {@link runSchemaRenameAnywhere} loads: the CLI's own copy of the Postgres driver. */
export interface SchemaRenameDriver {
    parseSchemaRenameLine(rawArgs: readonly string[]): { databaseUrl?: string };
    schemaRenameCommand(rawArgs: string[]): Promise<void>;
}

/**
 * `cora db schema-rename [--revert] --database-url <url>` outside a project.
 *
 * It is the rollback tool an operator reaches for under pressure, from
 * whatever directory the shell is in, and neither direction reads anything a
 * project holds: the connection string is on the line, and the forward move's
 * request-role check reads only the environment. Inside a project the line
 * goes through the project's own driver, as every `db` command does, so its
 * `.env` and its version decide. Outside one, with the URL on the line, the
 * CLI's own copy of `@corabase/server-postgres` runs it in this process.
 *
 * @returns whether it ran the command; `false` leaves the line to the project path.
 * @throws UsageError for a line the command refuses, before anything connects.
 */
export async function runSchemaRenameAnywhere(
    rawArgs: readonly string[],
    options: { cwd?: string; load?: () => Promise<SchemaRenameDriver> } = {}
): Promise<boolean> {
    const [domain, subcommand] = commandWords(rawArgs, "db");
    if (domain !== "db" || subcommand !== "schema-rename") return false;
    if (findProjectRoot(options.cwd ?? process.cwd())) return false;

    const driver = await (options.load ?? (() => import("@corabase/server-postgres")))();
    const line = argsFromCommand(rawArgs, "db");
    let databaseUrl: string | undefined;
    try {
        databaseUrl = driver.parseSchemaRenameLine(line).databaseUrl;
    } catch (error) {
        if (error instanceof Error) throw new UsageError(error.message);
        throw error;
    }
    if (!databaseUrl) return false;
    await driver.schemaRenameCommand(line);
    return true;
}
