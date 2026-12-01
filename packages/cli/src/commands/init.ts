import inquirer from "inquirer";
import chalk from "chalk";
import path from "path";
import fs from "fs";
import net from "net";
import { promisify } from "util";
import { execa } from "execa";
import { cp } from "fs/promises";
import { fileURLToPath } from "url";
import crypto from "crypto";
import { detectPackageManager, getPMCommands } from "../utils/package-manager";
import { cliVersion } from "../utils/version";
import { invokedCorabaseCommand } from "../utils/invoked-command";
import { dockerClaimedPorts } from "../utils/dev-preflight";
import { Refusal } from "../utils/refusal";
import type arg from "arg";
import { parseCommandArgs, wantsHelp } from "../utils/args";
import { resolveCloudUrl, writeLink } from "./cloud/context";
import type { PackageManager, PMCommands } from "../utils/package-manager";
import { promptForConsent } from "../telemetry/consent";
import { durationBucket, recordEvent } from "../telemetry";
import { hasSeenStarNudge, initRepoLine, markStarNudgeSeen } from "../star-nudge";
import { parseEnvBoolean } from "@corabase/types";
import { AGENT_KEYS, AGENTS, type AgentKey, reportRootPointers, resolveAgentNames } from "./skills";
import { writeRootPointers } from "../utils/root-pointer";
import { configureAgents, printAgentSetup, promptForAgents, retargetScaffoldMcpConfig } from "./agent-setup";

const access = promisify(fs.access);


// Resolve template path relative to this file
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function findParentDir(currentDir: string, targetName: string): string | null {
    const root = path.parse(currentDir).root;
    while (currentDir && currentDir !== root) {
        if (path.basename(currentDir) === targetName) {
            return currentDir;
        }
        currentDir = path.dirname(currentDir);
    }
    return null;
}

const cliRoot = findParentDir(__dirname, "cli");

/**
 * A path under this CLI's `templates/`: the scaffold (`template/`), its
 * overlays and presets, and the outputs shipped beside them. `cora apps add`
 * builds from the same files `init` does.
 */
export function templatesPath(...segments: string[]): string {
    return path.resolve(cliRoot!, "templates", ...segments);
}

/**
 * Copy a template tree into a project, leaving out what a checkout of the CLI
 * may hold beside the template files: `node_modules` and `.DS_Store`.
 *
 * Every `.sh` it copies is made executable. The published tarball holds every
 * file as 0644 (`pnpm pack` keeps no exec bit), and Postgres's entrypoint
 * runs a `/docker-entrypoint-initdb.d/*.sh` it finds executable: on Docker
 * Desktop for macOS a bind-mounted 0644 file answers `[ -x ]` all the same,
 * so `init-roles.sh` is exec'd, refused, and the app role is never created.
 */
export async function copyTemplateTree(from: string, to: string): Promise<void> {
    const scripts: string[] = [];
    await cp(from, to, {
        recursive: true,
        filter: (source: string) => {
            const basename = path.basename(source);
            if (basename === "node_modules" || basename === ".DS_Store") return false;
            if (basename.endsWith(".sh")) scripts.push(path.join(to, path.relative(from, source)));
            return true;
        }
    });
    for (const script of scripts) {
        if (fs.statSync(script).isFile()) fs.chmodSync(script, 0o755);
    }
}

/**
 * A template file's text with the project written in: `{{PROJECT_NAME}}`, and
 * every `"@corabase/<package>": "workspace:*"` pinned to `version`.
 */
export function fillTemplatePlaceholders(content: string, projectName: string, version: string): string {
    return content
        .replace(/\{\{PROJECT_NAME\}\}/g, () => projectName)
        .replace(/"(@corabase\/[^"]+)":\s*"workspace:\*"/g, (_match, pkgName: string) => `"${pkgName}": "${version}"`);
}

const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Every scaffolded file that carries a `{{PLACEHOLDER}}`.
 *
 * Exported because it is the single source of truth: `init.test.ts` reads it and
 * asserts that every template file containing `{{` appears here. It used to be a
 * local, with the test harness keeping a *second* copy — so the two drifted, and
 * a test built on the copy could not observe the production list at all.
 *
 * The drift shipped: `docker-compose.yml` arrived with the self-host work
 * (26fd5259c) and was added to neither, so every scaffolded project got a literal
 * `name: {{PROJECT_NAME}}`. In YAML `{{...}}` is a map, not a string, so the
 * documented `docker compose up` path failed on the file before doing anything:
 *
 *   yaml: unmarshal errors: line 28: cannot unmarshal !!map into string
 */
export const TEMPLATE_PLACEHOLDER_FILES = [
    "package.json",
    "frontend/package.json",
    "backend/package.json",
    "frontend/index.html",
    "pnpm-workspace.yaml",
    "docker-compose.yml",
    "README.md"
];

/** Returns an error message, or null when the name is a valid package name. */
export function validateProjectName(name: string): string | null {
    if (!name.trim()) return "Project name is required";
    if (!PROJECT_NAME_RE.test(name)) {
        return "Project name must start with a lowercase letter or number and contain only lowercase letters, numbers, hyphens, dots, or underscores";
    }
    return null;
}

export type TemplatePreset = "blog" | "ecommerce" | "blank";

/**
 * Whether to scaffold the admin panel alongside the backend.
 *
 * A boolean, not a named pair. It was `--flavor cms|baas`, and neither word
 * survived what they described: "cms" is a product category rather than a thing
 * this tool builds, and "baas" was the same value that used to appear as
 * `backend.mode` — which is now derived from whether tables are declared in
 * `backend/schema/`. What is left is one question: does this project get an
 * admin UI?
 */
const HEADLESS_CHOICES: Array<{ name: string; value: boolean; short: string }> = [
    { name: "Backend + admin  — API plus an admin UI, over tables you define in backend/schema (like Payload/Directus)",
value: false,
short: "Backend + admin" },
    { name: "Backend only     — headless API over your database. No schema files, no UI (like Supabase)",
value: true,
short: "Backend only" }
];

const PRESET_CHOICES: Array<{ name: string; value: TemplatePreset; short: string }> = [
    { name: "Blog         — Posts, Authors, Tags (with markdown editor)",
value: "blog",
short: "Blog" },
    { name: "E-commerce   — Products, Categories, Orders",
value: "ecommerce",
short: "E-commerce" },
    { name: "Blank        — Empty project, just authentication",
value: "blank",
short: "Blank" }
];

export interface InitOptions {
    projectName: string;
    git: boolean;
    installDeps: boolean;
    targetDirectory: string;
    templateDirectory: string;
    databaseUrl?: string;
    introspect?: boolean;
    /** Starter template preset. */
    preset: TemplatePreset;
    /** Whether `preset` came from an explicit --template rather than the default. */
    explicitPreset?: boolean;
    /** Scaffold the backend alone, with no admin panel and no `backend/schema/`. */
    headless: boolean;
    /** Detected package manager (pnpm or npm). */
    pm: PackageManager;
    /** Command helpers for the detected PM. */
    pmCommands: PMCommands;
    /** Cloud project slug (its subdomain) to link the scaffold to. */
    cloudProject?: string;
    /** One-time setup key that authenticates the cloud link. */
    setupKey?: string;
    /** Control-plane URL the setup key is redeemed against. */
    cloudUrl?: string;
    /** AI coding agents to install skills and the MCP server for. */
    agents: AgentKey[];
    /** Whoever reads the closing steps can answer a prompt (a TTY, not --yes). */
    interactive?: boolean;
}

export interface BuildQuestionsParams {
    nameArg?: string;
    templateArg?: TemplatePreset;
    headlessArg?: boolean;
    hasGitFlag: boolean;
    hasInstallFlag: boolean;
    pm: PackageManager;
    /** `--database-url`, already checked: its question is not asked. */
    databaseUrlArg?: string;
    /** `--introspect`: its question is not asked, and neither is the template's. */
    introspectArg?: boolean;
}

/**
 * Builds the interactive prompt questions for `cora init`.
 * Exported for testability — all prompt `type` values must match
 * types registered by the installed version of inquirer.
 */
/**
 * The questions this command asks, as inquirer types them.
 *
 * Declared, rather than left as `Record<string, unknown>` and asserted into
 * `Parameters<typeof inquirer.prompt>[0]` at the call. Inquirer infers the
 * answer shape from the array it is handed, so an array of open records matches
 * none of its overloads — which is the refusal that assertion was there to get
 * past, at the cost of every question in this file being unchecked: a
 * misspelled `mesage`, a `choices` on a `confirm`, a `default` of the wrong
 * type for its question kind all compiled.
 */
export type InitQuestion =
    | { type: "input"; name: string; message: string; default: string; validate?: (input: string) => string | true }
    | { type: "confirm"; name: string; message: string; default: boolean; when?: (answers: Record<string, unknown>) => boolean }
    | { type: "select"; name: string; message: string; choices: ReadonlyArray<{ name: string; value: unknown; short: string }>; default: unknown; when?: (answers: Record<string, unknown>) => boolean };

/**
 * Why `input` cannot be this project's `DATABASE_URL`, or null when it can.
 *
 * The runtime refuses anything that is not a URL, and only a Postgres one can
 * work, so `init` refuses the same — before the scaffold is written around it.
 * The value itself is never repeated back: it may hold a password.
 */
export function databaseUrlProblem(input: string): string | null {
    const expected = "(expected postgresql://user:password@host:5432/database)";
    let parsed: URL;
    try {
        parsed = new URL(input.trim());
    } catch {
        return `not a PostgreSQL connection string ${expected}`;
    }
    if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
        return `not a PostgreSQL connection string: it starts with ${parsed.protocol}// ${expected}`;
    }
    return null;
}

/** One line saying `dir` already holds files, or null when it may be scaffolded into. */
function scaffoldConflictLine(dir: string): string | null {
    const conflicts = scaffoldDirectoryConflicts(dir);
    if (conflicts.length === 0) return null;
    const shown = conflicts.slice(0, 4).join(", ") + (conflicts.length > 4 ? `, and ${conflicts.length - 4} more` : "");
    return `"${path.basename(dir)}" already holds files a new project would overwrite or mix with (${shown}). Choose another name.`;
}

/**
 * The database an interactive `init` scaffolds against: a flag wins over the
 * prompt, which is not asked when the flag was passed. Introspection needs a
 * database to read, so `--introspect` with a blank answer introspects nothing.
 */
export function resolveInteractiveDatabase(params: {
    databaseUrlArg?: string;
    introspectArg?: boolean;
    answers: { databaseUrl?: unknown; introspect?: unknown };
}): { databaseUrl?: string; introspect: boolean } {
    const { databaseUrlArg, introspectArg, answers } = params;
    const answered = typeof answers.databaseUrl === "string" ? answers.databaseUrl.trim() : "";
    const databaseUrl = databaseUrlArg || answered || undefined;
    return { databaseUrl, introspect: !!databaseUrl && (introspectArg === true || answers.introspect === true) };
}

