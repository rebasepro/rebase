/**
 * `corabase cloud env` — a project's environment variables.
 *
 *   env list                Keys only — a value is NEVER printed here
 *   env set KEY=VALUE        Create/replace one variable (`--secret` ⇒ write-only)
 *   env set KEY --prompt     The same, typed at a hidden prompt (stored as a secret)
 *   env unset KEY            Remove one variable
 *   env reveal KEY           Release one non-secret value (a secret var 403s)
 *   env pull [--out .env]    Write revealable values to a local dotenv file
 *
 * With `--preview`, `list`, `set` and `unset` act on what the project's
 * PREVIEWS run with instead (`corabase cloud deploy --preview`), and `reset KEY
 * --preview` hands a variable back to production's value. A backend preview
 * starts from a copy of production's environment, live third-party keys
 * included; this is how a preview gets a test key instead, or none. Production
 * is never changed by any of them. `reveal CORABASE_SERVICE_KEY --preview <name>`
 * prints one backend preview's own service key (`service-key --preview`).
 *
 * Values are the sharp edge here. The list endpoint returns keys and never
 * values by design (a page load is not consent to spray a customer's secrets
 * through caches and logs), and a `--secret` variable is write-only: it can be
 * replaced but never read back. This mirrors `env-vars` exactly and refuses to
 * offer reveal for a secret variable rather than letting the server 403.
 */
import chalk from "chalk";
import fs from "fs";
import inquirer from "inquirer";
import path from "path";
import { isMissingRoute } from "./cron";
import { previewNameArg, revealPreviewServiceKey } from "./service-key";
import {
    requireClient,
    requireProject,
    displayProjectRef,
    parseCloudArgs,
    emit,
    printGroupHelp,
    confirmDestructive,
    keyValues,
    success,
    fail,
    reportError,
    type CloudClient
} from "./context";

/**
 * Reserved names the control plane will release the value of.
 *
 * They carry no row, so the listing above cannot see them, and a CLI that
 * required a row refused them before the server got a say. Kept as a list here
 * only so the refusal is skipped — the server is what decides, and it holds the
 * same allowlist for the reasons set out there.
 */
const PLATFORM_REVEALABLE_KEYS = ["CORABASE_SERVICE_KEY"];

interface EnvVarView {
    id: string;
    key: string;
    secret: boolean;
    valueSet: boolean;
    createdAt: string | null;
    updatedAt: string | null;
}

interface EnvVarListResponse {
    vars: EnvVarView[];
    pendingRedeploy: boolean | null;
    pendingSince: string | null;
    limits: {
        maxVars: number;
        maxValueBytes: number;
        maxTotalBytes: number;
        keyPattern: string;
        reservedKeys: string[];
    };
}

async function fetchEnvVars(client: CloudClient, projectId: string): Promise<EnvVarListResponse> {
    return client.functions.invoke<EnvVarListResponse>("env-vars", undefined, {
        method: "GET",
        path: projectId
    });
}

/** `--preview`: act on what the project's previews run with, not production. */
export const ENV_PREVIEW_FLAGS = { "--preview": Boolean } as const;

/** The control-plane function that holds preview overrides. */
const PREVIEWS_FUNCTION = "previews";

/** What the control plane shows of one preview override. */
interface PreviewEnvVarView {
    key: string;
    /** Previews run without this variable. */
    unset: boolean;
    secret: boolean;
    value?: string;
    updatedAt: string | null;
}

/** A refusal for a control plane that has no previews, or null for any other error. */
function previewsUnavailable(e: unknown): void {
    const err = e as { status?: number; message?: string; code?: string };
    if (err?.status === 404 && (err.code === "FUNCTION_NOT_FOUND" || isMissingRoute(err.message))) {
        fail(
            "This control plane does not serve preview deployments yet, so previews have no variables of their own. Nothing was changed.",
            "Production's variables are managed without --preview.",
            "previews_unavailable"
        );
    }
}

