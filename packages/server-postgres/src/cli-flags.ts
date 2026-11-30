/**
 * The flags each driver command takes, in one place, and the check that
 * enforces them.
 *
 * Every parser in `cli.ts` runs `arg(..., { permissive: true })`, which does not
 * mean "be lenient" — it means **an undeclared flag becomes a positional**. So
 * `corabase db push --alow-destructive` did not fail: the typo landed in `_`, the
 * push ran with the destructive gate still closed, and the developer read the
 * refusal as Corabase ignoring the flag they had just typed. `rebase schema
 * generate --ouput src/schema.ts` was worse — it wrote the default path and
 * said nothing, so the next build compiled a file nobody had regenerated.
 *
 * The check has to live at the entry point rather than in those parsers, and
 * that is not a detail: `db push` and `db generate` re-enter `schemaCommand`
 * and `generatePostgresDdlCommand` with the *db* line, so a strict parser
 * inside either of them would reject `--allow-destructive` on a line where it
 * is correct. One validation, once, against the spec for the command the user
 * actually named; the inner parsers keep reading an already-validated line.
 *
 * Commands with their own argument handling — `db branch` (`unexpectedBranchArgs`),
 * `db backup`, `db restore`, `db backups` — are deliberately absent: they own
 * their spec, and a second list here would be one more thing to keep in step.
 * An absent entry is "not checked here", never "takes nothing".
 */
import arg from "arg";
import { suggestNearMiss } from "@corabase/utils";

import { redactConnectionPasswords } from "./utils/connection-string";

/**
 * Flags that reach this process on a line it did not compose.
 *
 * `corabase db …` hands the driver the user's whole line: the CLI *reads*
 * `--database-url` and `--docker` to resolve the database and then relays them
 * verbatim, and `--debug` is what `bin/rebase.js` prints after every failure as
 * the thing to re-run with. Rejecting any of the three would make the driver
 * refuse commands the CLI documents.
 */
export const RELAYED_FLAGS = {
    "--database-url": String,
    "--docker": Boolean,
    "--debug": Boolean,
    "--help": Boolean,
    "-h": "--help"
} satisfies arg.Spec;

/**
 * Parse a driver command's line — `["db", "<subcommand>", …]` — with the
 * relayed flags declared alongside the command's own.
 *
 * Every driver parser is permissive, and an undeclared flag in a permissive
 * parse is a positional. The positionals are what `db migrate` hands
 * `atlas migrate apply`, what `db generate` names its migration after and
 * which backup `db restore` restores, so a relayed flag left undeclared was
 * read as one of those: `corabase db migrate --docker` died on Atlas's
 * `unknown flag: --docker` after it had already written the auth schema.
 */
export function parseDriverLine<S extends arg.Spec>(
    spec: S,
    args: string[]
): arg.Result<typeof RELAYED_FLAGS & S> {
    return arg({ ...RELAYED_FLAGS, ...spec }, { argv: args.slice(2), permissive: true });
}

/**
 * Which of the project's databases a schema command acts on — see
 * `database-target.ts`. `--database <key>` names one declared database (the
 * default when absent); `--all-databases` runs the command for the default and
 * then each declared one in turn.
 */
const DATABASE_TARGET_FLAGS = {
    "--database": String,
    "--all-databases": Boolean
} satisfies arg.Spec;