export function buildInitQuestions(params: BuildQuestionsParams): InitQuestion[] {
    const { nameArg, templateArg, headlessArg, hasGitFlag, hasInstallFlag, pm, databaseUrlArg, introspectArg } = params;
    const questions: InitQuestion[] = [];

    if (!nameArg) {
        questions.push({
            type: "input",
            name: "projectName",
            message: "Project name:",
            default: "my-app",
            // The directory is checked here, while the name can still be
            // changed, rather than after every other question is answered.
            validate: (input: string) => validateProjectName(input)
                ?? scaffoldConflictLine(path.resolve(process.cwd(), input))
                ?? true
        });
    }

    if (headlessArg === undefined) {
        questions.push({
            type: "select",
            name: "headless",
            message: "What do you want to build?",
            choices: HEADLESS_CHOICES,
            default: false
        });
    }

    if (!templateArg) {
        questions.push({
            type: "select",
            name: "preset",
            message: "Choose a starter template:",
            choices: PRESET_CHOICES,
            default: "blog",
            // A headless project has no schema files, so a preset is moot; and
            // `--introspect` takes its tables from the database (it implies blank).
            when: (answers: Record<string, unknown>) => !(headlessArg ?? answers.headless) && !introspectArg
        });
    }

    if (!hasGitFlag) {
        questions.push({
            type: "confirm",
            name: "git",
            message: "Initialize a git repository?",
            default: true
        });
    }

    if (!hasInstallFlag) {
        questions.push({
            type: "confirm",
            name: "installDeps",
            message: `Install dependencies with ${pm}?`,
            default: true
        });
    }

    // A flag that was passed is never asked again: `init --database-url … --introspect`
    // on a terminal used to ask for the connection string anyway, and the blank
    // default replaced the flag with the managed database.
    if (!databaseUrlArg) questions.push({
        type: "input",
        name: "databaseUrl",
        message: "PostgreSQL connection string (blank = a managed database for this project, no setup):",
        default: "",
        validate: (input: string) => {
            if (!input.trim()) return true;
            if (/[\r\n]/.test(input)) {
                return "Database URL cannot contain newline characters.";
            }
            // `n` here was an answer to the yes/no question the reader thought
            // this was, and it became DATABASE_URL=n.
            const problem = databaseUrlProblem(input);
            return problem ? `That is ${problem}. Leave it blank for the managed database.` : true;
        }
    });

    if (!introspectArg) questions.push({
        type: "confirm",
        name: "introspect",
        message: "Would you like to introspect this database to generate backend/schema from its tables?",
        default: true,
        when: (answers: Record<string, unknown>) => !!(databaseUrlArg || (answers.databaseUrl as string)?.trim())
    });

    return questions;
}

/**
 * The `cd` a user must type to enter the new project.
 *
 * Not the project's basename: `init apps/my-app` has to say `cd apps/my-app`,
 * and `init .` returns "" because they are already in the project.
 */
export function formatCdTarget(cwd: string, targetDirectory: string): string {
    return path.relative(cwd, targetDirectory);
}

/** Help for `cora init` — the flags were previously only discoverable by
 * triggering the non-TTY error. */
export function printInitHelp(): void {
    console.log(`
${chalk.bold("cora init")} — Create a new Corabase project

${chalk.bold("Usage")}
  cora init ${chalk.blue("[name]")} [options]

  ${chalk.gray("The name may be a nested path (apps/my-app) or \".\" for the current directory.")}
  ${chalk.gray("Asks when omitted; defaults to \"my-app\", and takes it without asking under --yes.")}

${chalk.bold("Options")}
  ${chalk.blue("-t, --template")} ${chalk.gray("<preset>")}   blog | ecommerce | blank ${chalk.gray("(default: blog)")}
  ${chalk.blue("--headless")}                Backend only — no admin panel, no backend/schema
  ${chalk.blue("-y, --yes")}                 Never prompt ${chalk.gray("(required for CI / non-TTY)")}: take every default,
                            ${chalk.gray("except that git init and the install are skipped unless")}
                            ${chalk.gray("--git / --install is passed")}
  ${chalk.blue("-i, --install")}             Install dependencies after scaffolding.
                            ${chalk.gray("Without it, init asks (default yes); under --yes, no install")}
  ${chalk.blue("--no-install")}              Install nothing, and do not ask
  ${chalk.blue("-g, --git")}                 Initialize a git repository and make an initial commit.
                            ${chalk.gray("Without it, init asks (default yes); under --yes, no repository")}
  ${chalk.blue("--database-url")} ${chalk.gray("<url>")}      Use an existing database instead of the generated one
  ${chalk.blue("--introspect")}              Generate backend/schema from that database ${chalk.gray("(implies --template blank; needs --install)")}
  ${chalk.blue("--project")} ${chalk.gray("<slug>")}          Link the scaffold to a Corabase Cloud project
  ${chalk.blue("--setup-key")} ${chalk.gray("<key>")}         One-time key authenticating the cloud link ${chalk.gray("(use with --project)")}
  ${chalk.blue("-a, --agent")} ${chalk.gray("<name>")}        Set up an AI coding agent: Corabase skills + the MCP server.
                            ${chalk.gray(`Repeatable or comma-separated: ${AGENT_KEYS.join(" | ")} | all`)}
                            ${chalk.gray("Asks when omitted, pre-ticking the agents installed on this")}
                            ${chalk.gray("machine; under --yes, none unless named.")}

${chalk.bold("What gets scaffolded")}
  ${chalk.gray("default")}     backend/ (tables in backend/schema) + frontend/ (the admin UI) ${chalk.gray("(like Payload/Directus)")}
  ${chalk.blue("--headless")}  backend/ only, over your existing database ${chalk.gray("(like Supabase)")}
              ${chalk.gray("--template has no effect: there are no tables to seed.")}

${chalk.bold("Examples")}
  ${chalk.gray("$")} cora init my-shop --template ecommerce --install
  ${chalk.gray("$")} cora init my-api --headless --yes
  ${chalk.gray("$")} cora init . --yes --git
  ${chalk.gray("$")} cora init my-app --yes --agent claude,cursor
`);
}

export async function createCorabaseApp(rawArgs: string[]) {
    if (wantsHelp(rawArgs)) {
        printInitHelp();
        return;
    }

    console.log(`
${chalk.bold("Corabase")} — Create a new project 🚀
`);

    const pm = detectPackageManager();
    const options = await promptForOptions(rawArgs, pm).catch((error: unknown) => {
        // Ctrl-C at a question. Nothing went wrong and nothing was written, so
        // it is not reported as a failure: no `✗ User force closed the prompt`,
        // no --debug hint — the exit a shell gives Ctrl-C, 130.
        if (isPromptCancel(error)) {
            console.log("");
            process.exit(130);
        }
        throw error;
    });
    await createProject(options);
}

/** Whether `error` is inquirer's answer to Ctrl-C at a prompt (`ExitPromptError`). */
function isPromptCancel(error: unknown): boolean {
    return error instanceof Error && error.name === "ExitPromptError";
}

/** The flags `cora init` takes. */
export const INIT_FLAGS = {
    "--git": Boolean,
    "--install": Boolean,
    // The default, spelled out. `arg` has no negation, so without this entry a
    // CI script that writes what reads naturally — `cora init app --yes
    // --no-install` — died on "Unknown or unexpected option", and both the
    // README and the Quickstart documented a flag the parser rejected. When
    // both are passed, the explicit "no" wins.
    "--no-install": Boolean,
    "--database-url": String,
    "--introspect": Boolean,
    "--template": String,
    "--headless": Boolean,
    "--project": String,
    "--setup-key": String,
    "--agent": [String],
    "--yes": Boolean,
    "-a": "--agent",
    "-g": "--git",
    "-i": "--install",
    "-t": "--template",
    "-y": "--yes"
} satisfies arg.Spec;

async function promptForOptions(rawArgs: string[], pm: PackageManager): Promise<InitOptions> {
    const { flags: args, positionals } = parseCommandArgs({
        spec: INIT_FLAGS,
        rawArgs,
        commandWords: 1,
        command: "init",
        maxPositionals: 1
    });

    // The first positional arg after "init" is the project name. Under the old
    // permissive parse a mistyped flag took that slot — `cora init --headles
    // shop` scaffolded a directory called `--headles` — and the misspelling that
    // caused it was accepted in silence.
    const nameArg = positionals[0];
    const isNonInteractive = args["--yes"] || false;

    // The interactive prompt validates typed names; a name passed as an
    // argument must pass the same check or it becomes an invalid package.json
    // "name" that only fails later, at install time. Validate the basename so
    // nested paths ("apps/my-app") and "." still work.
    if (nameArg) {
        const resolvedName = path.basename(path.resolve(process.cwd(), nameArg));
        const nameError = validateProjectName(resolvedName);
        if (nameError) {
            console.error(chalk.red(`Invalid project name "${resolvedName}": ${nameError}`));
            process.exit(1);
        }
        // Before any question: the answer cannot change, so asking first only
        // wastes every answer the reader gives.
        const targetDirectory = path.resolve(process.cwd(), nameArg);
        const conflicts = scaffoldDirectoryConflicts(targetDirectory);
        if (conflicts.length > 0) {
            for (const line of scaffoldConflictMessage(resolvedName, formatCdTarget(process.cwd(), targetDirectory), conflicts)) {
                console.error(line);
            }
            process.exit(1);
        }
    }

    const databaseUrlArg = args["--database-url"]?.trim();
    if (databaseUrlArg) {
        const problem = databaseUrlProblem(databaseUrlArg);
        if (problem) {
            console.error(chalk.red(`✗ --database-url is ${problem}.`));
            console.error(chalk.gray("  Leave the flag out to use a managed database for this project, with no setup."));
            process.exit(1);
        }
    }

    const templateArg = args["--template"] as TemplatePreset | undefined;
    if (templateArg && !PRESET_CHOICES.some(p => p.value === templateArg)) {
        console.error(chalk.red(`Unknown template "${templateArg}". Available: ${PRESET_CHOICES.map(p => p.value).join(", ")}`));
        process.exit(1);
    }

    const headlessArg = args["--headless"] === true ? true : undefined;

    // Resolved before any question, so a misspelt agent costs nothing.
    const namedAgents = resolveAgentNames(args["--agent"] ?? []);

    // `--no-install` is an explicit "no", not merely the absence of a "yes": it
    // suppresses the interactive question too, so `cora init app --no-install`
    // asks one fewer thing rather than asking and ignoring the answer.
    const noInstall = args["--no-install"] === true;
    const installFlag = noInstall ? false : (args["--install"] ?? false);
    const hasInstallFlag = noInstall || args["--install"] === true;

    if (isNonInteractive) {
        // Non-interactive: nothing to ask, so the prompt's default stands in.
        const projectName = nameArg || "my-app";
        const targetDirectory = path.resolve(process.cwd(), projectName);
        const templateDirectory = path.resolve(cliRoot!, "templates", "template");
        const pmCommands = getPMCommands(pm);

        return {
            projectName: path.basename(targetDirectory),
            git: args["--git"] ?? false,
            installDeps: installFlag,
            targetDirectory,
            templateDirectory,
            databaseUrl: args["--database-url"] || undefined,
            introspect: args["--introspect"] || false,
            preset: templateArg || "blog",
            explicitPreset: !!templateArg,
            headless: headlessArg ?? false,
            pm,
            pmCommands,
            cloudProject: args["--project"] || undefined,
            setupKey: args["--setup-key"] || undefined,
            cloudUrl: resolveCloudUrl(rawArgs),
            // Nothing is guessed without a person to confirm it: the machine's
            // agents are only ever a pre-ticked default in the prompt.
            agents: namedAgents ?? [],
            interactive: false
        };
    }

    // A non-interactive stdin (CI, a pipe, no TTY) can't answer prompts:
    // inquirer either blocks forever waiting for input or aborts with a raw
    // ExitPromptError stack trace. Fail fast with actionable guidance instead.
    if (!process.stdin.isTTY) {
        const rerun = initRerunCommand(rawArgs, invokedCorabaseCommand());
        console.error(chalk.red("Cannot prompt: this is a non-interactive terminal (no TTY)."));
        console.error(chalk.yellow("  Re-run it with --yes, which takes the default for anything not passed as a flag:"));
        console.error(chalk.yellow(`    ${rerun.command}`));
        if (rerun.redacted.length > 0) {
            console.error(chalk.gray(`  ${capitalize(joinWords(rerun.redacted))} ${rerun.redacted.length === 1 ? "is" : "are"} left out above; put yours back in.`));
        }
        console.error(chalk.gray("  Options: --template <blog|ecommerce|blank>  --headless  --database-url <url>  --install  --git  --agent <name>"));
        process.exit(1);
    }

    const questions = buildInitQuestions({
        nameArg,
        templateArg,
        headlessArg,
        hasGitFlag: !!args["--git"],
        hasInstallFlag,
        pm,
        databaseUrlArg,
        introspectArg: args["--introspect"] === true
    });


    const answers = await inquirer.prompt(questions);
    const database = resolveInteractiveDatabase({ databaseUrlArg, introspectArg: args["--introspect"] === true, answers });
    const agents = namedAgents ?? await promptForAgents();

    const targetDirectory = path.resolve(process.cwd(), nameArg || answers.projectName);
    const projectName = path.basename(targetDirectory);
    const templateDirectory = path.resolve(cliRoot!, "templates", "template");
    const pmCommands = getPMCommands(pm);

    return {
        projectName,
        git: args["--git"] || answers.git || false,
        installDeps: noInstall ? false : (args["--install"] || answers.installDeps || false),
        targetDirectory,
        templateDirectory,
        databaseUrl: database.databaseUrl,
        introspect: database.introspect,
        preset: templateArg || (answers.preset as TemplatePreset) || "blog",
        // Only a flag is "explicit" here: the interactive path never asks for a
        // preset once baas is chosen, so it can't produce a conflicting answer.
        explicitPreset: !!templateArg,
        headless: headlessArg ?? Boolean(answers.headless),
        pm,
        pmCommands,
        cloudProject: args["--project"] || undefined,
        setupKey: args["--setup-key"] || undefined,
        cloudUrl: resolveCloudUrl(rawArgs),
        agents,
        interactive: true
    };
}

