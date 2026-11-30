import chalk from "chalk";
import arg from "arg";
import { errorClass, isEnabled, recordEvent } from "./telemetry";
import { failAsJson, findProjectRoot, requireProjectRoot, wantsJsonOutput } from "./utils/project";
import { parseCommandArgs, UsageError } from "./utils/args";
import { refuseRemovedCollectionsFlag } from "./utils/path-flags";
import { unknownCommand } from "./utils/unknown-command";
import { cliVersion } from "./utils/version";
import { installReleaseNotice } from "./release-notice";
import path from "path";

/**
 * Silence dotenv's own banner, for this process and everything it spawns.
 *
 * dotenv 17 prints `injected env (13) from .env // tip: ◈ encrypted .env
 * [www.dotenvx.com]` on every `config()` — a third-party advertisement that
 * appeared in `corabase dev`, `corabase build` and, because `corabase start` loads
 * the same way, in production server logs. `DOTENV_CONFIG_QUIET` is dotenv's
 * documented switch (`lib/main.js` reads it before `options.quiet`), and
 * setting it in `process.env` also reaches the backend, Vite and Atlas child
 * processes, which inherit it. Errors are unaffected — `quiet` gates the
 * success banner only.
 *
 * Not forced: an explicit `DOTENV_CONFIG_QUIET=false` still turns it back on.
 */
function silenceDotenvBanner(): void {
    if (process.env.DOTENV_CONFIG_QUIET === undefined) {
        process.env.DOTENV_CONFIG_QUIET = "true";
    }
}

/**
 * The flags that mean the same thing wherever they appear.
 *
 * `--debug` is in here even though this file does not act on it: it is
 * implemented one level up, in `bin/rebase.js`, which prints the stack of a
 * failed command instead of the one-line message. That is exactly why it went
 * missing from the help for as long as it did — the flag lived in the
 * launcher, the Options block lived here, and neither knew about the other.
 * Declaring it here puts both under one spec, which `cli.test.ts` holds
 * against the printed help.
 *
 * Exported for that test.
 */
export const ROOT_FLAGS = {
    "--version": Boolean,
    "--help": Boolean,
    "--debug": Boolean,
    "-v": "--version",
    "-h": "--help"
} as const;

/**
 * Every command the dispatch below answers and the help lists. Declared as a
 * literal under this name: `help-coverage.test.ts`, `printed-commands.test.ts`
 * and the docs verifier read it out of this file's source.
 */
const namespacedCommands = ["init", "schema", "db", "console", "dev", "build", "start", "auth", "doctor", "verify", "skills", "api-keys", "storage", "cloud", "apps", "eject", "generate", "generate-sdk", "telemetry", "resources", "status", "upgrade", "migrate", "normalize-imports", "api", "data", "users", "cron", "logs", "functions", "rls", "mcp"];

/** The words a command group dispatches, and the other spellings it accepts for them. */
interface CommandVocabulary {
    subcommands: readonly string[];
    aliases: Readonly<Record<string, string>>;
}

const NO_VOCABULARY: CommandVocabulary = { subcommands: [], aliases: {} };

/**
 * The subcommands each command group dispatches, from the lists those groups
 * dispatch on. A command absent from here takes no subcommand.
 *
 * Read from the group's own module, which is loaded here rather than at
 * startup: every command module is imported when its command runs (see
 * {@link dispatch}), and this is only ever asked about the command being run,
 * whose module the dispatch is about to load anyway.
 */