export async function envCommand(action: string | undefined, rawArgs: string[]): Promise<void> {
    switch (action) {
        case "list":
        case undefined:
            await listEnv(rawArgs);
            break;
        case "set":
            await setEnv(rawArgs);
            break;
        case "unset":
        case "delete":
        case "rm":
            await unsetEnv(rawArgs, action);
            break;
        case "reveal":
            await revealEnv(rawArgs);
            break;
        case "reset":
            await resetPreviewEnv(rawArgs);
            break;
        case "pull":
            await pullEnv(rawArgs);
            break;
        case "--help":
            printEnvHelp();
            break;
        default:
            fail(`Unknown env command: ${action}`, "Run `corabase cloud env --help`.", "unknown_command");
    }
}

/** A short human hint about redeploy state (the JSON carries `pendingRedeploy`). */
function pendingHint(pending: boolean | null): string | undefined {
    if (pending === true) return chalk.yellow("A variable changed since the last deploy — run `corabase cloud deploy` to apply it.");
    if (pending === null) return chalk.gray("Redeploy state is unknown (deployment history unavailable).");
    return undefined;
}

async function listEnv(rawArgs: string[]): Promise<void> {
    const { flags } = parseCloudArgs({ spec: ENV_PREVIEW_FLAGS,
rawArgs,
commandWords: 3,
command: "cloud env",
maxPositionals: 0 });
    const { client } = await requireClient(rawArgs);
    const projectId = await requireProject(rawArgs, client);
    const projectRef = displayProjectRef(rawArgs);
    if (flags["--preview"]) {
        await listPreviewEnv(client, projectId, projectRef);
        return;
    }
    try {
        const res = await fetchEnvVars(client, projectId);
        emit(
            () => {
                console.log("");
                console.log(chalk.bold(`  🔑 Environment — project ${projectRef}`));
                console.log("");
                if (!res.vars.length) {
                    console.log(chalk.gray("  No variables. Add one with `corabase cloud env set KEY=VALUE`."));
                    console.log("");
                    return;
                }
                for (const v of res.vars) {
                    const badges = [
                        v.secret ? chalk.magenta("secret") : undefined,
                        v.valueSet ? undefined : chalk.gray("empty")
                    ]
                        .filter(Boolean)
                        .join(" ");
                    // Deliberately no value — reveal is the only way to read one.
                    console.log(`  ${chalk.bold(v.key)}${badges ? `  ${badges}` : ""}`);
                }
                const hint = pendingHint(res.pendingRedeploy);
                if (hint) {
                    console.log("");
                    console.log(`  ${hint}`);
                }
                console.log("");
            },
            {
                projectId,
                pendingRedeploy: res.pendingRedeploy,
                pendingSince: res.pendingSince,
                // Never a value: keys + shape only.
                vars: res.vars.map((v) => ({
                    key: v.key,
                    secret: v.secret,
                    valueSet: v.valueSet,
                    createdAt: v.createdAt,
                    updatedAt: v.updatedAt
                })),
                limits: res.limits
            }
        );
    } catch (e) {
        reportError(e, "Failed to list environment variables");
    }
}

/** `env list --preview`: what previews run with instead of production's values. */
async function listPreviewEnv(client: CloudClient, projectId: string, projectRef: string): Promise<void> {
    let vars: PreviewEnvVarView[] = [];
    try {
        const res = await client.functions.invoke<{ vars: PreviewEnvVarView[] }>(PREVIEWS_FUNCTION, undefined, {
            method: "GET",
            path: `${projectId}/env`
        });
        vars = res.vars ?? [];
    } catch (e) {
        previewsUnavailable(e);
        reportError(e, "Failed to list preview variables");
    }
    emit(
        () => {
            console.log("");
            console.log(chalk.bold(`  🔑 Preview environment — project ${projectRef}`));
            console.log(chalk.gray("  Previews run with production's variables, except:"));
            console.log("");
            if (!vars.length) {
                console.log(chalk.gray("  Nothing — previews get production's values, live keys included."));
                console.log(chalk.gray("  Replace one with `corabase cloud env set KEY=VALUE --preview`."));
                console.log("");
                return;
            }
            for (const v of vars) {
                const what = v.unset
                    ? chalk.yellow("not set in previews")
                    : v.secret ? chalk.magenta("replaced (secret)") : "replaced";
                console.log(`  ${chalk.bold(v.key)}  ${what}`);
            }
            console.log("");
        },
        // Keys and shape only, as `env list` — a value is never listed.
        { projectId, preview: true, vars: vars.map(v => ({ key: v.key, unset: v.unset, secret: v.secret, updatedAt: v.updatedAt })) }
    );
}