/**
 * The command a reader with no terminal is told to run instead: the one they
 * typed, as they typed it, with `--yes`.
 *
 * It used to be one fixed example, `cora init <name> --yes --template blog`,
 * whatever had been passed — so `init intro-app --headless --database-url …
 * --introspect --install` was told to scaffold a blog. Every word after `init`
 * is repeated in its place, and `invocation` is `rebase` as the reader started
 * it (see `invokedCorabaseCommand`).
 *
 * Two values are never repeated, because a hint is printed to logs: the
 * password in `--database-url` (`databaseUrlProblem` keeps the same rule) and
 * the `--setup-key`. Each is replaced with a placeholder and named in
 * `redacted`, so the caller can say the copy is not runnable as printed.
 *
 * Exported for its test.
 */
export function initRerunCommand(
    rawArgs: readonly string[],
    invocation: readonly string[]
): { command: string; redacted: string[] } {
    const rest = rawArgs.slice(2);
    const commandWord = rest.indexOf("init");
    const redacted = new Set<string>();

    const hide = (flag: string, value: string): string => {
        if (flag === "--setup-key") {
            redacted.add("the setup key");
            return "<setup-key>";
        }
        if (flag === "--database-url") {
            return value.replace(/^([a-z][a-z0-9+.-]*:\/\/[^:@/?#]*):([^@/?#]+)@/i, (_all, before: string) => {
                redacted.add("the password in --database-url");
                return `${before}:<password>@`;
            });
        }
        return value;
    };

    const words: string[] = [];
    for (let i = 0; i < rest.length; i++) {
        if (i === commandWord) continue;
        const word = rest[i];
        const inline = /^(--[a-z-]+)=([\s\S]*)$/.exec(word);
        if (inline) {
            words.push(`${inline[1]}=${shellWord(hide(inline[1], inline[2]))}`);
            continue;
        }
        const previous = i > 0 && i - 1 !== commandWord ? rest[i - 1] : "";
        words.push(shellWord(previous.startsWith("--") ? hide(previous, word) : word));
    }

    return {
        command: [...invocation, "init", ...words, "--yes"].join(" "),
        redacted: [...redacted]
    };
}

/** One word for a POSIX shell: bare when nothing in it is special, else single-quoted. */
function shellWord(word: string): string {
    return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

function joinWords(items: readonly string[]): string {
    return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function capitalize(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Redeem the one-time setup key from the console's setup page and write the
 * `.rebase/cloud.json` link into the scaffold, so `cora cloud deploy` etc.
 * work in the new directory with no further flags. `--project` carries the
 * project's slug (its subdomain, as shown in console URLs); the control plane
 * also accepts a raw id for old copies of the command.
 *
 * Best-effort by design: a failed link must never fail the scaffold, so every
 * exit path other than success is a warning plus instructions to link later.
 */
async function linkScaffoldToCloud(options: InitOptions): Promise<void> {
    if (!options.cloudProject && !options.setupKey) return;

    const linkLater = `Link it later with ${chalk.bold("cora cloud login")} then ${chalk.bold("cora cloud link")}.`;
    if (!options.cloudProject || !options.setupKey) {
        console.warn(chalk.yellow("  --project and --setup-key go together; skipping the cloud link."));
        console.warn(chalk.yellow(`  ${linkLater}`));
        return;
    }

    try {
        const res = await fetch(`${options.cloudUrl}/api/functions/setup-key/validate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ projectId: options.cloudProject,
setupKey: options.setupKey })
        });
        const body = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
            project?: { id?: string | number; subdomain?: string; name?: string };
        };
        if (!res.ok || body.project?.id === undefined) {
            console.warn(chalk.yellow(`  Could not verify the setup key: ${body.error?.message || res.statusText}`));
            console.warn(chalk.yellow(`  ${linkLater}`));
            return;
        }
        writeLink(
            {
                url: String(options.cloudUrl),
                projectId: String(body.project.id),
                slug: body.project.subdomain,
                projectName: body.project.name
            },
            options.targetDirectory
        );
        console.log("");
        console.log(`  ${chalk.green("✓")} Linked to cloud project ${chalk.bold(body.project.subdomain ?? options.cloudProject)}`);
    } catch (e) {
        console.warn(chalk.yellow(`  Could not reach the control plane: ${e instanceof Error ? e.message : String(e)}`));
        console.warn(chalk.yellow(`  ${linkLater}`));
    }
}

/**
 * Make the initial commit, after everything that writes into the project has run.
 *
 * It used to happen immediately after `git init`, which is before dependency
 * installation and before introspection — so `init --git --install` ended on a
 * dirty tree whose only untracked file was `pnpm-lock.yaml`. A lockfile is
 * precisely the thing that should be in a project's first commit, and a brand
 * new scaffold whose first `git status` is dirty invites the reader to conclude
 * the lockfile is deliberately ignored and never commit it at all.
 *
 * Introspection has the same shape: it generates `backend/schema` and
 * `schema.generated.ts`, which belong in the commit describing the scaffold that
 * produced them.
 *
 * `git init` stays where it was. Creating the repository early costs nothing and
 * means a failed install still leaves the user a repository to commit into.
 */
async function commitScaffold(targetDirectory: string): Promise<void> {
    try {
        // Leaving the tree uncommitted makes the very first `git diff`
        // useless and hides the scaffold in a wall of untracked files.
        // .gitignore is already in place, so .env is never committed.
        await execa("git", ["add", "-A"], { cwd: targetDirectory });
        // A machine with no user.email configured cannot commit at all.
        // Supply an identity only in that case, so a configured user still
        // authors their own initial commit.
        let identity: Record<string, string> = {};
        try {
            await execa("git", ["config", "user.email"], { cwd: targetDirectory });
        } catch {
            identity = {
                GIT_AUTHOR_NAME: "Corabase",
                GIT_AUTHOR_EMAIL: "noreply@corabase.dev",
                GIT_COMMITTER_NAME: "Corabase",
                GIT_COMMITTER_EMAIL: "noreply@corabase.dev"
            };
        }
        await execa("git", ["commit", "-m", "Initial commit from Corabase"], {
            cwd: targetDirectory,
            env: identity
        });
    } catch {
        console.warn(chalk.yellow("  Warning: Failed to create the initial commit"));
    }
}

/** What the closing "Next steps" depend on: the project's shape, and what `init` managed to do. */
export interface InitNextStepsInput {
    headless: boolean;
    /** `--database-url` was given, so `.env` names the user's own database. */
    ownDatabase: boolean;
    /** Introspection was asked for. */
    introspect: boolean;
    /** Introspection ran and produced `backend/schema`. */
    introspected: boolean;
    /** Dependencies were installed. */
    installed: boolean;
    /** What the reader types to enter the project; "" when they are in it. */
    cdTarget: string;
    pm: PMCommands;
    /** `scripts/seed.ts` has example rows for this project's tables (the blog and e-commerce templates). */
    seed?: boolean;
}

/**
 * The "Next steps" `init` closes on, every command one that works as printed.
 *
 * Each flavour has its own steps, and the branch for one flavour must not run
 * for another. The `--database-url` branch was checked before the headless one,
 * so `init --headless --database-url` — the documented BaaS path — opened on
 * `pnpm run db:push`: a script the headless scaffold does not have, for a
 * schema it does not declare (its tables are the developer's own), with an
 * Atlas it does not install. `init-next-steps.test.ts` holds every script
 * named here to the scaffold it is printed for.
 */
export function initNextSteps(input: InitNextStepsInput): string[] {
    const { headless, ownDatabase, introspect, introspected, installed, cdTarget, pm, seed } = input;
    const cmd = (parts: string[]): string => `  ${chalk.cyan(parts.join(" "))}`;
    const note = (text: string): string => chalk.gray(`  # ${text}`);
    const runDev = cmd(pm.run("dev"));
    const lines: string[] = [];

    if (cdTarget) lines.push(`  ${chalk.cyan("cd")} ${cdTarget}`);
    if (!installed) lines.push(cmd(pm.install));
    lines.push("");

    if (introspected) {
        lines.push(note("Database introspected: its tables are in backend/schema."));
        lines.push(note(headless
            ? "Start the API over it:"
            : "Start the development server (frontend + backend):"));
        lines.push(runDev);
    } else if (introspect) {
        // Introspection was requested but did not run. Point at the steps that
        // finish the job rather than claiming backend/schema exists.
        lines.push(note("Introspection did not run — finish it with:"));
        lines.push(cmd(pm.exec("cora", ["schema", "introspect", "--force"])));
        lines.push(cmd(pm.exec("cora", ["schema", "generate"])));
        lines.push("");
        lines.push(note("Then start the development server:"));
        lines.push(runDev);
    } else if (headless) {
        // One step, then the thing that is actually this mode's job. `dev`
        // starts the database itself when none is named; a headless project has
        // no backend/schema, so there is no schema to push and the tables are the
        // developer's to create — on their own database or the managed one.
        lines.push(note(ownDatabase
            ? "Your database is configured in .env (DATABASE_URL)."
            : "A local database configuration has been generated in .env."));
        lines.push(note(ownDatabase
            ? "1. Start the API over it:"
            : "1. Start everything — the database comes up with it:"));
        lines.push(runDev);
        lines.push("");
        lines.push(note(ownDatabase
            ? "2. Serve your tables."
            : "2. Create your tables (migrations, SQL, any tool you like)."));
        if (!ownDatabase) {
            // "SQL, any tool you like" named no way into a database the
            // developer never configured: the managed one listens on a port
            // derived per project, and only `db url` knows it.
            lines.push(note("   With psql, against the database dev started:"));
            lines.push(cmd([`psql "$(${pm.exec("cora", ["db", "url"]).join(" ")})"`]));
        }
        lines.push(note("   A table is served once row-level security is enabled on it, and a"));
        lines.push(note("   policy is what opens its rows:"));
        lines.push(cmd(["ALTER TABLE your_table ENABLE ROW LEVEL SECURITY;"]));
        // The column side is cast, as the policies Corabase generates cast it:
        // `cora.uid()` is text, so `user_id = cora.uid()` on a uuid column
        // failed with "operator does not exist: uuid = text".
        lines.push(cmd(["-- cora.uid() is text: the cast makes this work for a uuid or integer column too."]));
        lines.push(cmd(["CREATE POLICY your_table_owner ON your_table FOR ALL USING (user_id::text = cora.uid());"]));
        lines.push(note("   The API logs any table it skips, and why."));
    } else if (ownDatabase) {
        lines.push(note("Your custom database is configured in .env."));
        lines.push(note("If the database is empty, push the Corabase schema to initialize it:"));
        lines.push(cmd(pm.run("db:push")));
        lines.push("");
        lines.push(note("Then start the development server:"));
        lines.push(runDev);
    } else {
        // The whole first run, in one command.
        //
        // Deliberately does NOT say "container". This branch is the one a new
        // project takes, and it is precisely the branch with no container in it:
        // `.env` ships DATABASE_URL commented out, so `dev` starts the managed
        // PGlite database rather than Docker. Saying otherwise sent a reader who
        // had no Docker installed off to install it, to satisfy a step that was
        // never going to run — and made the whole quickstart look like it
        // required a daemon it does not.
        //
        // "schema" covers two things `dev` does before serving: generating the
        // Drizzle schema from backend/schema, and applying the tables to the
        // database. The push-and-Docker steps are documented under
        // `cora dev --help`.
        lines.push(runDev);
        lines.push(note("Starts the database (no Docker), the API and the admin panel, and prints their URLs."));
        lines.push(note("To use a Postgres of your own, uncomment DATABASE_URL in .env first."));
    }

    lines.push("");
    // Both halves of the first-admin rule, once, here.
    //
    // `init` has just written CORABASE_ADMIN_EMAIL and a generated password into
    // `.env`, and they belong to the *production* boot — the compose stack, where
    // the first-registration window is shut. `cora dev` reads the same file, so
    // without this line the honest reading of that `.env` is "these are my
    // credentials", and the first documented step (register, become the admin)
    // reads as broken.
    if (headless) {
        // A headless project has no sign-in screen to register on, so "the
        // first account you register" pointed at nothing. The CLI creates the
        // account through the running API with the project's service key. A
        // password rather than the default invitation: the invitation's link
        // opens the admin's reset page, which a headless project does not serve.
        lines.push(note("There is no sign-in screen here: with dev running, create the first admin:"));
        lines.push(cmd(pm.exec("cora", ["users", "create", "you@example.com", "--role", "admin", "--password", "<a password>"])));
        lines.push(note("(under docker compose, the CORABASE_ADMIN_EMAIL account in .env is created instead)."));
    } else {
        lines.push(note("Sign in: the first account you register becomes the admin"));
        lines.push(note("(under docker compose, the CORABASE_ADMIN_EMAIL account in .env is created instead)."));
    }

    // `--headless --introspect` had these two claims fighting: the step above
    // announced the generated schema and this line then said there is none.
    // Both were reachable at once, and the reader has to believe one of them.
    if (headless) lines.push("");
    if (headless) lines.push(introspected
            ? chalk.gray("This starts a headless API (Hono + PostgreSQL) over the tables just ")
                + chalk.gray("generated from your database in backend/schema. Edit them to change what the ")
                + chalk.gray("API exposes; its OpenAPI document is /api/docs for signed-in callers (Swagger UI: set CORABASE_ENABLE_SWAGGER=true).")
            : chalk.gray("This starts a headless API (Hono + PostgreSQL). There is no backend/schema: ")
                + chalk.gray("the API is derived from your database schema. Once it serves a table, its OpenAPI document is /api/docs for signed-in callers (Swagger UI: set CORABASE_ENABLE_SWAGGER=true)."));

    // What to do once it runs: the first run is one command, and the reader's
    // next question is where their own code goes.
    lines.push("");
    lines.push(chalk.bold("Once it is running:"));
    lines.push("");
    if (headless) {
        lines.push(note("1. Open the URL dev prints. Ports come from the project's path, so trust the terminal."));
        lines.push(note("2. Every table with row-level security and a policy is served at /api/data/<table>."));
        lines.push(note("3. Ship it to Corabase Cloud:"));
        lines.push(cmd(pm.run("deploy")));
        lines.push(note("   or self-host it with Docker. README.md has both."));
    } else {
        const steps: string[] = [];
        if (seed) steps.push(`Load example rows: ${pm.run("seed").join(" ")} (scripts/seed.ts).`);
        steps.push("Add a table: a file in backend/schema/ with defineTable(...), exported from\n   backend/schema/index.ts. dev creates it and regenerates the typed SDK.");
        steps.push("Choose how it looks in the admin in frontend/src/cms/<table>.tsx.");
        steps.push(`Call the API from a script: ${pm.run("example").join(" ")} (scripts/example.ts).`);
        steps.push("Ship it to Corabase Cloud, or self-host it with docker compose (README.md):");
        steps.forEach((step, i) => {
            for (const [j, line] of step.split("\n").entries()) lines.push(note(j === 0 ? `${i + 1}. ${line}` : line));
        });
        lines.push(cmd(pm.run("deploy")));
    }
    return lines;
}

/**
 * The closing "AI agents" lines about skills, each command one its reader can run.
 *
 * `cora skills install` with no `--agent` prompts, and refuses without a
 * TTY — so printing it bare at the end of `cora init --yes`, the agent and
 * CI path, told that reader to run a command that answers "Cannot prompt".
 * Named agents are spelled out (a refresh must not depend on detection, which
 * never finds Copilot); otherwise a TTY reader gets the prompt, anyone else
 * the `--agent` form.
 */
export function agentNextSteps(agents: readonly AgentKey[], interactive: boolean, pm: PMCommands): string[] {
    const both = (args: string[]): string =>
        `  ${chalk.cyan(["cora", ...args].join(" "))}  ${chalk.gray("or")}  ${chalk.cyan(pm.exec("cora", args).join(" "))}`;
    if (agents.length > 0) {
        return [
            chalk.gray(`  Set up for ${agents.map(a => AGENTS[a].label).join(", ")}. Commit the files to share them;`),
            chalk.gray("  after a Corabase upgrade, refresh the skills with:"),
            "",
            both(["skills", "install", "--agent", agents.join(",")])
        ];
    }
    if (interactive) {
        return [
            chalk.gray("  Install Corabase agent skills, and the Corabase MCP server, for your AI coding assistant:"),
            "",
            both(["skills", "install", "--mcp"])
        ];
    }
    return [
        chalk.gray("  Install Corabase agent skills, and the Corabase MCP server, for your AI coding assistant —"),
        chalk.gray(`  name it: ${AGENT_KEYS.join(", ")}, or all.`),
        "",
        both(["skills", "install", "--agent", "<agent>", "--mcp"])
    ];
}

/**
 * The closing lines about the app's own MCP server (`/mcp`), which `rebase
 * dev` switches on: the second half of "AI agents", after the skills.
 *
 * Init cannot connect anything itself — there is no server running yet, and
 * the URL is the one the server publishes once it is — so it names the one
 * command that does, and when to run it.
 */
export function appMcpNextSteps(pm: PMCommands): string[] {
    const both = `  ${chalk.cyan("cora mcp connect")}  ${chalk.gray("or")}  ${chalk.cyan(pm.exec("cora", ["mcp", "connect"]).join(" "))}`;
    return [
        chalk.gray("  Your app has an MCP server too: Claude Code, Cursor or VS Code can read and edit"),
        chalk.gray(`  your data as you, under your permissions. With ${pm.run("dev").join(" ")} running:`),
        "",
        both
    ];
}

/**
 * What a directory may already hold for `cora init` to scaffold into it.
 *
 * `git clone` of an empty repository, or `git init`, leaves exactly `.git` —
 * and `cora init . --yes --git` is the help's own example. Counting every
 * entry as "not empty" refused the one directory that example is most likely
 * to be typed in. The entries here are a repository's metadata, the files
 * operating systems drop into any folder, and a licence: none of them is
 * something the scaffold writes (`init.test.ts` holds the template to that),
 * so tolerating them can never overwrite anything. Everything else is a
 * conflict and is named, never merged into.
 */
export const SCAFFOLD_TOLERATED_ENTRIES: ReadonlySet<string> = new Set([
    ".git", ".hg", ".svn", ".gitattributes",
    ".DS_Store", "Thumbs.db", "desktop.ini",
    "LICENSE", "LICENSE.md", "LICENSE.txt"
]);

/** Entries in `dir` the scaffold would overwrite or mix with — `[]` when it may proceed. */
export function scaffoldDirectoryConflicts(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
        .filter(entry => !SCAFFOLD_TOLERATED_ENTRIES.has(entry.name))
        .map(entry => entry.isDirectory() ? `${entry.name}/` : entry.name)
        .sort();
}

/**
 * The refusal for a directory that already holds files, with the two ways forward.
 *
 * `invocation` is `rebase` as the reader started it, so the command offered is
 * one they can run.
 */
export function scaffoldConflictMessage(
    projectName: string,
    displayPath: string,
    conflicts: string[],
    invocation: readonly string[] = invokedCorabaseCommand()
): string[] {
    const shown = conflicts.slice(0, 8).join(", ") + (conflicts.length > 8 ? `, and ${conflicts.length - 8} more` : "");
    return [
        `${chalk.red.bold("ERROR")} Directory "${projectName}" already holds files a new project would overwrite or mix with: ${shown}`,
        chalk.yellow(`  Scaffold somewhere new — ${chalk.cyan([...invocation, "init", "<new-directory>"].join(" "))} — or move those out of ${displayPath || "this directory"} and run this again.`),
        chalk.gray(`  A repository's own metadata (.git) and a LICENSE are fine to leave in place.`)
    ];
}

/**
 * `git init`, or nothing when the directory is already a repository.
 *
 * A cloned repository keeps its branch, its remote and its history: the
 * scaffold is committed on top of what is there. Only a repository this
 * function created is pointed at `main`.
 */
export async function initGitRepository(targetDirectory: string): Promise<boolean> {
    if (fs.existsSync(path.join(targetDirectory, ".git"))) {
        console.log(chalk.gray("  Using the existing git repository..."));
        return true;
    }
    console.log(chalk.gray("  Initializing git repository..."));
    try {
        await execa("git", ["init"], { cwd: targetDirectory });
        // Name the branch `main` rather than inheriting whatever
        // `init.defaultBranch` is (often still `master`). `git init -b` would
        // be the obvious way, but it needs git >= 2.28; rewriting HEAD works
        // on every version and is safe before the first commit.
        try {
            await execa("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: targetDirectory });
        } catch {
            // Leave the default branch name; not worth failing the scaffold.
        }
        return true;
    } catch {
        console.warn(chalk.yellow("  Warning: Failed to initialize git repository"));
        return false;
    }
}

async function createProject(options: InitOptions) {
    const startedAt = Date.now();
    const conflicts = scaffoldDirectoryConflicts(options.targetDirectory);
    if (conflicts.length > 0) {
        for (const line of scaffoldConflictMessage(options.projectName, formatCdTarget(process.cwd(), options.targetDirectory), conflicts)) {
            console.error(line);
        }
        process.exit(1);
    }
    fs.mkdirSync(options.targetDirectory, { recursive: true });

    // Verify template exists
    try {
        await access(options.templateDirectory, fs.constants.R_OK);
    } catch {
        console.error(`${chalk.red.bold("ERROR")} Template not found at ${options.templateDirectory}`);
        process.exit(1);
    }

    // Copy template files
    console.log(chalk.gray("  Copying project files..."));
    try {
        await copyTemplateTree(options.templateDirectory, options.targetDirectory);
    } catch (err: unknown) {
        console.error(`${chalk.red.bold("ERROR")} Failed to copy template files: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }

    // npm/pnpm always strip files named .gitignore and .npmrc from published
    // tarballs, so the template ships them un-dotted and we restore the real
    // names here.
    for (const [from, to] of [["gitignore", ".gitignore"], ["npmrc", ".npmrc"]] as const) {
        const shipped = path.join(options.targetDirectory, from);
        if (fs.existsSync(shipped)) {
            fs.renameSync(shipped, path.join(options.targetDirectory, to));
        }
    }

    // Apply the selected template preset (swap the tables and their customizations)
    if (options.headless && options.explicitPreset) {
        // A headless project declares no tables, so there is nothing for a
        // preset to swap. Say so rather than accepting the flag and silently
        // dropping it.
        console.log(chalk.yellow(`  Ignoring --template ${options.preset}: a headless project declares no tables (no backend/schema).`));
    }
    let applied: TemplatePreset | null = null;
    if (!options.headless) {
        // When introspecting, the database is the source of truth: start from
        // the blank preset so example tables never register on top of the
        // tables the database has.
        if (options.introspect && options.preset !== "blank") {
            console.log(chalk.gray("  Using the blank template: backend/schema will come from your database."));
        }
        applied = await applyPreset(options.targetDirectory, options.introspect ? "blank" : options.preset);
        writeShippedSchema(options.targetDirectory, applied);
    }

    // Reduce the project to the selected shape
    await applyHeadless(options.targetDirectory, options.headless);

    // Not when introspecting: the tables are about to come from the
    // database, and `cora build` writes the graph they declare.
    if (!options.introspect) {
        writeShippedResourceGraph(options.targetDirectory, options.headless ? "headless" : applied ?? "blog");
    }

    // Replace placeholder project name in package.json files
    await replacePlaceholders(options);

    // Rename .env.example to .env if it exists and randomize secrets
    await configureEnvFile(options.targetDirectory, options.databaseUrl);

    // The manifest's build command is the project's package manager, not npm.
    // The template has to spell one of them, and `npm run build --workspace
    // frontend` in a pnpm project is a second package manager reading a
    // lockfile it did not write.
    await writeProjectPackageManagerIntoManifest(options.targetDirectory, options.pmCommands);
    // The scaffold's `.mcp.json` runs the project's own `@corabase/mcp`
    // through the package manager, and it ships spelled for pnpm.
    retargetScaffoldMcpConfig(options.targetDirectory, options.pm);

    // Before git, so the skills and MCP configs are in the initial commit.
    if (options.agents.length > 0) {
        console.log(chalk.gray("  Setting up AI coding agents..."));
        printAgentSetup(configureAgents(options.agents, options.targetDirectory, undefined, options.pm), options.pm);
    }

    // Inside a larger repository, an assistant started at its root loads none of
    // the project's agent files: write the rules there too (utils/root-pointer).
    // Before git init, which would make the project its own repository root.
    reportRootPointers(writeRootPointers(options.targetDirectory, options.templateDirectory));

    // Create the repository now, but commit at the very end — see
    // commitScaffold below for why the two halves are separated.
    const gitInitialized = options.git ? await initGitRepository(options.targetDirectory) : false;

    const { pm, pmCommands } = options;
    const installCmd = pmCommands.install;
    const execCmd = pmCommands.exec("cora", ["schema", "introspect", "--force"]);
    // No --schema-dir: backend/schema is the default, and a path written
    // here is resolved from where the reader runs it — the project root.
    const generateCmd = pmCommands.exec("cora", ["schema", "generate"]);

    // Whether the install succeeded, so a failed one is printed as a step still to take.
    let installed = false;
    if (options.installDeps) {
        console.log("");
        console.log(chalk.gray(`  Installing dependencies with ${pm}...`));
        console.log("");
        try {
            await execa(installCmd[0], installCmd.slice(1), {
                cwd: options.targetDirectory,
                stdio: "inherit"
            });
            installed = true;
        } catch {
            console.warn(chalk.yellow(`  Warning: Failed to install dependencies. You may need to run \`${installCmd.join(" ")}\` manually.`));
        }
    }

    // Whether introspection actually ran and produced backend/schema. The next
    // steps below report what really happened, so a skipped or failed
    // introspection is never announced as a success.
    let introspected = false;

    if (options.introspect) {
        console.log("");
        if (options.installDeps) {
            console.log(chalk.gray("  Introspecting the database into backend/schema..."));
            console.log("");
            try {
                // --force replaces the blank preset's schema with the database's tables
                await execa(execCmd[0], execCmd.slice(1), {
                    cwd: options.targetDirectory,
                    stdio: "inherit",
                    // Tells the driver it runs inside init, which closes on its
                    // own next steps: no migration-oriented advice in between.
                    env: { CORABASE_INIT_SCAFFOLD: "1" }
                });
                // The scaffold holds the blank preset's schema.generated.ts;
                // regenerate it from the introspected tables or the
                // backend serves a schema that doesn't match the database.
                await execa(generateCmd[0], generateCmd.slice(1), {
                    cwd: options.targetDirectory,
                    stdio: "inherit",
                    env: { CORABASE_INIT_SCAFFOLD: "1" }
                });
                console.log(chalk.green("  Database successfully introspected!"));
                introspected = true;
            } catch {
                console.warn(chalk.yellow("  Warning: Failed to introspect database automatically."));
                console.warn(chalk.yellow(`  You can run \`${execCmd.join(" ")}\` then \`${generateCmd.join(" ")}\` manually after setup.`));
            }
        } else {
            console.warn(chalk.yellow("  Skipping introspection because dependencies were not installed."));
            console.warn(chalk.yellow(`  Run \`${installCmd.join(" ")}\` then \`${execCmd.join(" ")}\` manually.`));
        }
    }

    if (gitInitialized) await commitScaffold(options.targetDirectory);

    await linkScaffoldToCloud(options);

    // Success message
    console.log("");
    console.log(`${chalk.green.bold("✓")} Project ${chalk.bold(options.projectName)} created successfully!`);
    console.log("");
    console.log(chalk.bold("🤖 AI agents"));
    console.log("");
    for (const line of agentNextSteps(options.agents, options.interactive === true, pmCommands)) console.log(line);
    console.log("");
    for (const line of appMcpNextSteps(pmCommands)) console.log(line);
    console.log("");
    console.log(chalk.gray("Docs: https://corabase.dev/docs"));
    const repo = initRepoLine(hasSeenStarNudge(), { isTTY: Boolean(process.stdout.isTTY), env: process.env });
    console.log(repo.nudge ? repo.line : chalk.gray(repo.line));
    if (repo.nudge) markStarNudgeSeen();

    // Asked once the project exists and has been reported, and before the
    // next steps: nothing has been written or transmitted up to this line —
    // declining leaves no id and no file. See telemetry/consent.ts for why
    // the order matters.
    //
    // `--yes` and non-TTY runs never reach the prompt, so CI behaviour is
    // unchanged.
    const initProperties = {
        preset: options.headless ? "none" : options.preset,
        headless: Boolean(options.headless),
        package_manager: options.pm,
        installed_deps: Boolean(options.installDeps),
        introspected,
        own_database: Boolean(options.databaseUrl),
        cloud_linked: Boolean(options.cloudProject),
        git: Boolean(options.git),
        duration: durationBucket(Date.now() - startedAt)
    };
    // `reAskDeclined`: scaffolding is the one moment where asking again is an
    // offer rather than nagging. See PromptOptions.
    if (await promptForConsent({ reAskDeclined: true })) {
        await recordEvent("cli.init", initProperties, { projectRoot: options.targetDirectory });
    }

    // The next steps are the last thing printed, so what to do is what the
    // reader sees when init returns.
    console.log("");
    console.log(chalk.bold("Next steps:"));
    console.log("");
    const nextSteps = initNextSteps({
        headless: options.headless,
        ownDatabase: Boolean(options.databaseUrl),
        introspect: Boolean(options.introspect),
        introspected,
        installed,
        // The path the user has to type, not the project's basename: `init
        // apps/my-app` must say `cd apps/my-app`, and `init .` needs no cd at all
        // because they are already standing in the project.
        cdTarget: formatCdTarget(process.cwd(), options.targetDirectory),
        pm: pmCommands,
        // The blog and e-commerce templates ship example rows; blank has no tables.
        seed: !options.headless && !options.introspect && (applied ?? options.preset) !== "blank"
    });
    for (const line of nextSteps) console.log(line);
    console.log("");
}

/**
 * Reduce the scaffolded project to the chosen shape.
 *
 * The base template is Mode B: `backend/` and `frontend/`. `--headless` is
 * Mode A: it drops `frontend/` and `backend/schema/` — there is nothing to
 * declare, since the server derives its API from the database — and overlays
 * the files that differ (`templates/overlays/baas/`).
 *
 * `backend/storage.ts` stays, replaced by the overlay's stricter default.
 * Storage is not under row-level security, so a deployment with file storage
 * enabled and no access model serves every user's files to every signed-in
 * user; the server refuses to boot in that state, and the scaffold's own
 * docker-compose.yml enables storage — without the hook the first
 * `docker compose up` would crash-loop.
 *
 * Declaring tables later is one step: create `backend/schema/index.ts`. The
 * overlay's README says so.
 */
async function applyHeadless(targetDirectory: string, headless: boolean): Promise<void> {
    if (!headless) return;

    fs.rmSync(path.join(targetDirectory, "frontend"), { recursive: true,
force: true });
    // `cora dev` and `cora build` read the absence of this directory as
    // "introspect from the database".
    fs.rmSync(path.join(targetDirectory, "backend", "schema"), { recursive: true,
force: true });
    // Generated from backend/schema; a headless project reads the live schema.
    fs.rmSync(path.join(targetDirectory, "backend", "src", "schema.generated.ts"), { force: true });
    // Rows for the blog's tables, which a headless project does not declare.
    fs.rmSync(path.join(targetDirectory, "scripts", "seed.ts"), { force: true });

    const overlayDir = path.resolve(cliRoot!, "templates", "overlays", "baas");
    if (!fs.existsSync(overlayDir)) {
        console.error(`${chalk.red.bold("ERROR")} Headless template overlay not found at ${overlayDir}`);
        process.exit(1);
    }

    await cp(overlayDir, targetDirectory, {
        recursive: true,
        force: true,
        filter: (source: string) => {
            const basename = path.basename(source);
            return basename !== "node_modules" && basename !== ".DS_Store";
        }
    });
}

/**
 * Rewrite `corabase.json`'s static-app build command for this project's package manager.
 *
 * The template must spell one of them, and it spells npm. In a pnpm project
 * that is a second package manager invoked against a lockfile it did not
 * write — `cora build` then either installs a second tree or fails on a
 * workspace flag npm and pnpm spell differently.
 */
async function writeProjectPackageManagerIntoManifest(
    targetDirectory: string,
    pmCommands: PMCommands
): Promise<void> {
    const manifestPath = path.join(targetDirectory, "corabase.json");
    if (!fs.existsSync(manifestPath)) return;

    try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
            apps?: Record<string, { type?: string; root?: string; build?: string }>;
        };
        let changed = false;
        for (const app of Object.values(manifest.apps ?? {})) {
            if (app.type !== "static" || !app.root || !app.build) continue;
            const rewritten = pmCommands.runWorkspace(app.root, "build").join(" ");
            if (rewritten !== app.build) {
                app.build = rewritten;
                changed = true;
            }
        }
        if (changed) {
            fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 4)}\n`, "utf8");
        }
    } catch {
        // A manifest that will not parse is `cora build`'s problem to report,
        // and scaffolding must not fail on a cosmetic rewrite.
    }
}

/**
 * The blog preset's own files: the template ships the blog preset, and these
 * are what another preset takes out before laying its own files over it.
 * `users` — the table and its customization — is shared by every preset, and
 * `backend/schema/index.ts` and `frontend/src/App.tsx` are replaced by the
 * preset's copies.
 *
 * Exported for `check:templates` and the init tests, which materialise each
 * preset exactly as this does.
 */
export const BLOG_PRESET_FILES: readonly string[] = [
    "backend/schema/posts.ts",
    "backend/schema/authors.ts",
    "backend/schema/tags.ts",
    "frontend/src/cms/posts.tsx",
    "frontend/src/cms/authors.tsx",
    "frontend/src/cms/tags.tsx",
    "scripts/seed.ts"
];

/** Where a non-blog preset's files ship: `templates/presets/<preset>/`, laid out as in a project. */
export function presetOverlayPath(preset: Exclude<TemplatePreset, "blog">): string {
    return path.resolve(cliRoot!, "templates", "presets", preset);
}

/**
 * Lay the preset's tables and customizations over the blog preset the template
 * ships. Returns the preset actually applied.
 */
export async function applyPreset(targetDirectory: string, preset: TemplatePreset): Promise<TemplatePreset> {
    if (preset === "blog") return preset;
    const presetDir = presetOverlayPath(preset);
    if (!fs.existsSync(presetDir)) {
        console.warn(chalk.yellow(`  Warning: Preset "${preset}" not found, falling back to the blog template.`));
        return "blog";
    }
    for (const file of BLOG_PRESET_FILES) {
        fs.rmSync(path.join(targetDirectory, file), { force: true });
    }
    await cp(presetDir, targetDirectory, {
        recursive: true,
        force: true,
        filter: (source: string) => path.basename(source) !== ".DS_Store"
    });
    return preset;
}

/**
 * Where the generated Drizzle schema for each preset ships, beside the template.
 *
 * `cora dev` regenerates `backend/src/schema.generated.ts` on every start, and
 * the Studio's schema editor refuses to commit over a dirty copy of it — a
 * schema change must not sweep up somebody's work in progress. So whatever
 * `init` writes there, and commits under `--git`, has to be byte-for-byte what
 * that first regeneration produces. A stub (`export const tables = {}`) was
 * rewritten on the first `cora dev`, and every new project's first Studio
 * edit was refused with `SCHEMA_EDIT_DIRTY_TREE` before its owner had changed
 * a thing.
 *
 * The file cannot be generated here: generation loads `backend/schema`, and
 * its files import `@corabase/server/schema`, which the project does not have
 * until it is installed — `init --git` without `--install` commits first. So
 * each preset's output is generated in this repository and shipped, and
 * `init-generated-schema.test.ts` fails the moment one of them differs from
 * what the generator writes for that preset's tables.
 *
 * Outside `templates/template` on purpose: a preset's schema must not be
 * copied into a project that chose another preset.
 */
export function shippedSchemaPath(preset: TemplatePreset): string {
    return path.resolve(cliRoot!, "templates", "generated-schemas", `${preset}.ts`);
}

/** Write the preset's generated schema to `backend/src/schema.generated.ts`. */
function writeShippedSchema(targetDirectory: string, preset: TemplatePreset): void {
    const destination = path.join(targetDirectory, "backend", "src", "schema.generated.ts");
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(shippedSchemaPath(preset), destination);
}

/** A scaffold's shape, for the resource graph it ships with: a preset, or headless. */
export type ScaffoldShape = TemplatePreset | "headless";

/**
 * Where each scaffold shape's `rebase.resources.json` ships, beside the template.
 *
 * `cora resources --check` is the CI gate for that file, and a fresh
 * scaffold failed it before anything had changed: `backend/resources.ts`
 * declares `main = database()`, `backend/functions/hello.ts` is a function,
 * and nothing had written the graph — `cora build` does, on its first run.
 * So `init` writes it, and a fresh project starts consistent with its own
 * gate, with the file in its first commit.
 *
 * It cannot be derived here for the reason the schema cannot (see
 * `shippedSchemaPath`): deriving evaluates `backend/schema`, which imports
 * `@corabase/server/schema`, and the project has none until it is installed. So
 * each shape's graph is derived in this repository and shipped, and
 * `init-resource-graph.test.ts` fails the moment one differs from what
 * `cora resources --write` writes for that shape.
 */
export function shippedResourceGraphPath(shape: ScaffoldShape): string {
    return path.resolve(cliRoot!, "templates", "resource-graphs", `${shape}.json`);
}

/** Write the shape's resource graph to `rebase.resources.json`. */
function writeShippedResourceGraph(targetDirectory: string, shape: ScaffoldShape): void {
    fs.copyFileSync(shippedResourceGraphPath(shape), path.join(targetDirectory, "rebase.resources.json"));
}

/**
 * The one registry call `init` makes, and what it is for.
 *
 * Every `@corabase/*` package in this repository carries the same version —
 * `check:publishable-set` fails the build on the first PR after a bump if any
 * of them drifts — so the version to pin is known before the network is
 * touched: it is this CLI's own. Asking npm eleven times, once per package,
 * bought nothing but eleven chances to hang. On a slow connection that was the
 * slowest part of `init`; on no connection it was eleven timeouts before a
 * fallback to `"latest"`, which is the one answer that produces a project
 * mixing framework eras.
 *
 * One call remains, and it asks a different question. Lockstep is enforced in
 * the repository, not on the registry: a release can still ship the CLI and
 * leave a package behind, which is exactly what happened to
 * `@corabase/agent-skills` across three releases. So this probes a single
 * package — `@corabase/server`, the one a project cannot run without — to see
 * whether this version really made it out. A gap is a refusal, because the
 * alternative is scaffolding a project that cannot install.
 *
 * Unreachable is NOT a refusal. `init` offline is a legitimate thing to do,
 * and the pin it would write is the same pin the probe would have confirmed.
 * It says so and carries on.
 */
type ReleaseProbe =
    | { kind: "published" }
    | { kind: "gap"; found: string }
    | { kind: "unreachable"; reason: string };

/** The package the probe asks about. Not the CLI: the CLI is what is running. */
const RELEASE_PROBE_PACKAGE = "@corabase/server";

async function probeRelease(version: string): Promise<ReleaseProbe> {
    try {
        const { stdout } = await execa("npm", ["view", `${RELEASE_PROBE_PACKAGE}@${version}`, "version"]);
        if (stdout.trim() === version) return { kind: "published" };
        // npm answers an unpublished version with empty output rather than an
        // error on some registries. Empty is a gap, not a success.
        return { kind: "gap", found: stdout.trim() || "nothing" };
    } catch (error) {
        const text = `${(error as { stderr?: string }).stderr ?? ""}${(error as Error).message ?? ""}`;
        if (/E404|404 Not Found|No match(ing)? version/i.test(text)) {
            return { kind: "gap", found: "nothing" };
        }
        return { kind: "unreachable", reason: firstLine(text) || "the registry could not be reached" };
    }
}

function firstLine(text: string): string {
    return text.split("\n").map(l => l.trim()).filter(Boolean)[0] ?? "";
}

async function replacePlaceholders(options: InitOptions) {
    const filesToProcess = TEMPLATE_PLACEHOLDER_FILES;

    // `unknown` only when the manifest could not be read at all, which is the
    // same "nothing to pin, nothing to confirm" case `latest` used to stand for.
    const version = cliVersion();

    const fileContents = new Map<string, string>();
    const allPackages = new Set<string>();

    for (const file of filesToProcess) {
        const fullPath = path.resolve(options.targetDirectory, file);
        if (!fs.existsSync(fullPath)) continue;
        const content = fs.readFileSync(fullPath, "utf-8");
        fileContents.set(fullPath, content);

        const matches = [...content.matchAll(/"(@corabase\/[^"]+)":\s*"workspace:\*"/g)];
        for (const match of matches) allPackages.add(match[1]);
    }

    // `latest` means this CLI could not read its own manifest — there is no
    // version to confirm, and nothing to gain from asking.
    const skipProbe = parseEnvBoolean(process.env.CORABASE_E2E) === true || version === "unknown";
    const probe: ReleaseProbe = skipProbe ? { kind: "published" } : await probeRelease(version);

    if (probe.kind === "gap") {
        throw new Refusal(
            `Corabase ${version} is not fully published to npm.\n\n` +
            `${RELEASE_PROBE_PACKAGE} has no ${version} release — the registry has ${probe.found}.\n` +
            `Every @corabase package ships at one version, so scaffolding would pin ${allPackages.size}\n` +
            `dependencies at a version that is not there, and the install would fail.\n\n` +
            "That is a release gap in Corabase itself — not a problem with your machine,\n" +
            "your network, or your package manager.\n\n" +
            "Stopped before writing dependency versions or installing anything. The\n" +
            `project directory ${path.basename(options.targetDirectory)}/ was created and is safe to delete.\n` +
            "Please report this."
        );
    }

    if (probe.kind === "published") {
        console.log(chalk.gray(`  Pinning ${allPackages.size} @corabase package(s) to ${version}...`));
    }

    if (probe.kind === "unreachable") {
        console.log(chalk.gray(`  Pinning @corabase packages to ${version} (this CLI's version).`));
        console.log(chalk.yellow(`  Could not reach npm to confirm the release: ${probe.reason}`));
        console.log(chalk.gray("  The pin is right either way — install will say so if the version is missing."));
    }

    for (const [fullPath, originalContent] of fileContents.entries()) {
        fs.writeFileSync(fullPath, fillTemplatePlaceholders(originalContent, options.projectName, version), "utf-8");
    }
}


/** `undefined` binds the wildcard address, which is a different question — see isPortAvailable. */
function canBind(port: number, host?: string): Promise<boolean> {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once("error", (err: NodeJS.ErrnoException) => {
            // The host has no such address family at all — a v4-only machine
            // asked about `::1`. Nothing can be listening on an address that
            // cannot exist, so this is free rather than taken.
            resolve(err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL");
        });
        server.once("listening", () => {
            server.close(() => resolve(true));
        });
        if (host === undefined) server.listen(port);
        else server.listen(port, host);
    });
}

/**
 * Whether `port` is free — on the wildcard address *and* on both loopback addresses.
 *
 * All three, because on macOS/BSD a successful bind does not mean the port is
 * unused. Sockets carry `SO_REUSEADDR` (Node sets it), under which a wildcard
 * bind and a specific-address bind on the same port do not conflict — in either
 * direction. So each probe alone has a blind spot, and they are different ones:
 *
 * - **Wildcard only** (what this used to do) misses a server bound to
 *   `127.0.0.1` and `[::1]` — a Homebrew or Postgres.app install, i.e. most
 *   developer machines. 5432 was reported free while it was already serving
 *   another project's database. Docker then published `*:5432` for the same
 *   reason and the container started cleanly, with no "port already allocated"
 *   error anywhere to hint at the collision. `DATABASE_URL` pointed at
 *   `localhost:5432`, `localhost` resolves to `::1` first, and every command
 *   reported success while reading and writing the *pre-existing* database — a
 *   `db push` would have created tables, roles and RLS policies inside it.
 *
 * - **Loopback only** misses the opposite case: Docker Desktop publishes a
 *   container's port on `*`, and a specific-address bind succeeds right past it.
 *   That port is free to probe and unusable to publish, so `docker compose up -d
 *   db` fails on "Bind for 0.0.0.0:PORT failed: port is already allocated" —
 *   loudly, but only after the project has been generated around the bad port.
 *
 * Requiring all three costs three sockets and leaves neither gap. The wildcard
 * bind is the one the container itself has to make; the loopback binds are the
 * addresses `DATABASE_URL` will actually name.
 */
export async function isPortAvailable(port: number): Promise<boolean> {
    return (await canBind(port)) && (await canBind(port, "127.0.0.1")) && (await canBind(port, "::1"));
}

/** The range a project's compose port search starts in: 5433–5632. */
const COMPOSE_DB_PORT_FIRST = 5433;
const COMPOSE_DB_PORT_SPAN = 200;

/**
 * Where this project's compose port search starts: a port derived from its path.
 *
 * Every project used to start at 5432 and take the first free port. Nothing a
 * scaffold does claims that port — its container does not exist yet — so
 * projects scaffolded side by side all landed on the same one: blog, ecommerce
 * and blank all got 5433. `cora dev --docker` in the second one then found
 * the first one's database answering there.
 *
 * Not 5432 at all: it is the port a Postgres installed on this machine later
 * will take, and on macOS a container publishing `*:5432` and a server bound to
 * loopback do not even collide loudly (see {@link isPortAvailable}).
 */
export function composeDbPortStart(targetDirectory: string): number {
    const digest = crypto.createHash("sha256").update(path.resolve(targetDirectory)).digest();
    return COMPOSE_DB_PORT_FIRST + (digest.readUInt32BE(0) % COMPOSE_DB_PORT_SPAN);
}

/**
 * The host port this project's compose `db` service publishes.
 *
 * From {@link composeDbPortStart} upwards, the first port nothing listens on
 * ({@link isPortAvailable}) and no container on this machine is bound to,
 * running or stopped: a stopped project's `db` container takes its port back
 * the moment it starts, and a TCP probe cannot see it. Docker that cannot be
 * asked claims nothing. `probes` stands in for both in the tests.
 */
export async function chooseComposeDbPort(
    targetDirectory: string,
    probes: {
        isFree?: (port: number) => Promise<boolean>;
        claimed?: () => Promise<Set<number> | null>;
    } = {}
): Promise<number> {
    const isFree = probes.isFree ?? isPortAvailable;
    const claimed = (await (probes.claimed ?? dockerClaimedPorts)()) ?? new Set<number>();
    let port = composeDbPortStart(targetDirectory);
    while (claimed.has(port) || !(await isFree(port))) {
        port++;
    }
    return port;
}

/**
 * The CLI's own version, which is the runtime image tag a scaffolded project
 * pins. They move together: the CLI, the packages and the runtime image are cut
 * from one release, so the version that installed the project is the version
 * whose runtime can boot its bundle.
 *
 * Falls back to `latest` only when the CLI cannot read its own manifest — a
 * floating tag is worse than a pinned one, but better than a compose file that
 * names a version that was never published.
 */
function readCliVersion(): string {
    const version = cliVersion();
    return version === "unknown" ? "latest" : version;
}

/**
 * The runtime image tag to pin, given the version of the CLI doing the scaffolding.
 *
 * Only a stable release publishes `rebasepro/server` — a multi-arch build on
 * every push to main would cost minutes per commit for an image nobody pulls.
 * So pinning a prerelease CLI's own version writes a tag that cannot exist, and
 * `docker compose up` fails on `manifest unknown`, which is the same dead end
 * as the missing-repository bug this pinning was added to prevent.
 *
 * A prerelease therefore falls back to `latest`, which is correct rather than
 * merely available: a bundle's manifest declares the runtime range it needs
 * (`^1`), the image supplies only `@corabase/server`, and the framework a
 * bundle runs is installed from its own `deps.declared` at boot. The current
 * stable runtime boots a canary bundle by design.
 *
 * A floating tag is a real cost — it is what pinning exists to avoid — so say
 * so in the file rather than leaving a reader to discover it.
 */
export function resolveRuntimeImageTag(cliVersion: string): { tag: string; note?: string } {
    // Semver prerelease: everything after the first `-`. `0.13.1-canary.gcd6689e`.
    if (/^\d+\.\d+\.\d+-/.test(cliVersion)) {
        return {
            tag: "latest",
            note: `# Scaffolded by a prerelease CLI (${cliVersion}), which publishes no runtime image,\n` +
                "# so this floats to the newest stable runtime. Pin an exact version once you\n" +
                "# deploy: a moving tag changes what you are running with no version changing."
        };
    }
    return { tag: cliVersion };
}

/**
 * Set `KEY=value` in a .env body, whether the key ships set, commented out or
 * missing entirely.
 *
 * The missing case is not hypothetical: `configureEnvFile` runs against
 * whatever `.env.example` is in the target directory, which for a project
 * scaffolded from an older template — or from one somebody edited — may not
 * carry a key this version of `init` is expected to write. Silently skipping it
 * produces a `.env` that satisfies no `${VAR:?…}` in the compose file, which
 * surfaces as a stack that refuses to interpolate rather than as anything
 * pointing back here.
 */
function setEnvValue(content: string, key: string, value: string, header?: string): string {
    const line = new RegExp(`^#?\\s*${key}=.*$`, "m");
    if (line.test(content)) return content.replace(line, `${key}=${value}`);
    return `${content.trimEnd()}\n\n${header ? `${header}\n` : ""}${key}=${value}\n`;
}

/**
 * `sslmode=disable` on a URL that names a database on this machine and says
 * nothing about TLS.
 *
 * A local Postgres — Homebrew, Postgres.app, a container — serves no TLS, and
 * Atlas, which `cora db push`, `db generate` and `db migrate` run, requires it
 * unless the URL says otherwise: `pq: SSL is not enabled on the server`. The URL
 * `init` writes when it picks the database has always carried the parameter; a
 * URL passed with `--database-url` reached `.env` without it, so the app
 * connected and the first push failed.
 *
 * Only a loopback address, and only when the URL names no `sslmode` or `ssl` of
 * its own: another machine's TLS is not ours to turn off, and a choice the
 * developer wrote down is theirs. A `host` or `hostaddr` parameter is the real
 * address (a socket directory, say), so that URL is left as given too, and so
 * is anything this cannot parse.
 */
export function disableSslOnLoopback(connectionString: string): string {
    let url: URL;
    try {
        url = new URL(connectionString);
    } catch {
        return connectionString;
    }
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return connectionString;
    if (["sslmode", "ssl", "host", "hostaddr"].some(param => url.searchParams.has(param))) return connectionString;

    // `hostname` keeps an IPv6 literal's brackets.
    const host = url.hostname.replace(/^\[(.+)\]$/, "$1");
    const loopback = host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127(?:\.\d{1,3}){3}$/.test(host);
    if (!loopback) return connectionString;

    // Appended to the query as it stands, so the percent-encoding `pinSearchPath`
    // chose for `options` — the form libpq accepts — is kept byte for byte.
    url.search = url.search ? `${url.search}&sslmode=disable` : "?sslmode=disable";
    return url.toString();
}

export async function configureEnvFile(targetDirectory: string, databaseUrl?: string) {
    const envExamplePath = path.join(targetDirectory, ".env.example");
    const envPath = path.join(targetDirectory, ".env");
    if (fs.existsSync(envExamplePath) && !fs.existsSync(envPath)) {
        // Copy .env.example → .env (keep .env.example as a reference in the repo)
        fs.copyFileSync(envExamplePath, envPath);
        // Owner-only from the first byte. `copyFileSync` copies the *source's*
        // permissions and the packaged `.env.example` is 0644, so the file that
        // is about to receive a generated JWT_SECRET, the database password and
        // CORABASE_SERVICE_KEY was world-readable for the whole of `init` — on a
        // shared build box or a multi-user machine, any local account could read
        // another project's service key, which the API treats as a full admin
        // credential. `.rebase/state.json` (dev-port.ts) and `telemetry.json`
        // are both 0600 for the same reason; this file holds strictly more.
        fs.chmodSync(envPath, 0o600);

        // Generate secure random strings
        const jwtSecret = crypto.randomBytes(32).toString("hex");
        const dbPassword = crypto.randomBytes(16).toString("hex");
        const serviceKey = crypto.randomBytes(48).toString("base64");
        // base64url rather than base64 or hex: 24 characters, comfortably past
        // the runtime's 12-character floor, and every character it can produce
        // is one dotenv and Compose interpolation read back unchanged. `+`, `/`
        // and `=` are fine in a .env value but not obviously so to a reader
        // about to paste one into a shell, and `#` — which hex cannot produce
        // but a passphrase generator might — would truncate the line.
        const adminPassword = crypto.randomBytes(18).toString("base64url");

        let envContent = fs.readFileSync(envPath, "utf-8");

        // The banner is written for the file being read as a template. This
        // copy *is* the filled-in one — it already carries a generated
        // JWT_SECRET, service key and database password — and telling its
        // reader to "copy this file to .env and fill in the values" invites
        // exactly the overwrite the README warns against two paragraphs later.
        envContent = envContent.replace(
            /^(# ║ {2})(Copy this file to \.env and fill in the values)( +║)$/m,
            (_match, open: string, old: string, close: string) => {
                const replacement = "Generated by `cora init` — the secrets below are already set";
                // Keep the box drawn: pad or clip to the width the line had.
                const width = old.length + close.length - 1;
                return open + replacement.slice(0, width).padEnd(width, " ") + "║";
            }
        );

        envContent = envContent.replace(
            /^JWT_SECRET=.*$/m,
            `JWT_SECRET=${jwtSecret}`
        );

        // Ships commented out in .env.example. Left unset, the server generates
        // one on every boot and silently invalidates the previous run's tokens,
        // so write a stable one now rather than making each restart a logout.
        envContent = envContent.replace(
            /^#\s*CORABASE_SERVICE_KEY=.*$/m,
            `CORABASE_SERVICE_KEY=${serviceKey}`
        );

        // Read back rather than hardcoded, so this tracks whatever PORT the
        // generated .env ends up carrying. `docker-compose.yml` publishes the
        // api as `${PORT:-3001}:3001`.
        const composeApiPort = /^PORT=(\d+)/m.exec(envContent)?.[1] ?? "3001";

        // Also ships commented out, and left that way the very first command
        // this project tells you to run does not work.
        //
        // `docker-compose.yml` declares `CORS_ORIGINS: ${CORS_ORIGINS:?…}` on
        // the `api` service — deliberately required, because an API that
        // guesses its allowed origins eventually allows the wrong one. But
        // Compose interpolates the WHOLE file before selecting services, so
        // `docker compose up -d db` — step 1 of the "Next steps" printed at the
        // end of `cora init` — failed on a variable the `db` service does not
        // use. So did `docker compose config`: the file could not be read at all.
        //
        // The guard is right; a generated project should satisfy it. The compose
        // stack serves the bundled admin from the `api` container on ${PORT},
        // so that is the origin a browser loads it from. A deployment still has
        // to set its own, and gets a visible CORS failure rather than a silent
        // one if it forgets.
        envContent = envContent.replace(
            /^#\s*CORS_ORIGINS=.*$/m,
            `CORS_ORIGINS=http://localhost:${composeApiPort}`
        );

        // The first admin, named rather than raced for.
        //
        // `docker-compose.yml` runs the api service with NODE_ENV=production,
        // and in production the first-registration-becomes-admin window is
        // shut — deliberately, because the compose stack is serving before its
        // operator has typed anything and whoever found the sign-up form first
        // would own it. A closed window needs a way in that is not a race, and
        // this is it: the account is named in the same file that already holds
        // the JWT secret and the database password.
        //
        // Written by `init` rather than left for the reader, because the
        // compose file declares both with `${VAR:?…}`: unset, `docker compose
        // up` does not produce a deployment without an admin, it produces a
        // file that refuses to interpolate — and it refuses for `docker compose
        // up -d db` too, which is step 1 of the "Next steps" printed below.
        //
        // The address is a placeholder the login route accepts. Not
        // `admin@localhost`: `POST /auth/login` parses its body with
        // `z.string().email()`, which rejects a domain with no dot, so that
        // address seeds an account and then 400s on every attempt to use it.
        // The runtime now refuses it at boot; this default is one it accepts.
        envContent = setEnvValue(
            envContent,
            "CORABASE_ADMIN_EMAIL",
            "admin@example.com",
            "# ── The first admin account, in production only ──────────────────────\n" +
            "# `cora dev` ignores both of these: on a laptop the first account to\n" +
            "# register becomes the admin, and it says so at boot. In production —\n" +
            "# `docker compose up`, or anything with NODE_ENV=production — that\n" +
            "# window is shut, because the server answers on a hostname before you\n" +
            "# have typed anything. So the operator names the account here instead.\n" +
            "# Created once, while the user table is empty. Change the email to\n" +
            "# yours, sign in, and change the password below."
        );
        envContent = setEnvValue(envContent, "CORABASE_ADMIN_PASSWORD", adminPassword);

        // Blank the build-time API URL rather than shipping `http://localhost:3001`.
        //
        // This is the one environment-specific value `init` used to leave alone,
        // and the chain that made it dangerous is fully closed: `.env.example`
        // ships the literal, `frontend/vite.config.ts` sets `envDir: ".."` so
        // `vite build` reads *this* file, and the managed bundle is built on the
        // developer's own machine — so `.env` being gitignored does not save
        // anyone. A stock scaffold deployed with `cora cloud deploy` served
        // HTML that passed every health check while every XHR from the live site
        // went to the developer's laptop. `cora cloud env set VITE_API_URL=…`
        // refuses build-time variables, so there was no recovery from the
        // platform side either.
        //
        // Empty is not a missing value, it is the correct one: the client falls
        // back to `window.location.origin`, which is the right shape for a
        // single-origin bundle and the only one that keeps working when a custom
        // domain is added. `cora dev` injects the port it actually bound, so
        // local development is unaffected.
        // The template ships it blank, so this is belt-and-braces for a project
        // whose .env.example was edited or predates that change.
        envContent = envContent.replace(/^#?\s*VITE_API_URL=.*$/m, "VITE_API_URL=");

        // Pin the runtime image `docker-compose.yml` pulls.
        //
        // The compose file reads `rebasepro/server:${CORABASE_VERSION:-latest}`,
        // and unset it resolves to `latest` — a tag that moves under a running
        // deployment. That is precisely the hazard `cloudbuild-runtime.yaml`
        // designed away for the managed fleet, which pins releases by digest
        // because "re-pushing a tag silently changes what the fleet is running
        // with no version anywhere changing". A self-hoster deserves the same
        // guarantee, and it costs one line here.
        //
        // It also makes the compose header's upgrade instruction true: "To
        // upgrade Corabase, change CORABASE_VERSION and restart" is a no-op while
        // the value is unset and the tag floats.
        const { tag: runtimeVersion, note } = resolveRuntimeImageTag(readCliVersion());
        const pinned = `${note ? `${note}\n` : ""}CORABASE_VERSION=${runtimeVersion}`;
        envContent = /^#?\s*CORABASE_VERSION=.*$/m.test(envContent)
            ? envContent.replace(/^#?\s*CORABASE_VERSION=.*$/m, pinned)
            : `${envContent.trimEnd()}\n\n# The Corabase runtime image tag docker-compose.yml pulls.\n# Change this and restart to upgrade; your project bundle is untouched.\n${pinned}\n`;

        if (databaseUrl) {
            if (/[\r\n]/.test(databaseUrl)) {
                throw new Refusal("Invalid DATABASE_URL: multiline values are not allowed.");
            }
            // A supplied URL used to be written through verbatim, which quietly
            // dropped the `search_path=public` pin the generated URL below has
            // always carried. Postgres defaults `search_path` to `"$user",
            // public`, and this project creates a `cora` schema — so on any
            // database whose role happens to be named `rebase` (the name every
            // template, compose file and deployment doc uses), unqualified SQL
            // resolves to `$user` and the project's tables get created in
            // `rebase` instead of `public`. Pinning here makes the two branches
            // agree; a URL that already pins something keeps it.
            // Imported lazily: this is the only line in `init` that needs the
            // Postgres package, and a static import would load pg + drizzle on
            // every CLI invocation.
            const { pinSearchPath } = await import("@corabase/server-postgres");
            const pinnedUrl = disableSslOnLoopback(pinSearchPath(databaseUrl));
            // DATABASE_PASSWORD is still written even though the URL points
            // elsewhere: docker-compose.yml interpolates it into both
            // POSTGRES_PASSWORD and the backend's own DATABASE_URL, defaulting
            // to `${DATABASE_PASSWORD:-changeme}`. Omitting it here shipped a
            // compose stack whose database password was literally "changeme",
            // on a service that publishes a host port by default.
            //
            // A replacer function, not a replacement string: in a string, `$$`,
            // `$&` and `$'` are patterns, and a password is free to contain
            // them — `pa$$w0rd` reached .env as `pa$w0rd`.
            envContent = envContent.replace(
                /^DATABASE_URL=.*$/m,
                () => `DATABASE_URL=${pinnedUrl}\nDATABASE_PASSWORD=${dbPassword}`
            );
        } else {
            const dbPort = await chooseComposeDbPort(targetDirectory);
            envContent = envContent.replace(
                /^DATABASE_URL=.*$/m,
                // sslmode=disable: the paired docker-compose Postgres has no TLS,
                // and Go-based tooling (atlas, via `cora db push`) defaults to
                // requiring SSL when the URL doesn't say otherwise.
                //
                // 127.0.0.1 rather than `localhost`: the name resolves to `::1`
                // first on macOS, so on a machine that already runs Postgres on
                // loopback the two addresses can reach two different servers.
                // An address cannot be ambiguous the way a name can.
                //
                // `%3D`, not a literal `=`, inside the `options` value. libpq
                // splits a URI query parameter on the FIRST `=` and rejects any
                // further one outright:
                //   extra key/value separator "=" in URI query parameter: "options"
                // That is every libpq caller — `pg_dump`/`pg_restore` behind
                // `cora db backup|restore`, and a plain `psql "$DATABASE_URL"`
                // copied out of this very file. It is not a version quirk; 15
                // through 18 all refuse it. node-postgres parses URLs itself and
                // accepts the literal form, which is why `cora dev` and
                // `cora db push` worked and this shipped broken for so long.
                // `pinSearchPath` (the --database-url branch above) has always
                // emitted the encoded form; this line is what disagreed.
                // Commented out, not omitted. `cora dev` starts a managed
                // PostgreSQL when nothing names a database, which is what makes
                // a fresh project one command rather than four. The compose URL
                // stays here, one `#` away, because the alternative — a project
                // that mentions Docker nowhere — makes switching to it a
                // documentation lookup instead of an edit.
                // Deliberately short: the header copied from `.env.example`
                // sits directly above and already says what unset means. Saying
                // it twice, in the first section of the first file a new
                // developer opens, is how a generated file starts reading like
                // boilerplate nobody wrote on purpose.
                [
                    "# Commented out on purpose — that is what selects the managed database.",
                    "# To use the docker-compose Postgres this project ships instead:",
                    "#   docker compose up -d db, then uncomment the line below.",
                    `# DATABASE_URL=postgresql://rebase_app:${dbPassword}@127.0.0.1:${dbPort}/rebase?options=-c%20search_path%3Dpublic&sslmode=disable`,
                    `DATABASE_PASSWORD=${dbPassword}`
                ].join("\n")
            );
            // The SSL note further down illustrates `sslmode=disable` with a
            // full URL, and this file was copied from `.env.example` before the
            // rewrite below gives that one this project's port.
            envContent = envContent.replaceAll("@localhost:5432/rebase", `@127.0.0.1:${dbPort}/rebase`);

            // `.env.example` is copied to `.env` and then kept, as the reference
            // that gets committed — so it is the one file in the project that
            // still carries the template's defaults after everything else has
            // been rewritten. Two of them are actively dangerous once the port
            // is derived per project:
            //
            //   - its `DATABASE_URL` is UNCOMMENTED, contradicting the rule the
            //     rest of the scaffold now states ("unset means the managed
            //     database"), and
            //   - it names `localhost:5432`, while this project's compose
            //     publishes ${dbPort}.
            //
            // Copying `.env.example` to `.env` is a near-universal habit, and on
            // a machine that already runs Postgres on 5432 — most developer
            // machines — the result is not a connection failure. It is a
            // successful connection to somebody else's database, which boot will
            // then provision. Comment it out and give it this project's port.
            const envExampleReference = path.join(targetDirectory, ".env.example");
            if (fs.existsSync(envExampleReference)) {
                let exampleContent = fs.readFileSync(envExampleReference, "utf-8");
                exampleContent = exampleContent.replace(
                    /^DATABASE_URL=postgresql:\/\/[^\n]*$/m,
                    [
                        "# Commented out on purpose — that is what selects the managed database.",
                        "# To use the docker-compose Postgres this project ships instead:",
                        "#   docker compose up -d db, then uncomment the line below in .env",
                        "#   (with DATABASE_PASSWORD from that file, not the placeholder here).",
                        `# DATABASE_URL=postgresql://rebase_app:changeme@127.0.0.1:${dbPort}/rebase?options=-c%20search_path%3Dpublic&sslmode=disable`
                    ].join("\n")
                );
                // The prose further down illustrates `sslmode=disable` with a
                // full DSN. It is commented and not meant to be copied whole,
                // but a file that names two different ports for one database
                // teaches the reader to distrust both.
                exampleContent = exampleContent.replaceAll(
                    "@localhost:5432/rebase",
                    `@127.0.0.1:${dbPort}/rebase`
                );
                fs.writeFileSync(envExampleReference, exampleContent, "utf-8");
            }

            // Also update docker-compose.yml with the dynamic host port if it has the default 5432 port mapping
            const dockerComposePath = path.join(targetDirectory, "docker-compose.yml");
            if (fs.existsSync(dockerComposePath)) {
                let dockerComposeContent = fs.readFileSync(dockerComposePath, "utf-8");
                dockerComposeContent = dockerComposeContent.replace(
                    /-\s*"5432:5432"/g,
                    `- "${dbPort}:5432"`
                );
                fs.writeFileSync(dockerComposePath, dockerComposeContent, "utf-8");
            }
        }

        // `mode` only applies when the file is created, and this one exists
        // already — so chmod as well, exactly as `writeStateFile` does.
        fs.writeFileSync(envPath, envContent, {
            encoding: "utf-8",
            mode: 0o600
        });
        fs.chmodSync(envPath, 0o600);
    }
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `createCorabaseApp` in 0.39. */
export { createCorabaseApp as createRebaseApp };