async function commandVocabulary(command: string): Promise<CommandVocabulary> {
    switch (command) {
        case "schema": return { subcommands: (await import("./commands/schema")).SCHEMA_SUBCOMMANDS, aliases: {} };
        case "db": return { subcommands: (await import("./commands/db")).DB_SUBCOMMANDS, aliases: {} };
        case "auth": return { subcommands: (await import("./commands/auth")).AUTH_SUBCOMMANDS, aliases: {} };
        case "skills": return { subcommands: (await import("./commands/skills")).SKILLS_SUBCOMMANDS, aliases: {} };
        case "api-keys": return { subcommands: (await import("./commands/api-keys")).API_KEYS_SUBCOMMANDS, aliases: {} };
        case "storage": return { subcommands: (await import("./commands/storage")).STORAGE_SUBCOMMANDS, aliases: {} };
        case "data": return { subcommands: (await import("./commands/data")).DATA_SUBCOMMANDS, aliases: {} };
        case "users": return { subcommands: (await import("./commands/users")).USERS_SUBCOMMANDS, aliases: {} };
        case "cron": return { subcommands: (await import("./commands/cron")).CRON_SUBCOMMANDS, aliases: {} };
        case "functions": return { subcommands: (await import("./commands/functions")).FUNCTIONS_SUBCOMMANDS, aliases: {} };
        case "rls": return { subcommands: (await import("./commands/rls")).RLS_SUBCOMMANDS, aliases: {} };
        case "mcp": return { subcommands: (await import("./commands/mcp")).MCP_SUBCOMMANDS, aliases: {} };
        case "apps": return { subcommands: (await import("./commands/apps")).APPS_SUBCOMMANDS, aliases: {} };
        case "telemetry": return { subcommands: (await import("./commands/telemetry")).TELEMETRY_SUBCOMMANDS, aliases: {} };
        case "generate": return { subcommands: (await import("./commands/generate-view")).GENERATE_SUBCOMMANDS, aliases: {} };
        case "migrate": return { subcommands: (await import("./commands/migrate")).MIGRATE_SUBCOMMANDS, aliases: {} };
        case "cloud": {
            const cloud = await import("./commands/cloud");
            return { subcommands: cloud.CLOUD_GROUP_NAMES, aliases: cloud.GROUP_ALIASES };
        }
        default: return NO_VOCABULARY;
    }
}

/**
 * The subcommand in the words after a command, read against the subcommands the
 * group dispatches.
 *
 * The first word that is not a flag is not always the subcommand: after a flag
 * that takes a value it is that value. `corabase db --schema-dir ./s push` was
 * refused as an unknown db command `./s`, `corabase api-keys --name ci create` as
 * one called `ci`, and `corabase skills --agent claude install` as `claude` —
 * lines every one of those commands parses happily once it is reached.
 *
 * Which flags take a value is not known at this level, so the vocabulary decides
 * instead: a word the group dispatches is the subcommand; a word straight after
 * a flag (and not glued to it with `=`) may be that flag's value and is passed
 * over. When no word is a known subcommand, the first word is returned as
 * before, so a typo — `corabase db psuh`, `corabase db --dry-run psuh` — still
 * reaches the group and is refused by name. A command with no vocabulary keeps
 * the first word.
 *
 * Exported for its tests.
 */
export function resolveSubcommand(after: readonly string[], known: readonly string[]): string | undefined {
    const words = after.filter(token => !token.startsWith("-"));
    if (known.length === 0) return words[0];
    for (let i = 0; i < after.length; i++) {
        const token = after[i];
        if (token.startsWith("-")) continue;
        if (known.includes(token)) return token;
        const previous = after[i - 1];
        const mayBeAValue = previous !== undefined && previous.startsWith("-") && !previous.includes("=");
        if (!mayBeAValue) return token;
    }
    return words[0];
}

/**
 * The command and subcommand words as `cli.error` may send them: each one is a
 * word this CLI dispatches, `"none"` when nothing was typed, or `"other"`.
 *
 * The words come from what was typed, and what is typed after a command is
 * only sometimes a subcommand. `corabase init acme-payroll-internal`, `rebase
 * cloud --project acme-prod deploy` and `corabase db psuh` put a project name, a
 * slug and a typo in the subcommand's position — the consent screen promises
 * "never project names", and `sanitize` cannot tell one of those from a
 * subcommand because neither has a separator in it. So the words are held
 * against the vocabulary here, where it is known, and nothing else survives.
 *
 * Exported for `cli.test.ts`.
 */
export async function telemetryCommandWords(
    command: string | undefined,
    subcommand: string | undefined
): Promise<{ command: string; subcommand: string }> {
    if (!command) return { command: "none", subcommand: "none" };
    const dispatched = namespacedCommands.includes(command) || command === "__dev-db-daemon";
    if (!dispatched) return { command: "other", subcommand: subcommand ? "other" : "none" };

    if (!subcommand) return { command, subcommand: "none" };
    if (subcommand === "--help") return { command, subcommand };
    const { subcommands, aliases } = await commandVocabulary(command);
    const canonical = aliases[subcommand] ?? subcommand;
    return { command, subcommand: subcommands.includes(canonical) ? canonical : "other" };
}