/** Keyed by `"<domain> <subcommand>"`, the way the user types it. */
export const DRIVER_FLAG_SPECS: Record<string, arg.Spec> = {
    "db push": {
        "--schema-dir": String,
        ...DATABASE_TARGET_FLAGS,
        "--dry-run": Boolean,
        "--allow-destructive": Boolean,
        // Drop the policies on declared tables that no table declares
        // (`schema/prune-policies.ts`), gated like a destructive statement.
        "--prune-policies": Boolean,
        "--yes": Boolean,
        "-y": "--yes"
    },
    "db generate": {
        "--schema-dir": String,
        ...DATABASE_TARGET_FLAGS
    },
    // Bare positionals still pass through to `atlas migrate apply`, which takes
    // an optional amount; flags do not, apart from `--baseline`.
    //
    // `--baseline <version>` is the escape hatch for the normal case, not an
    // exotic one: every Corabase boot ensures the schema, so a production
    // database has the tables before its first migration ever runs, and
    // `migrate apply` then dies on `type "…" already exists (42710)`. It maps
    // onto Atlas's own `migrate apply --baseline`, which writes the revision
    // row Atlas reads — no ledger of ours.
    //
    // `--refuse-destructive` is opt-in: it dry-runs the pending files and exits
    // 1, applying nothing, when one drops or narrows data — the gate `db push`
    // has always had, for the path that had none.
    // `--schema-dir` too: after applying, migrate stamps the policies the
    // migration created as the tables' rules make them, so it reads the schema.
    "db migrate": {
        "--schema-dir": String,
        ...DATABASE_TARGET_FLAGS,
        "--baseline": String,
        "--refuse-destructive": Boolean
    },
    "schema generate": {
        "--schema-dir": String,
        "--output": String,
        "-o": "--output",
        "--out": "--output",
        "--watch": Boolean,
        "-w": "--watch"
    },
    "schema introspect": {
        // Where the introspected tables are written: `backend/schema` unless
        // this names another directory.
        "--schema-dir": String,
        "--force": Boolean,
        "-f": "--force",
        "--schema": String,
        // Whether rows are sampled at all: without a terminal the prompt is
        // skipped, and the skip line names `--data-inference`.
        "--data-inference": Boolean,
        "--no-data-inference": Boolean,
        // Translate Supabase's conventions (`introspect-foreign.ts`).
        "--from": String,
        // Also write `backend/schema/users.ts` for `rebase.users`.
        "--users": Boolean
    },
    "schema stale": {
        "--schema-dir": String,
        "--output": String,
        "-o": "--output",
        "--out": "--output",
        "--fix": Boolean
    }
};

/**
 * One destination flag, two spellings, everywhere.
 *
 * `--out` is the primary on `corabase build`, an alias on `generate-sdk`, `db
 * backup` and `cloud env pull`, and was refused outright by the three `schema`
 * commands — so the spelling a user learned on one command was an
 * "unknown or unexpected option" on the next. Neither name can be retired (both
 * are shipped), so both are accepted, and {@link assertOutputAliasesPaired}
 * makes that the rule rather than a habit.
 */
export const OUTPUT_FLAG_ALIASES = ["--out", "--output"] as const;

/**
 * Every spec that names one of the pair names both.
 *
 * Exported so the CLI's own specs can be held to it too: the drift this fixes
 * ran across two packages, and a check that only reads this file would let the
 * next `--out`-only command through.
 */
export function assertOutputAliasesPaired(specs: Record<string, arg.Spec>): string[] {
    const problems: string[] = [];
    for (const [command, spec] of Object.entries(specs)) {
        const present = OUTPUT_FLAG_ALIASES.filter(flag => flag in spec);
        if (present.length === 0 || present.length === OUTPUT_FLAG_ALIASES.length) continue;
        const missing = OUTPUT_FLAG_ALIASES.filter(flag => !(flag in spec));
        problems.push(`\`${command}\` takes ${present.join(", ")} but not ${missing.join(", ")}`);
    }
    return problems;
}

/**
 * The `--schema-dir` the user typed, or `null` if they typed none.
 *
 * Read once, at the entry point, because every command that takes it re-enters
 * the generators with the same line and each of them would resolve it again —
 * which is how a missing directory came to be reported four times before the
 * real output, and how one got as far as *writing* an empty schema.
 *
 * Permissive, and it has to be: {@link assertKnownFlags} has already judged the
 * line, and `db push` carries flags this one-flag spec does not name.
 */