/** Parse `KEY=VALUE` or `KEY VALUE` from the positional operands. */
export function parseEnvAssignment(operands: string[]): { key: string; value: string } | null {
    const first = operands[0];
    if (!first) return null;
    const eq = first.indexOf("=");
    if (eq > 0) {
        return { key: first.slice(0, eq).trim(),
value: first.slice(eq + 1) };
    }
    // `set KEY VALUE` form — VALUE is the next operand (may be absent ⇒ empty).
    return { key: first.trim(),
value: operands[1] ?? "" };
}

/**
 * Prefixes whose variables are read by a BUNDLER at build time, not by the
 * process at run time.
 *
 * These are the ones this command cannot deliver. A project's environment is
 * applied at rollout — after Kaniko has already built the image — so a
 * `VITE_API_URL` set here is present in the running container and absent from
 * the JavaScript that was compiled minutes earlier. Nothing fails: the variable
 * exists, the deploy succeeds, and the bundle carries `undefined` where the
 * value should be. The bug then presents in the browser as missing
 * configuration, which is several steps away from the cause.
 *
 * `import.meta.env` inlining is Vite's; `NEXT_PUBLIC_`/`PUBLIC_`/`REACT_APP_`
 * are the same contract in Next, Astro/SvelteKit and CRA.
 */
const BUILD_TIME_ENV_PREFIXES = ["VITE_", "NEXT_PUBLIC_", "PUBLIC_", "REACT_APP_"];

/** The prefix that makes `key` a build-time variable, or undefined. */
export function buildTimeEnvPrefix(key: string): string | undefined {
    return BUILD_TIME_ENV_PREFIXES.find((prefix) => key.toUpperCase().startsWith(prefix));
}

/** The flags `corabase cloud env set` takes, on top of the global cloud ones. */
export const ENV_SET_FLAGS = {
    "--secret": Boolean,
    "--force": Boolean,
    /* Read the value from standard input instead of the command line, where
       every process on the machine can read it (`ps`) and the shell keeps it
       in its history. The MCP server's `rebase_cloud_env_set` sets values this
       way. */
    "--stdin": Boolean,
    /* Type the value at a hidden prompt on this terminal: no echo, not on the
       command line, never in a chat transcript. Stored as a secret. */
    "--prompt": Boolean,
    ...ENV_PREVIEW_FLAGS
} as const;

/** Ask for one value without echoing it, and return what was typed. */
export type HiddenAsk = (message: string) => Promise<string>;

/**
 * Inquirer's password prompt with no mask: nothing is echoed, not even a
 * character count. On stderr, so the one JSON value `--json` promises stays
 * the only thing on stdout.
 */
const askHidden: HiddenAsk = async (message) => {
    const prompt = inquirer.createPromptModule({ output: process.stderr });
    const { value } = await prompt<{ value: string }>([{
        type: "password",
        name: "value",
        message,
        validate: (typed: string) => typed.length > 0 || "Type the value, or press Ctrl-C to cancel."
    }]);
    return value;
};

/**
 * The variable `env set KEY --prompt` names, or a refusal — before anything is
 * asked or sent. Refuses a value on the line too, `--stdin` beside it, and a
 * standard input that is not a terminal: nobody is there to type, and a pipe is
 * what `--stdin` reads.
 */
export function envKeyForPrompt(
    operands: string[],
    flags: { "--stdin"?: boolean },
    isTTY: boolean = process.stdin.isTTY === true
): string {
    const first = operands[0] ?? "";
    if (flags["--stdin"]) {
        fail("--prompt and --stdin are two ways to give the value; pass one.", "`corabase cloud env set KEY --prompt` on a terminal, or pipe it to `--stdin`.", "usage");
    }
    if (operands.length !== 1 || first.includes("=") || first.trim() === "") {
        fail(
            "With --prompt, name only the variable: `corabase cloud env set KEY --prompt`.",
            "The value is typed at the prompt, so it cannot also be on the command line.",
            "usage"
        );
    }
    if (!isTTY) {
        fail(
            "--prompt asks for the value on a terminal, and standard input is not one.",
            "Pipe it in instead: `printf %s \"$VALUE\" | corabase cloud env set KEY --stdin --secret`.",
            "input_required"
        );
    }
    return first.trim();
}