export async function entry(args: string[]) {
    silenceDotenvBanner();

    const parsedArgs = arg(
        { ...ROOT_FLAGS },
        {
            argv: args.slice(2),
            permissive: true
        }
    );

    if (parsedArgs["--version"]) {
        console.log(cliVersion());
        return;
    }

    // `permissive: true` is load-bearing here — each command parses its own
    // flags, so this parser must pass anything it does not recognise through
    // rather than reject it. The cost is that `arg` puts those flags into `_`,
    // mixed in with the positionals: for `corabase cloud --json storage create`,
    // `_` is ["cloud", "--json", "storage", "create"] and the subcommand read as
    // "--json". Skip the flags when naming the command and its subcommand.
    //
    // A flag that takes a value leaves the value behind as a bare token, and
    // which flags take values is a fact only the individual command knows — for
    // `db` and `schema`, only the database driver's own CLI. So the subcommand
    // is named against the group's vocabulary instead: see `resolveSubcommand`.
    // `cloud` resolves its own group and action against the family's flag
    // specs — `positionals()` in commands/cloud/index.ts.
    const commandAt = parsedArgs._.findIndex(a => !a.startsWith("-"));
    const command = commandAt === -1 ? undefined : parsedArgs._[commandAt];
    const subcommand = command === undefined
        ? undefined
        : resolveSubcommand(parsedArgs._.slice(commandAt + 1), (await commandVocabulary(command)).subcommands);

    // "Corabase X is out", printed as the process exits — see release-notice.ts.
    // A notice is never worth a failed command, so nothing here may throw.
    try {
        installReleaseNotice({ command, current: cliVersion(), inProject: findProjectRoot() !== null });
    } catch {
        // ignored
    }

    // Show global help only when no command given, or --help with no recognized command
    if (!command || (parsedArgs["--help"] && !namespacedCommands.includes(command))) {
        printHelp();
        return;
    }

    // For a namespaced command, `--help` becomes the subcommand *only when the
    // user did not name one*. `corabase db --help` wants the db help; `rebase
    // cloud env --help` wants env's, and overwriting "env" with "--help" was
    // what made every `corabase cloud <group> --help` print the same index page —
    // the group never reached the dispatcher. Seven cloud modules declare their
    // own `"--help": Boolean` and none of it could run, so ~44 flags had no way
    // to be listed.
    //
    // A group still gets its `--help` in `rawArgs` either way, so a handler that
    // parses its own flags sees the request whichever branch this takes.
    const effectiveSubcommand = parsedArgs["--help"] && !subcommand ? "--help" : subcommand;

    try {
        await dispatch(command, effectiveSubcommand, args, parsedArgs, namespacedCommands);
    } catch (error) {
        // What failed, never why. `cli.error` records the command that threw and
        // a classification of the error — never its message, and never anything
        // derived from one. The consent screen promises "no project names,
        // paths, schemas, URLs or error messages", and a failure is exactly
        // where those leak: a message is usually a path, a connection string or
        // a column name. Which command fails, and how often, is the signal
        // worth having and costs none of that.
        //
        // The classification is `errorClass`, not `error.constructor.name`.
        // Both are safe, but the constructor name is almost always the useless
        // half of the answer: Node reports a refused connection, a missing file
        // and a permission denial all as plain `Error` carrying a `code`, so
        // every ECONNREFUSED, ENOENT and EACCES arrived here as the word
        // "Error" and the one question this event exists to answer — what is
        // actually going wrong out there — had no answer in the data.
        // `errorClass` prefers the `code` and falls back to the name, and it
        // is already the classifier the payload contract is written around.
        //
        // `recordEvent` is fire-and-forget and swallows its own failures, but it
        // is awaited so a short-lived CLI does not exit before the request is
        // made. The error is re-thrown untouched — `bin/rebase.js` owns how a
        // failure is printed and what the exit code is.
        //
        // The command words go through `telemetryCommandWords`, never raw: a
        // word typed after a command is as often a project name or a typo as a
        // subcommand, and neither has a separator for `sanitize` to catch.
        await recordEvent("cli.error", {
            ...(await telemetryCommandWords(command, effectiveSubcommand)),
            error_type: errorClass(error),
            usage: Boolean(error && typeof error === "object" && (error as { isUsageError?: unknown }).isUsageError)
        }, { projectRoot: process.cwd() });
        // The one failure printed here rather than by `bin/rebase.js`: a caller
        // that asked for `--json` is promised one JSON value on stdout on every
        // exit, and a mistyped flag (`corabase status --json --bogus`) left stdout
        // empty — an agent parsing it unconditionally got an empty-input error
        // instead of the reason.
        if (error instanceof UsageError && wantsJsonOutput(args)) {
            failAsJson(error.message, "usage", `Run \`corabase ${command} --help\` for the flags it takes.`);
        }
        throw error;
    }
}

