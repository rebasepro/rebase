/**
 * A flag the command does not take is a typo, and every parser in `cli.ts`
 * treated it as a value.
 *
 * `arg(..., { permissive: true })` does not relax parsing — it moves an
 * undeclared flag into `_`. So the flag was accepted, ignored, and never
 * mentioned:
 *
 *  - `corabase db push --alow-destructive` pushed with the destructive gate still
 *    shut, and the refusal that followed read as Corabase ignoring the flag the
 *    developer had just typed.
 *  - `corabase schema generate --ouput src/schema.ts` wrote the default path and
 *    said nothing, so the next build compiled a schema nobody had regenerated.
 *
 * These assert both directions, because the risk of the fix is the other one:
 * `db push` and `db generate` re-enter the schema and DDL generators with the
 * *db* line, so a check placed in those generators would reject
 * `--allow-destructive` on a line where it is correct.
 */
import fs from "fs";
import path from "path";

import {
    assertKnownFlags,
    assertOutputAliasesPaired,
    assertSpecMatchesUsage,
    DRIVER_FLAG_SPECS,
    flagsInUsage,
    OUTPUT_FLAG_ALIASES,
    parseCommandFlags,
    parseDriverLine,
    resolveDriverSwitches,
    resolveSwitchValues
} from "../src/cli-flags";
import { resolveBranchSwitches, unexpectedBranchArgs } from "../src/branch-argv";

/** The driver's own line: `["db", "push", …]`, as the CLI relays it. */
const line = (...args: string[]) => args;

/**
 * The `--help` usage lines, read out of the CLI's own help pages.
 *
 * The help lives in `packages/cli` and the specs live here, because `corabase db
 * --help` must answer without *running* the driver. Two packages, two lists,
 * one contract — so the test reads the other package's source rather than
 * restating it, the way `help-coverage.test.ts` reads a dispatcher's cases.
 *
 * Keyed the way {@link DRIVER_FLAG_SPECS} is, off the usage string itself:
 * every one of them opens `corabase <domain> <subcommand>`.
 */
function usageStrings(): Record<string, string> {
    const cliCommands = path.resolve(__dirname, "..", "..", "cli", "src", "commands");
    const usages: Record<string, string> = {};
    for (const file of ["db.ts", "schema.ts"]) {
        const source = fs.readFileSync(path.join(cliCommands, file), "utf8");
        for (const [, usage] of source.matchAll(/^\s+usage: "(corabase [^"]+)",?$/gm)) {
            const [, domain, subcommand] = usage.split(" ");
            if (subcommand && !subcommand.startsWith("<") && !subcommand.startsWith("[")) {
                usages[`${domain} ${subcommand}`] = usage;
            }
        }
    }
    // A silently empty map would make every check below pass by reading nothing.
    if (Object.keys(usages).length < 6) {
        throw new Error(`Found ${Object.keys(usages).length} usage strings under ${cliCommands} — the help pages moved.`);
    }
    return usages;
}