/** The value for `key`, typed at a hidden prompt. */
export async function envValueFromPrompt(key: string, ask: HiddenAsk = askHidden): Promise<{ key: string; value: string }> {
    return { key, value: await ask(`Value for ${key} (hidden, stored as a secret):`) };
}

/**
 * The value `env set KEY --stdin` was piped: everything on standard input,
 * less the one line ending `echo` and a here-string add. Refuses a terminal
 * (it would wait for a value nobody knows to type) and a line that also gives
 * the value, which would leave two candidates.
 */
export function envValueFromStdin(
    operands: string[],
    read: () => string = () => fs.readFileSync(0, "utf-8"),
    isTTY: boolean = process.stdin.isTTY === true
): { key: string; value: string } {
    const first = operands[0] ?? "";
    if (operands.length !== 1 || first.includes("=")) {
        fail(
            "With --stdin, name only the variable: `corabase cloud env set KEY --stdin`.",
            "The value is read from standard input, so it cannot also be on the command line.",
            "usage"
        );
    }
    if (isTTY) {
        fail(
            "--stdin reads the value from a pipe, and standard input is a terminal.",
            "Pipe it in: `printf %s \"$VALUE\" | corabase cloud env set KEY --stdin`.",
            "usage"
        );
    }
    return { key: first.trim(), value: read().replace(/\r?\n$/, "") };
}

/**
 * What `env set` was asked to store.
 *
 * The sharp one in this family: the old operand filter left `--project`'s value
 * in the operand list, so `corabase cloud env set KEY -p acme` parsed as the
 * `KEY VALUE` form and stored the project slug as KEY's value — a write that
 * succeeds, reports success, and is wrong. Strict parsing consumes `-p` with
 * its value, leaving `["KEY"]` and the documented empty value.
 *
 * A value beginning with `-` must use the `KEY=-v` form; the bare `KEY -v` form
 * is refused rather than guessed at, as everywhere else strict parsing is used.
 *
 * Exported so its tests drive the real parser rather than a copy of it.
 */
export function resolveEnvSetArgs(rawArgs: string[]) {
    const { flags, positionals } = parseCloudArgs({
        spec: ENV_SET_FLAGS,
        rawArgs,
        commandWords: 3, // cloud env set
        command: "cloud env set",
        maxPositionals: 2 // KEY=VALUE, or KEY VALUE
    });
    return { flags,
positionals,
assignment: parseEnvAssignment(positionals) };
}

