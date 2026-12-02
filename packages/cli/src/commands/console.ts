/**
 * CLI command: cora console
 *
 * A Node REPL with the project open — `corabase` (what `openCorabase` from
 * `@corabase/server-postgres` returns: `dataAsAdmin`, `sql`, `withAuth`) and
 * `tables` in scope — or, with `--eval`, one piece of code run and its
 * result printed as JSON.
 *
 * Resolved like `cora db push`: the same project and `.env`, the same
 * database (the managed one started if that is what the project uses), the
 * same `backend/schema` loader — the driver's, spawned in `backend/`. Opening
 * the database changes nothing in it.
 */
import chalk from "chalk";
import path from "path";
import { projectStatePath } from "../utils/project-files";
import { parseCommandArgs, wantsHelp } from "../utils/args";
import { argsFromCommand } from "../utils/command-words";
import { SCHEMA_DIR_FLAG_HELP, refuseMissingSchemaDir, refuseRemovedCollectionsFlag } from "../utils/path-flags";
import { schemaDirArgs } from "../utils/schema-dir";
import { reportSpawnFailure } from "../utils/spawn-error";
import { DEV_DATABASE_KIND_ENV, managedNotices, prepareDatabaseEnv } from "../dev-db/prepare";
import { absolutizeLocalPathArgs, ensureDockerDatabase, resolveDriverCli, spawnDriverCli } from "./db";
import { declaredAdditionalKeys } from "../dev-db/declared-databases";

export const CONSOLE_FLAGS = {
    "--eval": String,
    "-e": "--eval",
    "--schema-dir": String,
    "--database-url": String,
    "--docker": Boolean
} as const;

/** What each long flag above does, for the Options block. */
const CONSOLE_FLAG_HELP: Record<string, string> = {
    "--eval": "Run this code instead of the REPL, print its awaited result as JSON, and exit 1 if it throws",
    "--schema-dir": SCHEMA_DIR_FLAG_HELP,
    "--database-url": "Open this database instead of the project's",
    "--docker": "Use the database from docker compose, starting it if needed"
};

/** Where the REPL keeps its history: the project's own `.corabase/`, which the scaffold ignores. */
export function consoleHistoryPath(projectRoot: string): string {
    return projectStatePath(projectRoot, "console_history");
}

function flagLabel(flag: string): string {
    const aliases = Object.entries(CONSOLE_FLAGS)
        .filter(([, target]) => target === flag)
        .map(([alias]) => alias);
    return [flag, ...aliases].join(", ");
}

export function printConsoleHelp(): void {
    console.log(`
${chalk.bold("cora console")} — Explore the project's data from a REPL

${chalk.green.bold("Usage")}
  cora console [options]

${chalk.green.bold("Options")}
${Object.keys(CONSOLE_FLAG_HELP)
        .map(flag => `  ${chalk.blue(flagLabel(flag).padEnd(22))} ${CONSOLE_FLAG_HELP[flag]}`)
        .join("\n")}

In scope:
  corabase      dataAsAdmin, sql(query, { params }), withAuth(user) → { data }, close()
                (also as rebase, its pre-rename name)
  tables        the project's tables, as their descriptors

Top-level await works. Opening the database changes nothing in it: no table,
role or trigger is created. withAuth runs as the user under row-level security.

${chalk.green.bold("Examples")}
  cora console
  cora console -e "corabase.dataAsAdmin.posts.find({ limit: 5 })"
  cora console -e "(await corabase.withAuth({ uid: 'u1', roles: ['user'] })).data.posts.find()"
  cora console -e "corabase.sql('select count(*) from posts')"
`);
}

export async function consoleCommand(rawArgs: string[]): Promise<void> {
    if (wantsHelp(rawArgs)) {
        printConsoleHelp();
        return;
    }

    // Strictly, before the line is relayed: the driver would otherwise be the
    // first to see a mistyped flag, after a database had been started for it.
    refuseRemovedCollectionsFlag(rawArgs.slice(2), "console");
    const { flags } = parseCommandArgs({
        spec: CONSOLE_FLAGS,
        rawArgs,
        commandWords: 1,
        command: "console",
        maxPositionals: 0
    });

    const resolved = await resolveDriverCli();
    const { projectRoot, backendDir } = resolved;
    refuseMissingSchemaDir(rawArgs, process.cwd(), backendDir, "console");
    await ensureDockerDatabase(projectRoot, rawArgs);

    // With --eval, stdout is the result and nothing else, so it can be piped
    // into `jq`; piped into the REPL, it is the REPL's answers. Either way what
    // the database resolution has to say goes to stderr.
    const say = flags["--eval"] === undefined && process.stdin.isTTY
        ? (line: string) => console.log(chalk.gray(`  ${line}`))
        : (line: string) => console.error(chalk.gray(`  ${line}`));
    const prepared = await prepareDatabaseEnv(projectRoot, {
        flagUrl: flags["--database-url"] ?? null,
        flagDocker: flags["--docker"] === true,
        onProgress: say,
        additionalKeys: declaredAdditionalKeys(projectRoot)
    });
    Object.assign(resolved.env, prepared.env);
    // The database this run resolved, flags included, so the driver words a
    // failure to open it for that one — a managed database that has no free
    // connection is not "is your Postgres running?".
    resolved.env[DEV_DATABASE_KIND_ENV] = prepared.database.kind;
    for (const line of managedNotices(prepared)) say(line);

    const typedArgs = absolutizeLocalPathArgs(argsFromCommand(rawArgs, "console"), process.cwd());
    const childArgs = [
        ...typedArgs,
        ...schemaDirArgs(projectRoot, typedArgs),
        `--history=${consoleHistoryPath(projectRoot)}`
    ];

    try {
        await spawnDriverCli(resolved, childArgs);
    } catch (error) {
        // A child that exited non-zero has already said why, on the terminal it
        // shares — an `--eval` that threw, a database that refused.
        reportSpawnFailure(error);
        process.exit(1);
    }
}