describe("assertKnownFlags", () => {
    it("rejects a misspelled --allow-destructive", () => {
        expect(() => assertKnownFlags("db", "push", line("db", "push", "--alow-destructive")))
            .toThrow(/`corabase db push` has no option --alow-destructive — did you mean --allow-destructive\? Nothing was run\./);
    });

    // The sentence `db backup`, `restore`, `branch` and the CLI's own parser
    // say, where this family said `unknown or unexpected option: --x (did you
    // mean --y?) — run …`.
    it("says it in the words every other command does, and lists the options when nothing is near", () => {
        expect(() => assertKnownFlags("db", "migrate", line("db", "migrate", "--zzz")))
            .toThrow("`corabase db migrate` has no option --zzz — it takes --schema-dir, --database, --all-databases, --baseline, --refuse-destructive. Nothing was run. See `corabase db --help`.");
    });

    it("points at the help for the command that was named", () => {
        expect(() => assertKnownFlags("db", "push", line("db", "push", "--alow-destructive")))
            .toThrow(/corabase db --help/);
    });

    it("rejects a misspelled --output on schema generate", () => {
        expect(() => assertKnownFlags("schema", "generate", line("schema", "generate", "--ouput", "x")))
            .toThrow(/has no option --ouput/);
    });

    it("accepts the flags db push documents", () => {
        // Derived, not hand-listed: this used to name three flags and `db push
        // --help` documented four, so `--dry-run` was rejected for two releases
        // by a test called "accepts the flags db push documents". See the
        // "help and spec" describe block below for the check that keeps them
        // in step; this asserts the line a reader would actually type.
        const documented = flagsInUsage(usageStrings()["db push"]);
        expect(documented).toContain("--dry-run");
        // A flag that takes a value is typed with one.
        const typed = documented.flatMap(flag => (DRIVER_FLAG_SPECS["db push"][flag] === String ? [flag, "x"] : [flag]));
        expect(() => assertKnownFlags("db", "push", line("db", "push", ...typed))).not.toThrow();
    });

    // Several databases: `database-target.ts`.
    it("takes --database <key> and --all-databases on push, generate and migrate", () => {
        for (const subcommand of ["push", "generate", "migrate"]) {
            expect(() => assertKnownFlags("db", subcommand, line("db", subcommand, "--database", "analytics"))).not.toThrow();
            expect(() => assertKnownFlags("db", subcommand, line("db", subcommand, "--all-databases"))).not.toThrow();
        }
        expect(() => assertKnownFlags("db", "push", line("db", "push", "--databse", "analytics")))
            .toThrow(/has no option --databse — did you mean --database\?/);
    });

    it("accepts the short forms", () => {
        expect(() => assertKnownFlags("db", "push", line("db", "push", "--schema-dir", "./s", "-y"))).not.toThrow();
    });

    it("no longer takes --collections or -c on a command that reads the schema", () => {
        expect(() => assertKnownFlags("db", "push", line("db", "push", "--collections", "./c"))).toThrow(/has no option --collections/);
        expect(() => assertKnownFlags("schema", "generate", line("schema", "generate", "-c", "./c"))).toThrow();
    });

    /**
     * The whole reason this check lives at the entry point. `db push` calls the
     * schema generator and the DDL generator with its own line, so a strict
     * parser inside either of them would see `--allow-destructive` and refuse a
     * correct command.
     */
    it("does not judge db flags by the schema generator's spec", () => {
        expect(() => assertKnownFlags("db", "push", line("db", "push", "--allow-destructive"))).not.toThrow();
        expect(() => assertKnownFlags("schema", "generate", line("schema", "generate", "--allow-destructive")))
            .toThrow(/has no option --allow-destructive/);
    });

    it("accepts what the CLI relays without being asked", () => {
        // `--database-url` and `--docker` are read by the CLI to resolve the
        // database and then passed through verbatim; `--debug` is what
        // bin/rebase.js prints after every failure as the thing to re-run with.
        // Rejecting any of them would refuse a command the CLI documents.
        expect(() => assertKnownFlags(
            "db", "push",
            line("db", "push", "--database-url", "postgres://x/y", "--docker", "--debug")
        )).not.toThrow();
    });

    it("lets `db migrate` keep its positional amount and nothing else", () => {
        expect(() => assertKnownFlags("db", "migrate", line("db", "migrate", "2"))).not.toThrow();
        expect(() => assertKnownFlags("db", "migrate", line("db", "migrate", "--baselin", "1")))
            .toThrow(/has no option --baselin — did you mean --baseline\?/);
    });

    it("leaves commands that own their argument handling alone", () => {
        // `branch`, `backup`, `restore` and `backups` parse their own lines. An
        // absent entry means "not checked here", never "takes nothing" — a
        // second list would be one more thing to keep in step.
        expect(DRIVER_FLAG_SPECS["db branch"]).toBeUndefined();
        expect(() => assertKnownFlags("db", "branch", line("db", "branch", "create", "x", "--from", "main")))
            .not.toThrow();
    });

    it("lets schema introspect take every flag the introspector reads", () => {
        // `--data-inference` was refused here while the introspector read it,
        // and named it in "pass --data-inference to enable".
        const source = fs.readFileSync(path.resolve(__dirname, "..", "src", "schema", "introspect-db.ts"), "utf8");
        const spec = /const args = arg\(\s*\{([\s\S]*?)\}/.exec(source);
        expect(spec).not.toBeNull();
        const flags = [...spec![1].matchAll(/"(--[a-z-]+)":\s*(?!")/g)].map(match => match[1]);
        expect(flags).toContain("--no-data-inference");

        for (const flag of flags) {
            const typed = DRIVER_FLAG_SPECS["schema introspect"][flag] === String ? [flag, "x"] : [flag];
            expect(() => assertKnownFlags("schema", "introspect", line("schema", "introspect", ...typed))).not.toThrow();
        }
    });

    it("says nothing when no subcommand was named", () => {
        expect(() => assertKnownFlags("db", undefined, line("db"))).not.toThrow();
    });
});

/**
 * The help page and the spec are one contract, checked in both directions.
 *
 * `corabase db push --help` documented `[--dry-run]`; the spec did not list it;
 * `assertKnownFlags` then answered `unknown or unexpected option: --dry-run` to
 * a line the command's own help had just offered. Nothing failed — the test
 * that was supposed to cover this hand-listed three flags and was green.
 */
describe("the help page and the flag spec", () => {
    it("agree on every command that has both", () => {
        expect(assertSpecMatchesUsage(DRIVER_FLAG_SPECS, usageStrings())).toEqual([]);
    });

    it("reports a flag added to the help but not the spec", () => {
        // The check has to be able to fail, or a green run means nothing. This
        // is the exact shape of the `--dry-run` drift.
        const problems = assertSpecMatchesUsage(
            { "db push": { "--yes": Boolean } },
            { "db push": "corabase db push [--dry-run] [--yes]" }
        );
        expect(problems).toEqual(["`db push` documents --dry-run in its usage line but the spec rejects it"]);
    });

    it("reports a flag the spec accepts and no help mentions", () => {
        const problems = assertSpecMatchesUsage(
            { "db push": { "--yes": Boolean, "--force": Boolean } },
            { "db push": "corabase db push [--yes]" }
        );
        expect(problems).toEqual(["`db push` accepts --force but no usage line documents it"]);
    });

    it("does not ask for a line per alias, or per flag the CLI relays", () => {
        const problems = assertSpecMatchesUsage(
            { "db push": { "--yes": Boolean, "-y": "--yes", "--docker": Boolean } },
            { "db push": "corabase db push [--yes]" }
        );
        expect(problems).toEqual([]);
    });

    it("says nothing about a command that parses its own line", () => {
        expect(assertSpecMatchesUsage({}, { "db branch": "corabase db branch <create|list> [--force]" })).toEqual([]);
    });
});

/**
 * One destination flag, two spellings, accepted everywhere either is.
 *
 * `--out` is the primary name on `corabase build`, an alias on `generate-sdk`,
 * `db backup` and `cloud env pull`, and was refused outright by all three
 * `schema` commands — so `corabase schema generate --out /tmp/x.ts`, typed by
 * someone who had just used `--out` on `build`, answered "unknown or unexpected
 * option". Neither name can be retired: both are shipped. The rule is that a
 * spec naming one names both, and it is checked over the specs rather than
 * asserted command by command, so the next `--output`-only command fails here.
 */
describe("the --out / --output pair", () => {
    it("is complete in every driver spec that names either", () => {
        expect(assertOutputAliasesPaired(DRIVER_FLAG_SPECS)).toEqual([]);
    });

    it("would report a spec that names only one", () => {
        // The check has to be able to fail, or a green run means nothing.
        const problems = assertOutputAliasesPaired({ "schema drift": { "--output": String } });
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain("schema drift");
        expect(problems[0]).toContain("--out");
    });

    it.each(OUTPUT_FLAG_ALIASES)("is accepted by every schema command that writes one file, as %s", flag => {
        for (const subcommand of ["generate", "stale"]) {
            expect(() => assertKnownFlags("schema", subcommand, line("schema", subcommand, flag, "/tmp/x.ts")))
                .not.toThrow();
        }
    });

    it.each(OUTPUT_FLAG_ALIASES)("is refused by schema introspect, which writes a directory named by --schema-dir (%s)", flag => {
        expect(() => assertKnownFlags("schema", "introspect", line("schema", "introspect", flag, "/tmp/x"))).toThrow();
        expect(() => assertKnownFlags("schema", "introspect", line("schema", "introspect", "--schema-dir", "/tmp/x"))).not.toThrow();
    });
});

/**
 * `arg` drops the value of a flag that takes none and turns it on: `db push
 * --allow-destructive=false` allowed the destructive statements it was
 * written to forbid, and `--dry-run=false` was a dry run. A switch's value is
 * read on every strict driver parser, and resolved on the line the permissive
 * ones read: `=true`/`=1` on, `=false`/`=0` off, anything else refused.
 */
describe("a switch given a value", () => {
    it.each([
        ["--allow-destructive=false", []],
        ["--allow-destructive=0", []],
        ["--dry-run=true", ["--dry-run"]],
        ["--dry-run=1", ["--dry-run"]],
        ["--docker=false", []]
    ])("is read on db push, before any parser sees it: %s", (typed, resolved) => {
        expect(() => assertKnownFlags("db", "push", line("db", "push", typed))).not.toThrow();
        expect(resolveDriverSwitches("db", "push", line("db", "push", typed, "--schema-dir=../schema")))
            .toEqual(["db", "push", ...resolved, "--schema-dir=../schema"]);
    });

    // The permissive parse `db push` runs reads the resolved line, so the gate
    // `--allow-destructive=false` was typed to keep shut stays shut.
    it("leaves --allow-destructive=false off where the push reads it", () => {
        const resolved = resolveDriverSwitches("db", "push", line("db", "push", "--allow-destructive=false"));
        expect(parseDriverLine({ "--allow-destructive": Boolean }, resolved)["--allow-destructive"]).toBeUndefined();
    });

    it.each(["--yes=no", "--dry-run=maybe", "--debug="])("is refused on db push when it is not true, false, 1 or 0: %s", (typed) => {
        const flag = typed.slice(0, typed.indexOf("="));
        expect(() => assertKnownFlags("db", "push", line("db", "push", typed))).toThrow(
            `\`corabase db push\` cannot read ${typed}: ${flag} is a switch, and after its = it takes true or 1 to turn it on, ` +
            "false or 0 to turn it off. Nothing was run. See `corabase db --help`."
        );
    });

    it("is read through an alias's target, and on the schema commands", () => {
        expect(() => assertKnownFlags("schema", "introspect", line("schema", "introspect", "--force=false"))).not.toThrow();
        expect(() => assertKnownFlags("schema", "introspect", line("schema", "introspect", "--force=yes")))
            .toThrow(/cannot read --force=yes: --force is a switch/);
    });

    it("is read by the commands that parse their own line", () => {
        expect(parseCommandFlags({ "--clean": Boolean }, ["x.dump", "--clean=false"], "db restore")["--clean"]).toBeUndefined();
        expect(parseCommandFlags({ "--clean": Boolean }, ["x.dump", "--clean=true"], "db restore")["--clean"]).toBe(true);
        expect(() => parseCommandFlags({ "--clean": Boolean }, ["x.dump", "--clean=maybe"], "db restore"))
            .toThrow("`corabase db restore` cannot read --clean=maybe: --clean is a switch, and after its = it takes true or 1 to turn it on, false or 0 to turn it off. Nothing was run. See `corabase db restore --help`.");
        expect(() => unexpectedBranchArgs(["create", "x", "--force=false"])).not.toThrow();
        expect(() => unexpectedBranchArgs(["create", "x", "--force=maybe"]))
            .toThrow(/`corabase db branch create` cannot read --force=maybe: .* See `corabase db branch --help`\./);
    });

    // `prune` parses permissively, and `arg` read `--yes=false` as a yes.
    it("resolves a branch line's switches before the dispatch reads them", () => {
        expect(resolveBranchSwitches(["db", "branch", "prune", "--older-than", "1d", "--yes=false", "--include-dev-diff=1"]))
            .toEqual(["db", "branch", "prune", "--older-than", "1d", "--include-dev-diff"]);
        expect(resolveBranchSwitches(["db", "branch", "rename", "--yes=false"])).toEqual(["db", "branch", "rename", "--yes=false"]);
    });

    it("leaves a value on a flag that takes one, a switch alone, and what follows `--`, as they are", () => {
        expect(() => assertKnownFlags("db", "push", line("db", "push", "--schema-dir=../schema", "--dry-run"))).not.toThrow();
        expect(() => assertKnownFlags("db", "push", line("db", "push", "--database-url=postgres://u:p@h/db"))).not.toThrow();
        expect(resolveSwitchValues({ "--yes": Boolean }, ["--", "--yes=maybe"], "db push")).toEqual(["--", "--yes=maybe"]);
    });

    it("masks a password in what it quotes", () => {
        expect(() => resolveSwitchValues({ "--yes": Boolean }, ["--yes=postgres://app:hunter2@db/prod"], "db push"))
            .toThrow("cannot read --yes=postgres://app:***@db/prod:");
    });
});

/**
 * One argument holding a flag and its value, quoted together, as
 * `corabase db branch create x "--from postgres://u:pw@h/db"`: the driver's
 * parsers matched arg's message up to the first space, found nothing, and
 * rethrew arg's own error, which quotes the argument whole, password and all.
 */
describe("an argument holding a flag and its value", () => {
    const URL_WITH_PASSWORD = "postgres://app:hunter2@db.example.com/prod?sslmode=require";

    it("is refused by db push as that, masked", () => {
        expect(() => assertKnownFlags("db", "push", line("db", "push", `--schema-di ${URL_WITH_PASSWORD}`))).toThrow(
            "`corabase db push` has no option \"--schema-di postgres://app:***@db.example.com/prod?sslmode=require\": " +
            "that is a flag and a value in one argument, quoted together. " +
            "Write them as two arguments, --schema-dir <value>, or as --schema-dir=<value>. Nothing was run. See `corabase db --help`."
        );
    });

    it.each([
        () => parseCommandFlags({ "--target-db": String }, ["x.dump", `--target-db ${URL_WITH_PASSWORD}`], "db restore"),
        () => parseCommandFlags({ "--target-db": String }, ["x.dump", `--targt-db=${URL_WITH_PASSWORD}`], "db restore"),
        () => unexpectedBranchArgs(["create", "x", `--from ${URL_WITH_PASSWORD}`]),
        () => unexpectedBranchArgs(["create", "x", `--frm=${URL_WITH_PASSWORD}`])
    ])("never repeats the password (%#)", (refuse) => {
        let said = "";
        try {
            refuse();
        } catch (error) {
            said = error instanceof Error ? error.message : String(error);
        }
        expect(said).toMatch(/has no option/);
        expect(said).not.toContain("hunter2");
        expect(said).not.toContain("unknown or unexpected option");
    });
});