async function setEnv(rawArgs: string[]): Promise<void> {
    const resolved = resolveEnvSetArgs(rawArgs);
    const args = resolved.flags;
    // Refused before any request, so a refusal costs nothing. A prompted value
    // is asked for last, once the project and the key have been accepted:
    // nobody should type a secret into a command that is about to refuse.
    const promptKey = args["--prompt"] ? envKeyForPrompt(resolved.positionals, args) : undefined;
    const parsed = promptKey !== undefined
        ? { key: promptKey, value: "" }
        : args["--stdin"] ? envValueFromStdin(resolved.positionals) : resolved.assignment;
    const { client } = await requireClient(rawArgs);
    const projectId = await requireProject(rawArgs, client);
    const projectRef = displayProjectRef(rawArgs);

    if (!parsed || !parsed.key) {
        fail("Usage: corabase cloud env set KEY=VALUE [--secret]", undefined, "usage");
    }

    // Refused rather than warned. A warning is the wrong instrument here: this
    // command is most often run non-interactively, where a warning scrolls past
    // and the variable is stored anyway — leaving a project that looks
    // configured, deploys clean, and is broken in the browser. `--force` exists
    // because a custom build could legitimately read one of these at run time.
    const buildTimePrefix = buildTimeEnvPrefix(parsed!.key);
    if (buildTimePrefix && !args["--force"]) {
        fail(
            `${parsed!.key} is read by your bundler at BUILD time, and project variables are applied at ` +
                "rollout — after the image is built. Setting it here would not reach the bundle.",
            // Per deploy path, because the two read it in different places. A
            // managed deploy builds the frontend on this machine; a `--source`
            // build runs on the platform from an upload that never carries an
            // `.env` file (see `neverUploaded`).
            // `VITE_API_URL` is the exception: the local build reads it from the
            // shell alone (`staticBuildEnv`), never from a file.
            "A managed deploy builds the frontend on this machine: set it in your shell when you run " +
                `\`corabase cloud deploy\`${parsed!.key === "VITE_API_URL" ? "" : ", or in the app's .env.production"}. ` +
                "A --source build runs on the platform and " +
                "never receives .env files: set it in the build itself — an ENV line in your Dockerfile, or " +
                "`define` in your bundler config. Pass --force if your build genuinely reads this at run time.",
            "build_time_variable"
        );
    }

    const value = promptKey !== undefined ? (await envValueFromPrompt(promptKey)).value : parsed!.value;
    const body: { key: string; value: string; secret?: boolean } = { key: parsed!.key, value };
    // A value typed at a hidden prompt is one nobody wanted shown, so it is
    // stored write-only, exactly as `--stdin --secret` stores it.
    if (args["--secret"] || promptKey !== undefined) body.secret = true;

    if (args["--preview"]) {
        let res: { var: PreviewEnvVarView } | undefined;
        try {
            res = await client.functions.invoke<{ success: boolean; var: PreviewEnvVarView; pendingRedeploy: true }>(
                PREVIEWS_FUNCTION,
                body,
                { method: "POST", path: `${projectId}/env` }
            );
        } catch (e) {
            previewsUnavailable(e);
            reportError(e, "Failed to set the preview variable");
        }
        emit(
            () => {
                success(`Previews of ${projectRef} now run with their own ${chalk.bold(res!.var.key)}${res!.var.secret ? chalk.magenta(" (secret)") : ""}. Production is unchanged.`);
                console.log(`  ${chalk.yellow("Pending redeploy")} — each preview takes it at its next \`corabase cloud deploy --preview\`.`);
                console.log("");
            },
            { success: true, preview: true, key: res!.var.key, secret: res!.var.secret, pendingRedeploy: true }
        );
        return;
    }

    try {
        const res = await client.functions.invoke<{ success: boolean; var: EnvVarView; pendingRedeploy: true }>(
            "env-vars",
            body,
            { path: projectId }
        );
        emit(
            () => {
                success(`Set ${chalk.bold(res.var.key)}${res.var.secret ? chalk.magenta(" (secret)") : ""}`);
                console.log(`  ${chalk.yellow("Pending redeploy")} — run \`corabase cloud deploy\` to apply it.`);
                console.log("");
            },
            {
                success: true,
                key: res.var.key,
                secret: res.var.secret,
                valueSet: res.var.valueSet,
                pendingRedeploy: res.pendingRedeploy
            }
        );
    } catch (e) {
        reportError(e, "Failed to set environment variable");
    }
}

/**
 * The variable `env unset` / `env reveal` names.
 *
 * `unset` is a delete, and the operand filter aimed it at the wrong variable:
 * `corabase cloud env unset -p acme` removed a variable called "acme" from the
 * linked project instead of reporting a missing KEY, and `env unset -p acme
 * KEY` removed "acme" instead of KEY. Both read `--project`'s value as the
 * operand — a plain word in the right position that no flag filter can catch.
 *
 * `action` is the word the caller used (`unset`, `rm`, `delete`, `reveal`); the
 * count of command words is the same for all of them.
 */
export function resolveEnvKeyArg(rawArgs: string[], action: string): string | undefined {
    return resolveEnvKeyArgs(rawArgs, action).key;
}

/**
 * {@link resolveEnvKeyArg}, and whether `--preview` was given (`unset` and
 * `reset` take it).
 *
 * `reveal` takes it too, with the preview's name after it, and only for
 * `CORABASE_SERVICE_KEY` — the one value a backend preview holds that is neither
 * production's nor an override `env list --preview` already shows. The name
 * is a positional, as in `logs --preview <name>`, so `--preview` stays the
 * switch it is everywhere else.
 */