/**
 * The dispatch, lifted out of {@link entry} so the whole of it sits inside one
 * `try`. Inlining the switch there would have put the `catch` around the flag
 * parsing too, which throws its own usage errors before a command is even named.
 *
 * Each command's module is imported here, when its command runs. Imported at
 * the top of this file, every invocation (`corabase --version` and `--help`
 * included, and the CLI `corabase dev` re-runs for itself) loaded all of them:
 * inquirer, execa, the SDK client, the code generator and the server
 * packages, 231 modules and 125–144 ms before the first line of output.
 */
async function dispatch(
    command: string | undefined,
    effectiveSubcommand: string | undefined,
    args: string[],
    parsedArgs: Record<string, unknown>,
    namespacedCommands: string[]
): Promise<void> {
    switch (command) {
        // Hidden: the managed development database's own process, spawned by
        // `ensureManagedDatabase` re-invoking this CLI. Not in
        // `namespacedCommands` and not in the help, because it is never typed
        // by a person — it exists so the daemon resolves the same way from
        // `src` under tsx and from a bundled `dist`.
        case "__dev-db-daemon": {
            const { parseDaemonArgs, runDaemon } = await import("./dev-db/daemon-entry");
            await runDaemon(parseDaemonArgs(args));
            // Deliberately no `break`-and-return: the daemon owns this process
            // from here and exits through its own signal handlers.
            return;
        }

        case "init": {
            const { createRebaseApp } = await import("./commands/init");
            await createRebaseApp(args);
            break;
        }

        case "generate-sdk": {
            // Strict, and parsed from the whole line rather than `slice(3)`.
            // Permissive parsing turned a typo into silence: `rebase
            // generate-sdk --ouput ./sdk` wrote the SDK to the default path and
            // said nothing, so the next build imported a stale one. And the
            // fixed slice meant `corabase --debug generate-sdk -o ./sdk` read
            // `generate-sdk` as the first token of the flag line, dropping the
            // flags entirely. `parseCommandArgs` fixes both: it consumes flags
            // wherever they appear and rejects the ones nobody declared.
            refuseRemovedCollectionsFlag(args.slice(2), "generate-sdk");
            const { flags: sdkArgs, help: sdkHelp } = parseCommandArgs({
                spec: {
                    // `--schema-dir`, as every command that reads the tables spells it.
                    "--schema-dir": String,
                    "--output": String,
                    // The alias `build`, `cloud env pull` and `db backup` carry.
                    // Two names for one concept across one CLI is a thing you
                    // have to remember rather than know.
                    "--out": "--output",
                    "--from": String,
                    "--token": String,
                    "--register": Boolean,
                    "-o": "--output"
                },
                rawArgs: args,
                commandWords: 1,
                command: "generate-sdk",
                maxPositionals: 0
            });
            // Defaults hang off the project root, not the cwd. A default schema
            // directory relative to wherever you happen to be standing meant
            // `corabase generate-sdk` worked from the repository root and threw
            // "directory not found" one directory down — from
            // `backend/`, from `frontend/`, from anywhere a developer actually
            // sits — while `corabase db push` and `corabase dev` worked from all of
            // them. An explicitly passed path still resolves against the cwd,
            // which is where the person typing it means it.
            const sdkRoot = sdkHelp ? process.cwd() : requireProjectRoot();
            const { generateSdkCommand } = await import("./commands/generate_sdk");
            await generateSdkCommand({
                schemaDir: sdkArgs["--schema-dir"]
                    || (sdkHelp ? sdkRoot : (await import("./utils/schema-dir")).resolveSchemaDir(sdkRoot)),
                output: sdkArgs["--output"] || path.join(sdkRoot, "generated/sdk"),
                from: sdkArgs["--from"],
                token: sdkArgs["--token"],
                register: sdkArgs["--register"],
                projectRoot: sdkHelp ? undefined : sdkRoot,
                help: sdkHelp,
                cwd: process.cwd()
            });
            break;
        }

        case "schema": {
            const { schemaCommand } = await import("./commands/schema");
            await schemaCommand(effectiveSubcommand, args);
            break;
        }

        case "db": {
            const { dbCommand } = await import("./commands/db");
            await dbCommand(effectiveSubcommand, args);
            break;
        }

        case "console": {
            const { consoleCommand } = await import("./commands/console");
            await consoleCommand(args);
            break;
        }

        case "dev": {
            const { devCommand } = await import("./commands/dev");
            await devCommand(args);
            break;
        }

        case "normalize-imports": {
            const { normalizeImportsCommand } = await import("./commands/normalize-imports");
            await normalizeImportsCommand(args);
            break;
        }
        case "build": {
            const { buildCommand } = await import("./commands/build");
            await buildCommand(args);
            break;
        }

        case "start": {
            const { startCommand } = await import("./commands/start");
            await startCommand(args);
            break;
        }

        case "upgrade": {
            const { upgradeCommand } = await import("./commands/upgrade");
            await upgradeCommand(args);
            break;
        }

        case "migrate": {
            const { migrateCommand } = await import("./commands/migrate");
            await migrateCommand(effectiveSubcommand, args);
            break;
        }

        case "apps": {
            const { appsCommand } = await import("./commands/apps");
            await appsCommand(effectiveSubcommand, args);
            break;
        }

        case "generate": {
            const { generateCommand } = await import("./commands/generate-view");
            await generateCommand(effectiveSubcommand, args);
            break;
        }

        case "eject": {
            const { ejectCommand } = await import("./commands/eject");
            await ejectCommand(args);
            break;
        }

        case "auth": {
            const { authCommand } = await import("./commands/auth");
            await authCommand(effectiveSubcommand, args);
            break;
        }

        case "status": {
            const { statusCommand } = await import("./commands/status");
            await statusCommand(args);
            break;
        }
        case "resources": {
            const { resourcesCommand } = await import("./commands/resources");
            await resourcesCommand(args);
            break;
        }
        case "doctor": {
            const { doctorCommand } = await import("./commands/doctor");
            await doctorCommand(args);
            break;
        }

        case "verify": {
            const { verifyCommand } = await import("./commands/verify");
            await verifyCommand(args);
            break;
        }

        case "skills": {
            const { skillsCommand } = await import("./commands/skills");
            await skillsCommand(effectiveSubcommand, args);
            break;
        }

        case "api-keys": {
            const { apiKeysCommand } = await import("./commands/api-keys");
            await apiKeysCommand(effectiveSubcommand, args);
            break;
        }

        case "storage": {
            const { storageCommand } = await import("./commands/storage");
            await storageCommand(effectiveSubcommand, args);
            break;
        }

        case "cloud": {
            const { cloudCommand } = await import("./commands/cloud");
            await cloudCommand(effectiveSubcommand, args);
            break;
        }

        case "telemetry": {
            const { telemetryCommand } = await import("./commands/telemetry");
            await telemetryCommand(args);
            break;
        }

        case "api": {
            const { apiCommand } = await import("./commands/api");
            await apiCommand(args);
            break;
        }

        case "data": {
            const { dataCommand } = await import("./commands/data");
            await dataCommand(effectiveSubcommand, args);
            break;
        }

        case "users": {
            const { usersCommand } = await import("./commands/users");
            await usersCommand(effectiveSubcommand, args);
            break;
        }

        case "cron": {
            const { cronCommand } = await import("./commands/cron");
            await cronCommand(effectiveSubcommand, args);
            break;
        }

        case "logs": {
            const { logsCommand } = await import("./commands/logs");
            await logsCommand(args);
            break;
        }

        case "functions": {
            const { functionsCommand } = await import("./commands/functions");
            await functionsCommand(effectiveSubcommand, args);
            break;
        }

        case "rls": {
            const { rlsCommand } = await import("./commands/rls");
            await rlsCommand(effectiveSubcommand, args);
            break;
        }

        case "mcp": {
            const { mcpCommand } = await import("./commands/mcp");
            await mcpCommand(effectiveSubcommand, args);
            break;
        }

        default:
            // One line, with the correction, and no screen of help after it: the
            // sentence that says what happened must not scroll off the top of a
            // CI log. `namespacedCommands` is the dispatch itself, so the
            // suggestion can never name a command that is not there.
            //
            // A mistyped command must not look like success to a shell or CI.
            //
            // And a word that is a whole cloud command — `corabase deploy` — is
            // named as one: `cloud deploy`.
            unknownCommand(command, namespacedCommands, "", { cloud: (await import("./commands/cloud")).CLOUD_GROUP_NAMES });
    }
}