export function schemaDirIn(args: string[]): string | null {
    try {
        const parsed = arg(
            { "--schema-dir": String },
            { argv: args.slice(2), permissive: true }
        );

        return parsed["--schema-dir"] ?? null;
    } catch {
        return null;
    }
}

/**
 * The long flags a `--help` usage line documents.
 *
 * `"corabase db push [--schema-dir <dir>] [--dry-run] …"` → `["--schema-dir",
 * "--dry-run"]`. Placeholders (`<dir>`) and the alternation inside a positional
 * (`<create|list|switch>`) are not flags and are not returned.
 */
export function flagsInUsage(usage: string): string[] {
    return [...new Set(usage.match(/--[a-z][a-z0-9-]*/g) ?? [])];
}

/**
 * Every flag the help documents is accepted, and every flag accepted is documented.
 *
 * The drift this catches shipped: `corabase db push --help` has printed
 * `[--dry-run]` since the flag was written, `DRIVER_FLAG_SPECS["db push"]` never
 * listed it, and {@link assertKnownFlags} — added later to stop typos being
 * swallowed — turned the documented flag into `unknown or unexpected option`.
 * The only way to see a push's SQL was to trip the destructive gate, which is
 * the exact problem `--dry-run` was written to solve. Worse in a project on an
 * older driver, whose permissive parser *applied* the schema on that line.
 *
 * Two hand-maintained lists in two packages cannot be kept in step by care, so
 * they are held to each other instead: `usages` is keyed the way
 * {@link DRIVER_FLAG_SPECS} is (`"db push"`), and comes from the CLI's own help
 * pages. A key in only one of the two is not this function's business — the
 * help covers commands that parse their own lines (`db branch`, `db backup`),
 * and an absent spec entry means "not checked here".
 *
 * Aliases (`"-y": "--yes"`, `"--out": "--output"`) need no line of their
 * own: they are spellings of a documented flag. Neither do {@link RELAYED_FLAGS},
 * which every driver command accepts because the CLI relays them.
 */
export function assertSpecMatchesUsage(
    specs: Record<string, arg.Spec>,
    usages: Record<string, string>
): string[] {
    const problems: string[] = [];
    for (const [command, spec] of Object.entries(specs)) {
        const usage = usages[command];
        if (usage === undefined) continue;

        const documented = flagsInUsage(usage);
        const accepted = Object.entries(spec);
        // An alias resolves to the flag it spells; only the target needs a line.
        const canonical = new Set(
            accepted
                .map(([flag, kind]) => (typeof kind === "string" ? kind : flag))
                .filter(flag => flag.startsWith("--"))
        );

        for (const flag of documented) {
            if (flag in spec || flag in RELAYED_FLAGS) continue;
            problems.push(`\`${command}\` documents ${flag} in its usage line but the spec rejects it`);
        }
        for (const flag of canonical) {
            if (documented.includes(flag) || flag in RELAYED_FLAGS) continue;
            problems.push(`\`${command}\` accepts ${flag} but no usage line documents it`);
        }
    }
    return problems;
}

/**
 * Reject a flag the named command does not take.
 *
 * `args` is the driver's whole line — `["db", "push", …]` — so the flags are
 * read from `args.slice(2)`, past the two command words.
 *
 * Throws rather than exiting: `runPluginCommand`'s caller already turns a
 * thrown error into one red line and exit 1, and a thrown error is what the
 * tests can see.
 */
export function assertKnownFlags(domain: string, subcommand: string | undefined, args: string[]): void {
    if (!subcommand) return;
    const spec = DRIVER_FLAG_SPECS[`${domain} ${subcommand}`];
    if (!spec) return;

    const argv = resolveSwitchValues({ ...RELAYED_FLAGS, ...spec }, args.slice(2), `${domain} ${subcommand}`, domain);
    try {
        arg({ ...RELAYED_FLAGS, ...spec }, { argv });
    } catch (err) {
        const unknown = unknownFlagIn(err, args.slice(2));
        if (unknown === null) throw err;
        throw new Error(unknownOptionSentence(`${domain} ${subcommand}`, domain, unknown, spec));
    }
}