export function resolveEnvKeyArgs(rawArgs: string[], action: string): { key: string | undefined; preview: boolean; previewName: string | undefined; yes: boolean } {
    const { flags, positionals } = parseCloudArgs({
        spec: ENV_PREVIEW_FLAGS,
        rawArgs,
        commandWords: 3, // cloud env <action>
        command: `cloud env ${action}`,
        maxPositionals: action === "reveal" ? 2 : 1
    });
    const preview = flags["--preview"] === true;
    if (positionals.length > 1 && !preview) {
        fail(`\`corabase cloud env ${action} ${positionals.join(" ")}\`: one KEY at most.`, "A preview is named after --preview.", "usage");
    }
    return {
        key: positionals[0],
        preview,
        previewName: positionals[1],
        yes: flags["--yes"] === true
    };
}

async function unsetEnv(rawArgs: string[], action: string): Promise<void> {
    const { key, preview, yes } = resolveEnvKeyArgs(rawArgs, action);
    // Refused before the login round-trip: an unusable line is unusable whether
    // or not there is a session behind it.
    if (!key) fail("Usage: corabase cloud env unset KEY [--preview]", undefined, "usage");
    const { client } = await requireClient(rawArgs);
    const projectId = await requireProject(rawArgs, client);

    if (preview) {
        // Previews run WITHOUT the variable — an override that removes it —
        // while production keeps it. `env reset KEY --preview` undoes this.
        try {
            await client.functions.invoke(PREVIEWS_FUNCTION, { key, unset: true }, { method: "POST", path: `${projectId}/env` });
        } catch (e) {
            previewsUnavailable(e);
            reportError(e, "Failed to remove the variable from previews");
        }
        emit(
            () => {
                success(`Previews now run without ${chalk.bold(key!)}. Production is unchanged.`);
                console.log(`  ${chalk.yellow("Pending redeploy")} — each preview takes it at its next \`corabase cloud deploy --preview\`.`);
                console.log("");
            },
            { success: true, preview: true, key, unset: true, pendingRedeploy: true }
        );
        return;
    }

    // Removing production's value deletes it: a secret is not shown again, and
    // the next deploy runs without it. `--preview` asks nothing, because
    // `env reset KEY --preview` undoes it.
    await confirmDestructive({
        yes,
        prompt: `Remove ${key} from project ${displayProjectRef(rawArgs) || projectId}? Its value is deleted, and the next deploy runs without it.`
    });

    try {
        const res = await client.functions.invoke<{ success: boolean; pendingRedeploy: true }>("env-vars", undefined, {
            method: "DELETE",
            path: `${projectId}/${encodeURIComponent(key!)}`
        });
        emit(
            () => {
                success(`Removed ${chalk.bold(key!)}`);
                console.log(`  ${chalk.yellow("Pending redeploy")} — run \`corabase cloud deploy\` to apply it.`);
                console.log("");
            },
            { success: true,
key,
pendingRedeploy: res.pendingRedeploy }
        );
    } catch (e) {
        reportError(e, "Failed to remove environment variable");
    }
}

/** `env reset KEY --preview`: previews take production's value of KEY again. */
async function resetPreviewEnv(rawArgs: string[]): Promise<void> {
    const { key, preview } = resolveEnvKeyArgs(rawArgs, "reset");
    if (!key || !preview) {
        fail(
            "Usage: corabase cloud env reset KEY --preview",
            "`reset` hands a variable in previews back to production's value; production itself has nothing to reset to.",
            "usage"
        );
    }
    const { client } = await requireClient(rawArgs);
    const projectId = await requireProject(rawArgs, client);
    try {
        await client.functions.invoke(PREVIEWS_FUNCTION, undefined, {
            method: "DELETE",
            path: `${projectId}/env/${encodeURIComponent(key!)}`
        });
    } catch (e) {
        previewsUnavailable(e);
        if ((e as { status?: number })?.status === 404) {
            fail(`Previews have no value of their own for ${key}.`, "`corabase cloud env list --preview` lists them.", "not_found");
        }
        reportError(e, "Failed to reset the preview variable");
    }
    emit(
        () => {
            success(`Previews take production's ${chalk.bold(key!)} again.`);
            console.log(`  ${chalk.yellow("Pending redeploy")} — each preview takes it at its next \`corabase cloud deploy --preview\`.`);
            console.log("");
        },
        { success: true, preview: true, key, reset: true, pendingRedeploy: true }
    );
}

