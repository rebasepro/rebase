/**
 * A command that the dispatch answers but no `--help` mentions does not exist.
 *
 * Not as a figure of speech: `db pull`, `db stop`, `db reset`, `db branch` and
 * `schema stale` all worked, and the only way to learn any of them was to read
 * the source. `corabase --help` is the index of the product; a command missing
 * from it is a feature shipped to nobody, and the ones missing here were the
 * recovery commands — the ones you go looking for at the moment you are least
 * able to go source-diving for them.
 *
 * The guard is written the other way round from the drift it catches: the
 * commands come out of the **dispatch**, not out of a list somebody remembered
 * to update. A `case` added without a help line fails here.
 *
 * The cloud family has its own coverage test — `cloud/cloud-help.test.ts` — and
 * a dispatcher shaped nothing like these (groups, then actions, with a JSON
 * mode), so it is not swept in from here.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { entry } from "../cli";
import { apiKeysCommand } from "./api-keys";
import { appsCommand } from "./apps";
import { authCommand } from "./auth";
import { dbCommand } from "./db";
import { doctorCommand, DOCTOR_FLAGS } from "./doctor";
import { generateCommand } from "./generate-view";
import { schemaCommand } from "./schema";
import { skillsCommand } from "./skills";
import { storageCommand } from "./storage";
import { telemetryCommand } from "./telemetry";
import { allParsedCommands } from "./__test_support__/parser-specs";

const here = path.dirname(fileURLToPath(import.meta.url));

let printed: string[];

beforeEach(() => {
    printed = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        printed.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
});

/** Everything a help page printed, with the colour taken back out. */
// eslint-disable-next-line no-control-regex
const ANSI = /\[[0-9;]*m/g;
function helpText(): string {
    return printed.join("\n").replace(ANSI, "");
}

/**
 * The names a dispatcher actually answers, read out of its own source.
 *
 * Scoped to one function, because these files hold other switches: `apps.ts`
 * switches on an app's `type` in `describeApp`, and a whole-file scan would
 * demand help lines for "backend" and "static". The function body runs to the
 * first `\n}` at column zero, which is how every one of these is formatted.
 */
function dispatchedNames(relativeFile: string, functionName: string): string[] {
    const source = fs.readFileSync(path.join(here, relativeFile), "utf8");
    const start = source.indexOf(`function ${functionName}(`);
    expect(start, `${functionName} not found in ${relativeFile}`).toBeGreaterThan(-1);
    const end = source.indexOf("\n}\n", start);
    const body = source.slice(start, end === -1 ? undefined : end);

    const names = new Set<string>();
    for (const match of body.matchAll(/case "([a-z][a-z0-9-]*)":/g)) names.add(match[1]);
    for (const match of body.matchAll(/subcommand === "([a-z][a-z0-9-]*)"/g)) names.add(match[1]);
    // `help` and the literal `--help` are the page itself, never a command.
    names.delete("help");
    return [...names];
}

describe("every command the dispatch answers appears in a help page", () => {
    it("corabase --help lists every top-level command", async () => {
        // `namespacedCommands` is the dispatch — `cli.ts` tests membership of it
        // before the switch — so this is the real list, not a copy of one.
        const source = fs.readFileSync(path.join(here, "..", "cli.ts"), "utf8");
        const declared = source.match(/const namespacedCommands = \[([^\]]+)\]/);
        expect(declared).not.toBeNull();
        const commands = [...declared![1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
        expect(commands.length).toBeGreaterThan(10);

        await entry(["node", "corabase", "--help"]);
        const help = helpText();

        for (const command of commands) {
            expect(help, `corabase --help does not mention "${command}"`).toContain(command);
        }
    });

    it("corabase db --help lists every db subcommand", async () => {
        // Split between two files: `db.ts` keeps `stop`, `reset`, `pull` and
        // `branch` (they write per-checkout CLI state), and the driver owns the
        // rest. A help page that knew only about one half is how `db pull`
        // stayed invisible.
        const cliSide = dispatchedNames("db.ts", "dbCommand");
        const driverSource = path.join(here, "..", "..", "..", "server-postgres", "src", "db-subcommands.ts");
        expect(fs.existsSync(driverSource), "the driver's db subcommand list moved; this guard needs its new path").toBe(true);
        const validActions = fs.readFileSync(driverSource, "utf8")
            .match(/export const DRIVER_DB_SUBCOMMANDS = \[([^\]]+)\]/);
        expect(validActions).not.toBeNull();
        const driverSide = [...validActions![1].matchAll(/"([^"]+)"/g)].map(m => m[1]);

        await dbCommand("--help", ["node", "corabase", "db", "--help"]);
        const help = helpText();

        for (const action of new Set([...cliSide, ...driverSide])) {
            expect(help, `corabase db --help does not mention "${action}"`).toContain(action);
        }
    });

    it("corabase schema --help lists every schema subcommand", async () => {
        const driverSource = fs.readFileSync(
            path.join(here, "..", "..", "..", "server-postgres", "src", "cli.ts"),
            "utf8"
        );
        const start = driverSource.indexOf("function schemaCommand(");
        const body = driverSource.slice(start, driverSource.indexOf("\n}\n", start));
        const actions = [...body.matchAll(/subcommand === "([a-z][a-z0-9-]*)"/g)].map(m => m[1]);
        expect(actions).toContain("stale");

        await schemaCommand("--help", ["node", "corabase", "schema", "--help"]);
        const help = helpText();

        for (const action of new Set(actions)) {
            expect(help, `corabase schema --help does not mention "${action}"`).toContain(action);
        }
    });

    it.each([
        ["auth", "auth.ts", "authCommand", authCommand],
        ["apps", "apps.ts", "appsCommand", appsCommand],
        ["skills", "skills.ts", "skillsCommand", skillsCommand],
        ["api-keys", "api-keys.ts", "apiKeysCommand", apiKeysCommand],
        ["storage", "storage.ts", "storageCommand", storageCommand],
        ["generate", "generate-view.ts", "generateCommand", generateCommand]
    ] as const)("rebase %s --help lists every subcommand", async (family, file, fn, command) => {
        const names = dispatchedNames(file, fn);
        expect(names.length, `no subcommands found in ${fn}`).toBeGreaterThan(0);

        await command("--help", ["node", "corabase", family, "--help"]);
        const help = helpText();

        for (const name of names) {
            expect(help, `corabase ${family} --help does not mention "${name}"`).toContain(name);
        }
    });

    /**
     * `corabase --help` lists the api-keys family line by line, so a subcommand
     * the family answers can be missing from the index while its own page has
     * it: `api-keys get` was, and only `corabase api-keys --help` said it existed.
     */
    it("corabase --help lists every api-keys subcommand", async () => {
        const names = dispatchedNames("api-keys.ts", "apiKeysCommand");
        expect(names).toContain("get");

        await entry(["node", "corabase", "--help"]);
        const help = helpText();

        for (const name of names) {
            expect(help, `corabase --help does not mention "api-keys ${name}"`).toContain(`api-keys ${name}`);
        }
    });

    /**
     * The CLI resolves `--database-url` and `--docker` for every driver command
     * and relays them (`RELAYED_FLAGS` in the driver), so they work on
     * `db push` — and `db push --help` never said so.
     */
    it.each(["push", "generate", "migrate"])("corabase db %s --help names --database-url and --docker", async (action) => {
        await dbCommand(action, ["node", "corabase", "db", action, "--help"]);
        const help = helpText();

        expect(help).toContain("--database-url");
        expect(help).toContain("--docker");
    });

    it("corabase telemetry --help lists every subcommand", async () => {
        // Its dispatcher takes only `rawArgs`, so it does not fit the table.
        const names = dispatchedNames("telemetry.ts", "telemetryCommand");
        await telemetryCommand(["node", "corabase", "telemetry", "--help"]);
        const help = helpText();

        for (const name of names) {
            expect(help, `corabase telemetry --help does not mention "${name}"`).toContain(name);
        }
    });

    /**
     * The third level, and the one `db branch` needed: the page is written by
     * hand in `db.ts` while the actions are dispatched by the driver, so the
     * two drift silently. `corabase db branch --help` went two releases without
     * `prune`, which the dispatch answers and `backend/branching.md` teaches.
     *
     * `switch` is the exception in the other direction — the CLI answers it
     * before the driver is spawned — so the expected set is the union.
     */
    it("corabase db branch --help lists every action the dispatch answers", async () => {
        const driverSource = fs.readFileSync(
            path.join(here, "..", "..", "..", "server-postgres", "src", "cli.ts"),
            "utf8"
        );
        const start = driverSource.indexOf("async function branchCommand(");
        expect(start, "branchCommand moved; this guard needs its new name").toBeGreaterThan(-1);
        const body = driverSource.slice(start, driverSource.indexOf("\n}\n", start));
        const actions = [...body.matchAll(/case "([a-z][a-z0-9-]*)":/g)].map(m => m[1]);
        expect(actions, "the driver dispatch was not read").toContain("prune");

        await dbCommand("branch", ["node", "corabase", "db", "branch", "--help"]);
        const help = helpText();

        // `switch` is answered CLI-side (`db.ts`), so it is in the page and not
        // in the driver's switch. Both belong on the one help page.
        for (const action of new Set([...actions, "switch"])) {
            expect(help, `corabase db branch --help does not mention "${action}"`).toContain(action);
        }
    });

    it("corabase db branch --help lists every flag its specs declare", async () => {
        const driverSource = fs.readFileSync(
            path.join(here, "..", "..", "..", "server-postgres", "src", "cli.ts"),
            "utf8"
        );
        const declared = driverSource.match(/const BRANCH_FLAGS = \{([\s\S]*?)\n\} as const;/);
        expect(declared, "BRANCH_FLAGS moved; this guard needs its new shape").not.toBeNull();
        // Long flags only: a short alias is documented next to the long one it
        // resolves to, not on a line of its own.
        const flags = [...declared![1].matchAll(/"(--[a-z-]+)":\s*(?!")/g)].map(m => m[1]);
        expect(flags).toContain("--older-than");

        await dbCommand("branch", ["node", "corabase", "db", "branch", "--help"]);
        const help = helpText();

        // `--force` is read straight off the line rather than through the spec
        // (`rawArgs.includes("--force")`), which is exactly why it has to be
        // named here: nothing else in the tree records that it exists.
        for (const flag of new Set([...flags, "--force"])) {
            expect(help, `corabase db branch --help does not mention "${flag}"`).toContain(flag);
        }
    });

    it("corabase doctor --help lists every flag its spec declares", async () => {
        // The command's one flag is the documented CI gate — `cli/index.md`
        // calls `corabase doctor --policies` "the form to use as a CI gate" — and
        // the page had no Options section at all, so the only way to find it was
        // to read the driver.
        await doctorCommand(["node", "corabase", "doctor", "--help"]);
        const help = helpText();

        const longFlags = Object.entries(DOCTOR_FLAGS)
            .filter(([name, spec]) => name.startsWith("--") && typeof spec !== "string")
            .map(([name]) => name);
        expect(longFlags).toContain("--policies");

        for (const flag of longFlags) {
            expect(help, `corabase doctor --help does not mention "${flag}"`).toContain(flag);
        }
    });
});

/**
 * Every flag a command's parser reads appears in that command's help.
 *
 * The test above for `doctor` and the one for `db branch` were written one
 * command at a time, after each was caught; `corabase build` was not, and its
 * help went on without `--output` (it showed only the alias `--out`, though
 * the spec calls `--output` canonical), `--no-static` and
 * `--skip-static-build` — all three parsed, none findable. So this reads every
 * `parseCommandArgs({ spec, command })` call in the source the dispatch
 * reaches, resolves the spec (inline, or a `const` in the same file), and
 * holds the help page `command` names to every canonical long flag in it. A
 * flag added to a parser without a help line fails here, on that commit.
 *
 * Aliases (a flag whose value is another flag's name) are not required: they
 * are documented beside the flag they resolve to, or deliberately not at all.
 * The cloud family has its own sweep (`cloud/cloud-help.test.ts`).
 */
describe("every flag a parser reads appears in its command's help", () => {
    const calls = allParsedCommands(here);

    it("finds the parsers it is checking, so an empty sweep cannot pass", () => {
        const commands = calls.map(c => c.command);
        for (const expected of ["build", "dev", "init", "start", "generate-sdk", "auth reset-password", "skills install"]) {
            expect(commands).toContain(expected);
        }
        expect(calls.find(c => c.command === "build")?.flags).toContain("--skip-static-build");
    });

    it.each(calls.map(c => [c.command, c.flags] as const))("rebase %s --help", async (command, flags) => {
        await entry(["node", "corabase", ...command.split(" "), "--help"]);
        const help = helpText();
        expect(help.length, `corabase ${command} --help printed nothing`).toBeGreaterThan(0);
        const missing = flags.filter(flag => !new RegExp(`${flag}(?![a-z0-9-])`).test(help));
        expect(missing, `corabase ${command} --help does not mention flags its parser reads`).toEqual([]);
    });
});

/**
 * A mistyped subcommand answers the same way in every family: one red line on
 * stderr, nothing on stdout, exit 1.
 *
 * `api-keys` was the one that did not. It printed a bare `Unknown api-keys
 * command: frobnicate` to stderr — no `✗`, no did-you-mean, no pointer at
 * `--help` — and then the *whole help page to stdout*, so a typo wrote twenty
 * lines to the stream a `--json` caller parses. The rule is asserted over the
 * families rather than case by case, because this one was missed when the
 * shared helper landed for the other five.
 */
describe("a mistyped subcommand", () => {
    const FAMILIES = [
        ["auth", authCommand],
        ["apps", appsCommand],
        ["skills", skillsCommand],
        ["api-keys", apiKeysCommand]
    ] as const;

    it.each(FAMILIES)("in `rebase %s` is one stderr line and an empty stdout", async (family, command) => {
        const errors: string[] = [];
        const consoleError = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
            errors.push(args.map(String).join(" "));
        });
        const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
            throw new Error(`exit:${code}`);
        });

        try {
            await command("frobnicate", ["node", "corabase", family, "frobnicate"]);
            throw new Error(`corabase ${family} frobnicate did not exit`);
        } catch (err) {
            expect((err as Error).message, `corabase ${family} frobnicate exited 0`).toBe("exit:1");
        } finally {
            consoleError.mockRestore();
            exit.mockRestore();
        }

        expect(helpText(), `corabase ${family} frobnicate wrote to stdout`).toBe("");
        expect(errors).toHaveLength(1);
        expect(errors[0].replace(ANSI, "")).toMatch(
            new RegExp(`^✗ Unknown ${family} command "frobnicate"\\.? `)
        );
        expect(errors[0]).toContain(`corabase ${family} --help`);
    });

    it("in `corabase telemetry` is the same, though its dispatcher takes only rawArgs", async () => {
        const errors: string[] = [];
        const consoleError = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
            errors.push(args.map(String).join(" "));
        });
        const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
            throw new Error(`exit:${code}`);
        });

        try {
            await telemetryCommand(["node", "corabase", "telemetry", "frobnicate"]);
            throw new Error("corabase telemetry frobnicate did not exit");
        } catch (err) {
            expect((err as Error).message).toBe("exit:1");
        } finally {
            consoleError.mockRestore();
            exit.mockRestore();
        }

        expect(helpText()).toBe("");
        expect(errors).toHaveLength(1);
        expect(errors[0].replace(ANSI, "")).toContain('Unknown telemetry command "frobnicate"');
    });
});