/**
 * The sentence an undeclared flag is refused with, in the words the CLI's own
 * parser uses: "`corabase db push` has no option --dry-rn — did you mean
 * --dry-run? Nothing was run."
 *
 * `token` is the whole argument `arg` refused, which is not always a flag: one
 * argument holding a flag and its value, quoted together
 * (`"--from postgres://u:pw@h/db"`), is refused whole. That one is named as
 * what it is, and what it quotes is password-masked; no other part of an
 * argument is quoted at all.
 *
 * @param command the command as typed: `"db push"`.
 * @param help the command whose `--help` the sentence names.
 * @param spec the command's own flags; the relayed ones are offered too.
 */
export function unknownOptionSentence(command: string, help: string, token: string, spec: arg.Spec): string {
    const full = { ...RELAYED_FLAGS, ...spec };
    const name = token.split(/[=\s]/)[0];
    const suggestion = closestWord(name, Object.keys(full).filter(flag => flag.startsWith("--")));
    const tail = ` Nothing was run. See \`corabase ${help} --help\`.`;

    if (/\s/.test(token.trim())) {
        const flag = name in full ? name : suggestion;
        const how = flag
            ? ` Write them as two arguments, ${flag} <value>, or as ${flag}=<value>.`
            : " Write a flag and its value as two arguments.";
        return `\`corabase ${command}\` has no option "${redactConnectionPasswords(token)}": ` +
            `that is a flag and a value in one argument, quoted together.${how}${tail}`;
    }

    const own = Object.keys(spec).filter(flag => flag.startsWith("--"));
    const takes = own.length > 0 ? `it takes ${own.join(", ")}` : "it takes no options of its own";
    return `\`corabase ${command}\` has no option ${name}` +
        (suggestion ? ` — did you mean ${suggestion}?` : ` — ${takes}.`) + tail;
}

/** What a flag resolves to, through its alias (`"-y": "--yes"`). */
function handlerOf(spec: arg.Spec, flag: string): arg.Spec[string] | undefined {
    const declared = spec[flag];
    return typeof declared === "string" ? spec[declared] : declared;
}

/** A flag that takes no value: on when given, off when left out. */
function isSwitch(handler: arg.Spec[string] | undefined): boolean {
    return handler === Boolean || (Array.isArray(handler) && handler[0] === Boolean);
}

/** The values a switch reads as on, and as off, after its `=`. */
const SWITCH_ON = /^(?:true|1)$/i;
const SWITCH_OFF = /^(?:false|0)$/i;

/**
 * A line with every `--switch=value` resolved, before `arg` reads it: `=true`
 * or `=1` is the switch alone, `=false` or `=0` drops it, and any other value
 * is refused.
 *
 * `arg` drops the value of a flag that takes none and turns the flag on, so
 * `db push --dry-run=false` was a dry run and `--allow-destructive=false`
 * allowed the destructive statements it was typed to forbid. `=true` kept
 * working by the same accident, and scripts write it, so both readings a value
 * can have are honoured and nothing else is guessed at. Past `--` every word
 * is a positional, so nothing there is read.
 *
 * @param command the command as typed, for the message: `"db push"`.
 * @param help the command whose `--help` the message names.
 */
export function resolveSwitchValues(spec: arg.Spec, argv: readonly string[], command: string, help = command): string[] {
    const resolved: string[] = [];
    for (let index = 0; index < argv.length; index += 1) {
        const word = argv[index];
        if (word === "--") {
            resolved.push(...argv.slice(index));
            break;
        }
        const flag = word.startsWith("--") && word.includes("=") ? word.slice(0, word.indexOf("=")) : null;
        if (flag === null || !isSwitch(handlerOf(spec, flag))) {
            resolved.push(word);
            continue;
        }
        const value = word.slice(flag.length + 1);
        if (SWITCH_ON.test(value)) {
            resolved.push(flag);
        } else if (!SWITCH_OFF.test(value)) {
            throw new Error(
                `\`corabase ${command}\` cannot read ${redactConnectionPasswords(word)}: ${flag} is a switch, ` +
                "and after its = it takes true or 1 to turn it on, false or 0 to turn it off. " +
                `Nothing was run. See \`corabase ${help} --help\`.`
            );
        }
    }
    return resolved;
}