async function revealEnv(rawArgs: string[]): Promise<void> {
    const { key, preview, previewName } = resolveEnvKeyArgs(rawArgs, "reveal");
    if (!key) fail("Usage: corabase cloud env reveal KEY [--preview <name>]", undefined, "usage");
    if (preview) {
        // Refused before the login round-trip, like every unusable line.
        if (key !== "CORABASE_SERVICE_KEY") {
            fail(
                `Only CORABASE_SERVICE_KEY is revealed per preview; ${key} is not one a preview holds of its own.`,
                "A preview runs with production's variables and the overrides `corabase cloud env list --preview` shows.",
                "usage"
            );
        }
        const name = previewNameArg(previewName, "corabase cloud env reveal CORABASE_SERVICE_KEY --preview <name>");
        const { client } = await requireClient(rawArgs);
        // The same call as `corabase cloud service-key --preview <name>`.
        return revealPreviewServiceKey(client, await requireProject(rawArgs, client), name);
    }
    const { client } = await requireClient(rawArgs);
    const projectId = await requireProject(rawArgs, client);
    const projectRef = displayProjectRef(rawArgs);

    // Pre-check: a secret variable is write-only. Don't even ask the server — it
    // would 403 — say so plainly and never offer reveal for it. Done OUTSIDE the
    // reveal try so a deliberate refusal is not re-wrapped as a server error.
    let list: EnvVarListResponse;
    try {
        list = await fetchEnvVars(client, projectId);
    } catch (e) {
        reportError(e, "Failed to reveal environment variable");
    }
    const found = list!.vars.find((v) => v.key === key);
    // A platform-managed name has no row in the listing, because the platform
    // computes it and injects it at deploy time rather than storing it. Refusing
    // here on the strength of an absent row is how `env reveal
    // CORABASE_SERVICE_KEY` came to answer "No variable named CORABASE_SERVICE_KEY"
    // for a value that very much exists — and that the tenant API recommends by
    // name as the way out of "API keys cannot manage API keys". The server
    // decides which of these it will release; this only stops pre-empting it.
    if (!found && !PLATFORM_REVEALABLE_KEYS.includes(key!)) {
        fail(`No variable named ${key} in project ${projectRef}.`, undefined, "not_found");
    }
    if (found?.secret) {
        fail(
            `${key} is a secret (write-only) variable; its value cannot be revealed.`,
            "Replace it with `corabase cloud env set KEY=VALUE` if you need to change it.",
            "secret_write_only"
        );
    }

    try {
        const res = await client.functions.invoke<{ key: string; value: string }>(
            "env-vars",
            { projectId,
key },
            { path: "reveal" }
        );
        emit(
            () => {
                console.log("");
                console.log(`  ${chalk.bold(res.key)}=${res.value}`);
                console.log("");
            },
            { key: res.key,
value: res.value }
        );
    } catch (e) {
        reportError(e, "Failed to reveal environment variable");
    }
}

/**
 * One `KEY=value` line that dotenv reads back as exactly `value`, or null when
 * no quoting can carry it.
 *
 * dotenv's quoting is not JSON's, and `JSON.stringify` was what this used: a
 * double-quoted value has only `\n` and `\r` unescaped, so every other
 * backslash stayed and `{"a":1}` came back as `{\"a\":1}`. Single quotes and
 * backticks are literal — nothing inside is unescaped, and either may span
 * lines — so they carry any value without their own quote character. Double
 * quotes come last: they cannot hold a `"` or a literal backslash-n, and they
 * are the only way to carry a carriage return, which dotenv folds into a
 * newline everywhere else.
 */