/** The global help. Exported so its Options block can be held against {@link ROOT_FLAGS}. */
export function printHelp() {
    console.log(`
${chalk.bold("Corabase CLI")} — Developer tools for Corabase projects

${chalk.green.bold("Usage")}
  corabase ${chalk.blue("<command>")} [options]

${chalk.green.bold("Commands")}
  ${chalk.blue.bold("init")}                    Create a new Corabase project
  ${chalk.blue.bold("dev")}                     Start the development server
  ${chalk.blue.bold("build")}                   Build the apps declared in corabase.json into a bundle
  ${chalk.blue.bold("normalize-imports")}       Complete compiled output's relative imports for Node ESM
  ${chalk.blue.bold("start")}                   Run the built bundle, as a deployment does ${chalk.gray("(in the NODE_ENV you set)")}
  ${chalk.blue.bold("upgrade")}                 Move every @corabase package to one release, then install
  ${chalk.blue.bold("migrate collections-to-tables")} config/collections → backend/schema, SQL-checked
  ${chalk.blue.bold("migrate sdk-calls")}       Rewrite your own code for the table renames (data.table, rule keys)
  ${chalk.blue.bold("apps list")}               Show the apps this repository declares
  ${chalk.blue.bold("apps add admin")}          Add the admin panel to a headless project ${chalk.gray("(--path /admin)")}

${chalk.green.bold("Schema")}
  ${chalk.blue.bold("schema generate")}         Generate the Drizzle schema from backend/schema
  ${chalk.blue.bold("schema introspect")}       Introspect database → defineTable modules in backend/schema
  ${chalk.blue.bold("schema stale")}            Report generated schema files the tables have moved past
  ${chalk.blue.bold("schema show")} ${chalk.gray("[table]")}     The tables and their columns ${chalk.gray("(--remote: as a running server serves them)")}
  ${chalk.blue.bold("schema")} ${chalk.gray("--help")}           Show schema command help

${chalk.green.bold("Database")}
  ${chalk.blue.bold("db push")}                 Apply schema directly to database ${chalk.gray("(dev)")}
  ${chalk.blue.bold("db generate")}             Generate SQL migration files
  ${chalk.blue.bold("db migrate")}              Run pending migrations
  ${chalk.blue.bold("db pull")}                 Copy another database into local development
  ${chalk.blue.bold("db branch")}               Create, list, switch and delete database branches
  ${chalk.blue.bold("db stop")}                 Stop the managed development database ${chalk.gray("(data is kept)")}
  ${chalk.blue.bold("db reset")}                Delete the managed development database and start over
  ${chalk.blue.bold("db")} ${chalk.gray("--help")}               Backup, restore, and every flag

${chalk.green.bold("Explore")}
  ${chalk.blue.bold("console")}                 A REPL with the project's data in scope ${chalk.gray("(-e <code> runs one snippet)")}

${chalk.green.bold("Generate")}
  ${chalk.blue.bold("generate view")} ${chalk.gray("<slug>")}    Scaffold a custom admin screen ${chalk.gray("(--collection: a record tab)")}
  ${chalk.blue.bold("generate-sdk")}            Generate a typed TypeScript SDK from the tables

${chalk.green.bold("A running app")}  ${chalk.gray("(corabase dev, --url <server>, or --project <slug> on Corabase Cloud)")}
  ${chalk.blue.bold("api")} ${chalk.gray("[METHOD] <path>")}     Send any request to the app's API with the project's credential
  ${chalk.blue.bold("data")} ${chalk.gray("<action>")}           Rows: query, get, count, insert, update, delete, import, watch
  ${chalk.blue.bold("users")} ${chalk.gray("<action>")}          Accounts: list, create, roles, reset-password, guests
  ${chalk.blue.bold("cron")} ${chalk.gray("<action>")}           Scheduled jobs: list, logs, run now, enable, disable
  ${chalk.blue.bold("logs")}                    The server's log, once or followed ${chalk.gray("(-f)")}
  ${chalk.blue.bold("functions")} ${chalk.gray("<action>")}      Your backend/functions routes: list, invoke
  ${chalk.blue.bold("rls simulate")}            What another role, user or key would see

${chalk.green.bold("Auth")}
  ${chalk.blue.bold("auth reset-password")}     Reset a user's password
  ${chalk.blue.bold("auth login")}              Sign in to a running app as a person ${chalk.gray("(for rls simulate, --session)")}
  ${chalk.blue.bold("auth emails")}             The development mailbox: captured sign-in and reset links
  ${chalk.blue.bold("auth")} ${chalk.gray("--help")}             Show auth command help

${chalk.green.bold("Diagnostics")}
  ${chalk.blue.bold("status")}                  Show every resource and whether its variables are set
  ${chalk.blue.bold("doctor")}                  Detect schema drift between tables, generated schema, and DB
  ${chalk.blue.bold("verify")}                  Check tables, RLS coverage and migrations ${chalk.gray("(CI + agent hooks)")}
  ${chalk.blue.bold("resources")}               List the databases, buckets and topics this project declares

${chalk.green.bold("Take ownership")}
  ${chalk.blue.bold("eject")}                   Own the server process and the image ${chalk.gray("(one-way)")}

${chalk.green.bold("AI agents")}
  ${chalk.blue.bold("mcp connect")}             Connect Claude, Cursor or VS Code to the app's MCP server
  ${chalk.blue.bold("skills install")}          Install Corabase agent skills for your AI coding assistant

${chalk.green.bold("API Keys")}
  ${chalk.blue.bold("api-keys list")}           List the service API keys: kind, scopes, roles
  ${chalk.blue.bold("api-keys get")} ${chalk.gray("<id>")}       Show one key
  ${chalk.blue.bold("api-keys create")}         Create a service key holding the scopes you name
  ${chalk.blue.bold("api-keys update")} ${chalk.gray("<id>")}    Change a key's scopes, roles, limit or expiry
  ${chalk.blue.bold("api-keys revoke")}         Revoke an API key
  ${chalk.blue.bold("api-keys scopes")}         List the scopes a key can hold
  ${chalk.blue.bold("api-keys")} ${chalk.gray("--help")}         Show API key command help

${chalk.green.bold("Stored files")}
  ${chalk.blue.bold("storage orphans")}         List the stored files no row names ${chalk.gray("(--delete to delete)")}
  ${chalk.blue.bold("storage move")}            Copy a folder of files to another storage source

${chalk.green.bold("Usage sharing")}
  ${chalk.blue.bold("telemetry")}               Anonymous usage sharing (opt-in, off by default)

${chalk.green.bold("Corabase Cloud")}
  ${chalk.blue.bold("cloud login")}             Sign in to the hosted control plane
  ${chalk.blue.bold("cloud link")}              Link this directory to a cloud project
  ${chalk.blue.bold("cloud deploy")}            Deploy the linked project + stream logs
  ${chalk.blue.bold("cloud tokens create")}     A token for CI and agents ${chalk.gray("(used as CORABASE_TOKEN)")}
  ${chalk.blue.bold("cloud")} ${chalk.gray("--help")}            Show all cloud commands

${chalk.green.bold("Options")}
  ${chalk.blue("--version, -v")}   Show version number
  ${chalk.blue("--help, -h")}      Show this help message
  ${chalk.blue("--debug")}         Print the stack trace when a command fails ${chalk.gray("(or CORABASE_DEBUG=1)")}

${chalk.gray("Documentation: https://corabase.dev/docs")}
${telemetryNotice()}`);
}

/**
 * One line about usage sharing, in the global help.
 *
 * Every other tool that collects anything prints a first-run notice. Ours asks
 * at the end of `corabase init` — but someone who installs the CLI and never runs
 * `init`, or who joins a project someone else scaffolded, would otherwise never
 * learn the subsystem exists. This is the cheapest place to close that: the
 * help is what an unfamiliar user reads first.
 *
 * It states the current setting rather than a generic sentence, so it is also
 * the fastest answer to "is this thing on?".
 */
function telemetryNotice(): string {
    const sharing = isEnabled();
    return chalk.gray(
        `Usage sharing: ${sharing ? "on" : "off"} — ${chalk.cyan("corabase telemetry")} to inspect or change\n`
    );
}