/**
 * A driver command's line, `["<domain>", "<subcommand>", …]`, with its
 * switches' values resolved by {@link resolveSwitchValues} against the
 * command's spec: what `runPluginCommand` hands every parser after it, so a
 * permissive one never reads `--allow-destructive=false` as on. A command with
 * no spec here comes back as it was.
 */
export function resolveDriverSwitches(domain: string, subcommand: string | undefined, args: readonly string[]): string[] {
    const spec = subcommand ? DRIVER_FLAG_SPECS[`${domain} ${subcommand}`] : undefined;
    if (!spec) return [...args];
    return [...args.slice(0, 2), ...resolveSwitchValues({ ...RELAYED_FLAGS, ...spec }, args.slice(2), `${domain} ${subcommand}`, domain)];
}

/**
 * The argument `arg` refused as undeclared, whole, or `null` for any other
 * failure.
 *
 * arg's wording is `unknown or unexpected option: --targt-db`, naming the
 * argument up to its first `=`. An argument with a space in it is named past
 * the space too, so the match runs to the end of the message; and the word
 * in `argv` it came from is returned, `=` and all, so a refusal that quotes it
 * quotes what was typed.
 */
export function unknownFlagIn(err: unknown, argv: readonly string[]): string | null {
    if (!(err instanceof Error) || !("code" in err) || err.code !== "ARG_UNKNOWN_OPTION") return null;
    const named = /option: ([\s\S]+)$/.exec(err.message)?.[1];
    if (named === undefined) return null;
    return argv.find(word => word === named || word.startsWith(`${named}=`)) ?? named;
}

/**
 * The word in `known` that `typed` was probably meant to be: one edit away
 * (`--targt-db`), or two neighbouring letters swapped (`--clena`, `--froce`),
 * which `suggestNearMiss` counts as two edits and so never offers.
 */
export function closestWord(typed: string, known: readonly string[]): string | undefined {
    return suggestNearMiss(known, typed) ?? transposedFrom(known, typed);
}

function transposedFrom(known: readonly string[], typed: string): string | undefined {
    return known.find((candidate) => {
        if (candidate.length !== typed.length || candidate === typed) return false;
        const differ = [...candidate].flatMap((letter, index) => (letter === typed[index] ? [] : [index]));
        return differ.length === 2 && differ[1] === differ[0] + 1
            && candidate[differ[0]] === typed[differ[1]] && candidate[differ[1]] === typed[differ[0]];
    });
}

/**
 * Parse a command that owns its argument handling, refusing what it does not
 * declare.
 *
 * `db backup`, `db restore` and `db backups list` parsed permissively, so an
 * undeclared flag became a positional and was ignored: `db restore <dump>
 * --targt-db x --create-db --yes` dropped the misspelled target and restored
 * into the live database. A typo is refused here before anything runs, naming
 * the declared flag it is one edit from, or every flag the command takes when
 * none is that close.
 *
 * @param argv the words after the command, e.g. `rawArgs.slice(2)`.
 * @param command the command as typed, for the message: `"db restore"`.
 */
export function parseCommandFlags<S extends arg.Spec>(
    spec: S,
    argv: string[],
    command: string
): arg.Result<typeof RELAYED_FLAGS & S> {
    const full = { ...RELAYED_FLAGS, ...spec };
    try {
        return arg(full, { argv: resolveSwitchValues(full, argv, command) });
    } catch (err) {
        const unknown = unknownFlagIn(err, argv);
        if (unknown === null) throw err;
        throw new Error(unknownOptionSentence(command, command, unknown, spec));
    }
}