export function dotenvLine(key: string, value: string): string | null {
    // Unquoted, a value is cut at `#`, trimmed, and read as quoted when it
    // starts with a quote character.
    if (!/[\s#'"`\\]/.test(value)) return `${key}=${value}`;
    if (!value.includes("\r")) {
        if (!value.includes("'")) return `${key}='${value}'`;
        if (!value.includes("`")) return `${key}=\`${value}\``;
    }
    if (!value.includes("\"") && !/\\[nr]/.test(value)) {
        return `${key}="${value.replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
    }
    return null;
}

async function pullEnv(rawArgs: string[]): Promise<void> {
    // Strict: this writes a file, and the permissive parse accepted
    // `env pull --ouput creds.env` by ignoring the typo and overwriting `.env`.
    const { flags: args } = parseCloudArgs({
        spec: { "--output": String,
"--out": "--output" },
        rawArgs,
        commandWords: 3, // cloud env pull
        command: "cloud env pull",
        maxPositionals: 0
    });
    const { client } = await requireClient(rawArgs);
    const projectId = await requireProject(rawArgs, client);
    const projectRef = displayProjectRef(rawArgs);
    const outPath = path.resolve(args["--output"] || ".env");

    try {
        const list = await fetchEnvVars(client, projectId);

        if (fs.existsSync(outPath)) {
            await confirmDestructive({ yes: Boolean(args["--yes"]),
prompt: `Overwrite ${outPath}?` });
        }

        // Only non-secret, value-set variables can be written — a secret var is
        // write-only and reveal 403s, so it is honestly skipped, not faked.
        const written: string[] = [];
        const skipped: Array<{ key: string; reason: string }> = [];
        const lines: string[] = [];
        for (const v of list.vars) {
            if (v.secret) {
                skipped.push({ key: v.key,
reason: "secret (write-only)" });
                continue;
            }
            if (!v.valueSet) {
                lines.push(`${v.key}=`);
                written.push(v.key);
                continue;
            }
            const revealed = await client.functions.invoke<{ key: string; value: string }>(
                "env-vars",
                { projectId,
key: v.key },
                { path: "reveal" }
            );
            const line = dotenvLine(v.key, revealed.value);
            if (line === null) {
                skipped.push({ key: v.key,
reason: "no .env quoting carries this value unchanged" });
                continue;
            }
            lines.push(line);
            written.push(v.key);
        }

        // Owner-only, whether the file is new or replaced: `mode` applies only
        // when the file is created, so an existing world-readable `.env`
        // would keep its mode while it takes the project's values.
        fs.writeFileSync(outPath, lines.length ? lines.join("\n") + "\n" : "", { mode: 0o600 });
        fs.chmodSync(outPath, 0o600);

        emit(
            () => {
                success(`Wrote ${written.length} variable${written.length === 1 ? "" : "s"} to ${outPath}`);
                if (skipped.length) {
                    for (const s of skipped) console.log(chalk.gray(`  Skipped ${s.key}: ${s.reason}`));
                    console.log("");
                }
            },
            { success: true,
path: outPath,
written,
skipped }
        );
    } catch (e) {
        reportError(e, "Failed to pull environment variables");
    }
}

export function printEnvHelp(): void {
    printGroupHelp({
        command: "cloud env",
        title: "Environment variables",
        actions: [
            { action: "list",
description: "List keys — values are never printed",
flags: [["--preview", "What previews run with instead of production's values"]] },
            {
                action: "set",
                args: "KEY=VALUE",
                description: "Create or replace a variable",
                flags: [
                    ["--secret", "Mark it write-only: it can be set and used, never read back"],
                    ["--force", "Set a build-time key anyway"],
                    ["--stdin", "Read the value from standard input (give only KEY), so it is not on the command line"],
                    ["--prompt", "Type the value at a hidden prompt (give only KEY); stored as a secret. Needs a terminal"],
                    ["--preview", "Only for previews: production keeps its value"]
                ]
            },
            { action: "unset",
args: "KEY",
description: "Remove a variable. Asks first; --yes skips the prompt",
flags: [["--preview", "Only from previews: production keeps it. Asks nothing: `reset` undoes it"]] },
            { action: "reset",
args: "KEY --preview",
description: "Give previews production's value of KEY again",
flags: [["--preview", "Required: only previews have values to reset"]] },
            { action: "reveal",
args: "KEY",
description: "Print one non-secret value",
flags: [["--preview <name>", "CORABASE_SERVICE_KEY only: that backend preview's own key, as `service-key --preview` prints it"]] },
            {
                action: "pull",
                description: "Write revealable values to a dotenv file",
                flags: [["--output, --out <file>", "Where to write it. Default: .env"]]
            }
        ],
        notes: [
            "Values are encrypted at rest (AES-256-GCM) and only decrypted at deploy time.",
            "VITE_* / NEXT_PUBLIC_* / PUBLIC_* / REACT_APP_* are read by your bundler at BUILD time;",
            "these are applied at rollout, after the image is built, so they never reach the bundle.",
            "A backend preview starts from production's variables, live keys included; --preview changes what previews get."
        ]
    });
}