/**
 * A dispatched command with no strict flag parser accepts a typo and runs.
 *
 * `arg(..., { permissive: true })` — and the hand-rolled `filter(a =>
 * !a.startsWith("-"))` that `telemetry` used — do not relax parsing: they turn
 * an undeclared flag into a positional, or drop it entirely. So `rebase
 * telemetry --frobnicate` exited 0 with the status page, and `corabase skills
 * install --frobnicate --agent claude` exited 0 after writing 21 skill files.
 * `utils/args.ts` states the rule the whole CLI is supposed to follow, and this
 * derives the list it applies to from the **dispatch**, not from a list somebody
 * remembered to update.
 */
describe("every command the dispatch answers parses its flags strictly", () => {
    /**
     * Families whose refusal is not yet `parseCommandArgs`, with the task that
     * lands it. Not a skip: an entry here is a named, dated debt, and the test
     * below fails if one of them starts parsing strictly and the entry is left
     * behind.
     *
     * Empty. `cloud` was the last one, and the sweep at the bottom of this file
     * is what replaced it: the family is thirty dispatchers across a dozen
     * modules, so a single file's name could never have been its gate.
     */
    const PENDING: Record<string, string> = {};

    /** Where each dispatched command's line is parsed. */
    const PARSER_FILE: Record<string, string> = {
        init: "init.ts",
        schema: "schema.ts",
        db: "db.ts",
        console: "console.ts",
        dev: "dev.ts",
        build: "build.ts",
        start: "start.ts",
        auth: "auth.ts",
        doctor: "doctor.ts",
        verify: "verify.ts",
        skills: "skills.ts",
        "api-keys": "api-keys.ts",
        "storage": "storage.ts",
        apps: "apps.ts",
        eject: "eject.ts",
        generate: "generate-view.ts",
        "generate-sdk": "../cli.ts",
        telemetry: "telemetry.ts",
        resources: "resources.ts",
        status: "status.ts",
        upgrade: "upgrade.ts",
        migrate: "migrate.ts",
        "normalize-imports": "normalize-imports.ts",
        api: "api.ts",
        data: "data.ts",
        users: "users.ts",
        cron: "cron.ts",
        logs: "logs.ts",
        functions: "functions.ts",
        rls: "rls.ts",
        mcp: "mcp.ts",
        // The family's parse is `parseCloudArgs`, which lives here and wraps
        // `parseCommandArgs` with the global cloud flags merged in. Which of its
        // thirty dispatchers reach it is the sweep at the bottom of this file —
        // one file name could never have answered that.
        cloud: "cloud/context.ts"
    };

    /**
     * `schema` and `db` relay the user's line to the driver rather than reading
     * it, so their gate is the driver's `assertKnownFlags` — one validation, at
     * the entry point, against the spec for the command that was named. See
     * `server-postgres/src/cli-flags.ts` for why it cannot live in the parsers.
     */
    const GATED_BY_DRIVER = new Set(["schema", "db"]);

    it("has a parser named for every dispatched command", () => {
        const source = fs.readFileSync(path.join(here, "..", "cli.ts"), "utf8");
        const declared = source.match(/const namespacedCommands = \[([^\]]+)\]/);
        expect(declared).not.toBeNull();
        const commands = [...declared![1].matchAll(/"([^"]+)"/g)].map(m => m[1]);

        for (const command of commands) {
            expect(
                PARSER_FILE[command] ?? PENDING[command],
                `"${command}" is dispatched but this test does not say where its flags are parsed`
            ).toBeTruthy();
        }
    });

    it("rejects an unknown flag, or names the task that will", () => {
        const driverSource = fs.readFileSync(
            path.join(here, "..", "..", "..", "server-postgres", "src", "cli.ts"),
            "utf8"
        );

        for (const [command, file] of Object.entries(PARSER_FILE)) {
            if (PENDING[command]) continue;
            const source = fs.readFileSync(path.join(here, file), "utf8");
            const strict = source.includes("parseCommandArgs(");
            const relayed = GATED_BY_DRIVER.has(command) && driverSource.includes("assertKnownFlags(");
            expect(
                strict || relayed,
                `corabase ${command} does not parse its flags strictly — an unknown flag is accepted and ignored`
            ).toBe(true);
        }
    });

    it("carries no debt that has already been paid", () => {
        // The other direction. An entry that outlives its fix turns the whole
        // check into a comment, so every one has to still be observable.
        for (const [command, reason] of Object.entries(PENDING)) {
            const file = PARSER_FILE[command];
            if (!file) continue;
            const source = fs.readFileSync(path.join(here, file), "utf8");
            expect(
                source.includes("parseCommandArgs("),
                `${file} parses strictly now — drop "${command}" from PENDING (${reason})`
            ).toBe(false);
        }
    });

    /* ══════════════════════════════════════════════════════════════════
       The cloud family, which is thirty dispatchers rather than one
       ══════════════════════════════════════════════════════════════════ */

    /**
     * Every cloud action parses the line it was handed.
     *
     * `PARSER_FILE` above names one file per command, which is the right shape
     * for `init` or `build` and cannot describe `cloud`: the group dispatcher
     * hands `rawArgs` to a module, and that module hands it to one of several
     * action handlers, each of which has its own flags. So the unit here is the
     * FUNCTION, and it is derived from the source rather than listed — a
     * handler added tomorrow with no parse fails on the commit that adds it.
     *
     * The rule: a function that takes `rawArgs` either calls `parseCloudArgs`
     * itself, or hands `rawArgs` to one in its own module that does. Anything
     * else reaches the network with an undeclared flag dropped on the floor,
     * which is how `corabase cloud logout --frobnicate` signed the session out and
     * exited 0.
     */
    describe("every cloud action parses its own line", () => {
        const cloudDir = path.join(here, "cloud");

        /**
         * Functions that are handed `rawArgs` but are not the thing that decides
         * whether the LINE is acceptable, each with the reason. A named list, so
         * a tenth is a decision somebody writes down rather than a regex
         * loophole.
         */
        const PARSED_ELSEWHERE: Record<string, string> = {
            "index.ts:positionals": "the dispatcher's own group/action resolver",
            "index.ts:cloudCommand": "the dispatcher; it resolves the group and hands rawArgs to a module",
            "index.ts:projectsGroup": "the same, one level down",
            "index.ts:deploymentsGroup": "the same, one level down",
            "debug.ts:resolveOrigin": "a helper of `debug health`, which declares --host and parses it",
            "cron.ts:connect": "a helper of `cron list` and `cron logs`, which declare --host and parse first",
            "link.ts:linkDirect": "the self-hosted branch of `linkCommand`, which parsed before choosing it",
            "link.ts:resolveDeployProjectRef": "the project lookup of `deploy`, run by `deployCommand` after `resolveDeployArgs` parsed the line strictly",
            "projects.ts:projectInfo": "its line is parsed by `resolveProjectArg` at the dispatch site",
            "resources.ts:buildDialPatch": "reads the dials' VALUES; `computeCommand` is what accepts the line",
            "resources.ts:webhooksCommand": "retired: refuses every line with `command_retired` before reading any of it",
            "orgs.ts:listMembers": "an action of `orgs members`, whose `membersCommand` parses the line before dispatching",
            "orgs.ts:inviteMember": "an action of `orgs members`, whose `membersCommand` parses the line before dispatching",
            "orgs.ts:removeMember": "an action of `orgs members`, whose `membersCommand` parses the line before dispatching",
            "orgs.ts:changeRole": "an action of `orgs members`, whose `membersCommand` parses the line before dispatching",
            "access.ts:listAccess": "an action of `access`, whose `accessCommand` parses the line before dispatching",
            "access.ts:invite": "an action of `access`, whose `accessCommand` parses the line before dispatching",
            "access.ts:changeRole": "an action of `access`, whose `accessCommand` parses the line before dispatching",
            "access.ts:remove": "an action of `access`, whose `accessCommand` parses the line before dispatching",
            "access.ts:invitesCommand": "an action of `access`, whose `accessCommand` parses the line before dispatching",
            "rebase-storage.ts:storageCreateBucket": "`storage create <bucket>`, called by resources.ts's `storageCreateCommand` once it has parsed the line",
            "rebase-storage.ts:keysAction": "reads only which `storage keys` action to dispatch; each action then parses its own line"
        };

        /** `function name(params)` and its body, by brace matching. */
        function functionsIn(source: string): Array<{ name: string; params: string; body: string }> {
            const found: Array<{ name: string; params: string; body: string }> = [];
            const matchFrom = (start: number): number => {
                let depth = 0;
                for (let i = start; i < source.length; i++) {
                    if (source[i] === "{") depth++;
                    else if (source[i] === "}" && --depth === 0) return i;
                }
                return -1;
            };
            for (const m of source.matchAll(/(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(([^)]*)\)/g)) {
                let open = source.indexOf("{", (m.index ?? 0) + m[0].length);
                if (open === -1) continue;
                let end = matchFrom(open);
                if (end === -1) continue;
                // That `{` may have opened a RETURN TYPE — `(): { id?: string } {`
                // — in which case the body is the one after it.
                if (/^\s*\{/.test(source.slice(end + 1))) {
                    open = source.indexOf("{", end + 1);
                    end = matchFrom(open);
                    if (end === -1) continue;
                }
                found.push({ name: m[1],
params: m[2],
body: source.slice(open, end + 1) });
            }
            return found;
        }

        /** Modules that hold no command handler at all. */
        const NOT_HANDLERS = new Set(["context.ts", "action-help.ts", "errors.ts"]);

        function cloudFunctions(): Map<string, { file: string; name: string; params: string; body: string }> {
            const all = new Map<string, { file: string; name: string; params: string; body: string }>();
            for (const file of fs.readdirSync(cloudDir)) {
                if (!file.endsWith(".ts") || file.includes(".test.") || NOT_HANDLERS.has(file)) continue;
                const source = fs.readFileSync(path.join(cloudDir, file), "utf8");
                for (const fn of functionsIn(source)) all.set(`${file}:${fn.name}`, { file,
...fn });
            }
            return all;
        }

        it("finds the handlers it is checking, so an empty sweep cannot pass", () => {
            const taking = [...cloudFunctions().values()]
                .filter(f => /rawArgs\s*:\s*string\[\]/.test(f.params));
            expect(taking.length).toBeGreaterThan(50);
        });

        it("routes every one of them through parseCloudArgs", () => {
            const all = cloudFunctions();
            const covered = (
                fn: { file: string; name: string; body: string },
                seen = new Set<string>()
            ): boolean => {
                if (fn.body.includes("parseCloudArgs(")) return true;
                for (const call of fn.body.matchAll(/\b([A-Za-z0-9_]+)\s*\(\s*rawArgs\b/g)) {
                    const key = `${fn.file}:${call[1]}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    const target = all.get(key);
                    if (target && covered(target, seen)) return true;
                }
                return false;
            };

            const unparsed = [...all.entries()]
                .filter(([key, fn]) =>
                    /rawArgs\s*:\s*string\[\]/.test(fn.params)
                    && !PARSED_ELSEWHERE[key]
                    && !covered(fn))
                .map(([key]) => key);

            expect(
                unparsed,
                "these take the user's line and never parse it, so an undeclared flag is dropped and "
                + "the command runs anyway"
            ).toEqual([]);
        });

        it("keeps no exception for a function that has since started parsing", () => {
            const all = cloudFunctions();
            const stale = Object.keys(PARSED_ELSEWHERE)
                .filter(key => all.get(key)?.body.includes("parseCloudArgs("));
            expect(
                stale,
                "these are excused from the sweep and no longer need to be"
            ).toEqual([]);
        });
    });
});
