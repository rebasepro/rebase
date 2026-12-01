/**
 * The CLI surface, read out of the CLI source rather than copied here.
 *
 * A hardcoded list is the same staleness bug the doc verifiers exist to catch —
 * it would have to be remembered every time a command, subcommand or flag is
 * added or renamed, and it would silently stop catching anything the day it
 * drifted. Deriving it means a removed subcommand starts failing the check on
 * the commit that removes it.
 *
 * This module was factored out of `check-marketing-snippets.mjs`, which is
 * where the command tree first grew. It had exactly one consumer and one glob
 * (`website/src/{components,pages}`), so the agent skills and the example
 * READMEs — the other two places a reader copies commands from — were never
 * checked against it. `check-doc-commands.mjs` is the second consumer.
 */
import { readFileSync, globSync } from "node:fs";
import path from "node:path";

/** Read a workspace file, or "" when it is not there. */
function read(root, rel) {
    try {
        return readFileSync(path.join(root, rel), "utf8");
    } catch {
        return "";
    }
}

/**
 * The `case "x":` labels of every `switch (<variable>)` in a file, each with
 * the source of its body — those switches' own labels, at their own depth,
 * and no nested switch's.
 *
 * Collecting every `case` in a file is what this replaced, and a command
 * module has more than one switch: `apps.ts` also switches on `app.type`, and
 * `cloud/index.ts` dispatches `cloud projects list` in a second function. So
 * `cora apps backend` and `cora cloud list` read as subcommands, and a doc
 * telling a reader to run them passed while both exit 1.
 *
 * @returns {Map<string, string>|null} label → body, or null when there is no such switch
 */
export function switchCases(source, variable) {
    const opener = new RegExp(`\\bswitch\\s*\\(\\s*${variable.replace(/\./g, "\\.")}\\s*\\)\\s*\\{`, "g");
    const label = /case\s+"([a-z][a-z0-9-]*)"\s*:/y;
    const cases = new Map();
    for (const open of source.matchAll(opener)) {
        /** @type {{ name: string, start: number }[]} */
        const labels = [];
        let depth = 1;
        let i = open.index + open[0].length;
        for (; i < source.length && depth > 0; i++) {
            const ch = source[i];
            if (depth === 1 && ch === "c" && !/[\w$]/.test(source[i - 1] ?? "")) {
                label.lastIndex = i;
                const m = label.exec(source);
                if (m) {
                    labels.push({ name: m[1], start: label.lastIndex });
                    i = label.lastIndex - 1;
                    continue;
                }
            }
            // Comments and strings can hold a brace; neither opens a block.
            if (ch === "/" && source[i + 1] === "/") {
                while (i < source.length && source[i] !== "\n") i++;
                continue;
            }
            if (ch === "/" && source[i + 1] === "*") {
                const close = source.indexOf("*/", i + 2);
                if (close < 0) break;
                i = close + 1;
                continue;
            }
            if (ch === "\"" || ch === "'" || ch === "`") {
                for (i++; i < source.length && source[i] !== ch; i++) if (source[i] === "\\") i++;
                continue;
            }
            if (ch === "{") depth++;
            else if (ch === "}") depth--;
        }
        const end = i;
        labels.forEach(({ name, start }, n) => {
            const body = source.slice(start, labels[n + 1]?.start ?? end);
            cases.set(name, cases.has(name) ? `${cases.get(name)}\n${body}` : body);
        });
    }
    return cases.size ? cases : null;
}

/**
 * @returns {{ top: Set<string>, sub: Map<string, Set<string>|null> }}
 *   A command whose module exposes no dispatch table gets `null`, meaning "top
 *   level is known, subcommands are not checked" — better than inventing a list.
 */
export function loadCliCommands(root) {
    const cli = read(root, "packages/cli/src/cli.ts");
    const declared = cli.match(/const namespacedCommands = \[([^\]]*)\]/);
    const top = new Set(
        declared ? [...declared[1].matchAll(/"([a-z][a-z0-9-]*)"/g)].map(m => m[1]) : []
    );
    // Commands that take no subcommand still have to be recognised at the top.
    for (const name of ["init", "dev", "build", "start", "doctor", "eject", "generate-sdk"]) top.add(name);

    /** The labels of one dispatch switch, as a set. */
    const cases = (source, variable) => {
        const found = switchCases(source, variable);
        return found ? new Set(found.keys()) : null;
    };

    // …and so does `cli.ts` itself. `namespacedCommands` is the list of
    // commands that own their `--help`, not the list of commands:
    // `normalize-imports` dispatches, is in the global help, and is in neither
    // it nor the list above, so the npm README's command table was reported as
    // naming a command that "exits 1" when it runs fine.
    for (const name of cases(cli, "command") ?? []) top.add(name);

    // Every command module that dispatches on its subcommand, found rather
    // than listed: `telemetry` switches on one too, and a hand-written list of
    // five had left it out, so `cora telemetry frobnicate` passed.
    /** @type {Map<string, Set<string>|null>} */
    const sub = new Map();
    for (const rel of globSync("packages/cli/src/commands/*.ts", { cwd: root })) {
        const base = path.basename(rel, ".ts");
        if (base.endsWith(".test")) continue;
        const found = cases(read(root, rel), "subcommand");
        if (found) sub.set(base.replace(/_/g, "-"), found);
    }
    // `cloud` names its first word a group, and dispatches each group's own
    // actions in functions of their own, below the switch.
    sub.set("cloud", cases(read(root, "packages/cli/src/commands/cloud/index.ts"), "group"));

    // `schema` and `db` do not dispatch themselves — they hand rawArgs to the
    // active database driver, so the real subcommand list lives there. `schema`
    // is written as `subcommand === "x"`; `db` gates on an explicit allowlist
    // first, and that allowlist is the authority on what `cora db` accepts.
    const driver = read(root, "packages/server-postgres/src/cli.ts");
    const driverSubs = new Set([...driver.matchAll(/subcommand === "([a-z][a-z0-9-]*)"/g)].map(m => m[1]));
    if (driverSubs.size) sub.set("schema", driverSubs);

    const dbAllowlist = driver.match(/const VALID_ACTIONS = \[([^\]]*)\]/);
    if (dbAllowlist) {
        sub.set("db", new Set([...dbAllowlist[1].matchAll(/"([a-z][a-z0-9-]*)"/g)].map(m => m[1])));
    } else if (driverSubs.size) {
        sub.set("db", driverSubs);
    }

    // The driver's allowlist is not the whole of `cora db`.
    //
    // `db.ts` answers `pull`, `stop` and `reset` ITSELF and returns before the
    // driver is ever reached — they are about the managed development database,
    // which no driver knows exists. Deriving the list from the driver alone made
    // this check report three real, working, `--help`-documented commands as
    // ones "a reader cannot run", which is the failure that gets a check
    // switched off rather than fixed.
    //
    // Read from `db.ts` rather than listed here, so a fourth one is picked up
    // the day it is written.
    const dbSelf = read(root, "packages/cli/src/commands/db.ts");
    const selfHandled = new Set(
        [...dbSelf.matchAll(/subcommand === "([a-z][a-z0-9-]*)"/g)].map(m => m[1])
    );
    if (selfHandled.size) {
        sub.set("db", new Set([...(sub.get("db") ?? []), ...selfHandled]));
    }

    // `schema.ts` does the same: `reconcile` talks to the running backend, not
    // the driver, so it is answered there and never reaches the driver's
    // `subcommand === "x"` list.
    const schemaSelf = read(root, "packages/cli/src/commands/schema.ts");
    const schemaSelfHandled = [...schemaSelf.matchAll(/subcommand === "([a-z][a-z0-9-]*)"/g)].map(m => m[1]);
    if (schemaSelfHandled.length) {
        sub.set("schema", new Set([...(sub.get("schema") ?? []), ...schemaSelfHandled]));
    }

    return { top, sub };
}

/**
 * Accepted flags per top-level command, from the `arg({...})` specs.
 *
 * Only the keys are collected: `arg` accepts a key whether its value is a type
 * or an alias target, and an alias target is always some other key. Commands
 * that fan out across several modules (`cloud`) or into the driver (`db`,
 * `schema`) get the union of everything those files accept — permissive, but
 * still enough to catch a flag nobody implements.
 *
 * A command with no entry here is not flag-checked at all.
 */
export function loadCliFlags(root) {
    /**
     * The object literals passed to `arg(` — and only those. Scanning a whole
     * module for quoted flag-shaped keys also finds `case "--help":` in a
     * dispatch switch, which would claim `--help` is the *only* flag a command
     * accepts and then reject every real one.
     */
    const argSpecs = source => {
        const specs = [];
        // Two shapes, and BOTH are needed.
        //
        // The first is the spec written inline at the call: `arg({ … })` and the
        // CLI's two wrappers around it. The pattern has to name the call, or a
        // command's whole flag set silently disappears — that is not
        // hypothetical: `cloud deploy` moved from `arg(` to `parseCloudArgs(` on
        // 2026-08-25 and this check lost all eight of its flags, then reported a
        // documented line that works as a command a reader cannot run.
        //
        // The second is the spec hoisted to a named constant —
        // `const DEPLOY_FLAGS = { … }`, passed as `parseCloudArgs({ spec:
        // DEPLOY_FLAGS, … })`. Seven of them exist in the cloud family alone,
        // and hoisting is the direction the code is moving, because a spec has
        // to be exported for its help page and its tests to be checked against
        // it. Reading only the call site would therefore make the checker
        // *quieter* the more carefully a command is written, which is exactly
        // backwards — the same failure as the `parseCloudArgs` one above,
        // re-arriving through a different door.
        //
        // Restricted to identifiers ending in `FLAGS`, and matched by balanced
        // braces from the opening one, so nothing outside an object literal is
        // read. A whole-file scan for flag-shaped quoted keys would also match
        // `case "--help":` in a dispatch switch, and conclude that `--help` is
        // the only flag a command accepts.
        const openers = [
            /\b(?:arg|parseCloudArgs|parseCommandArgs)\(\s*\{/g,
            /\bconst\s+[A-Za-z_$][\w$]*FLAGS\s*(?::[^=]+)?=\s*\{/g
        ];
        for (const re of openers) {
            for (const m of source.matchAll(re)) {
                let depth = 1;
                let i = m.index + m[0].length;
                for (; i < source.length && depth > 0; i++) {
                    if (source[i] === "{") depth++;
                    else if (source[i] === "}") depth--;
                }
                if (depth === 0) specs.push(source.slice(m.index + m[0].length, i - 1));
            }
        }
        return specs;
    };

    /**
     * The target flags every project command spreads into its spec
     * (`...PROJECT_TARGET_FLAGS`, `packages/cli/src/utils/project-target.ts`):
     * read where they are declared rather than required in each spec.
     */
    const projectTargetSpec = (() => {
        const source = read(root, "packages/cli/src/utils/project-target.ts");
        const at = source.search(/export const PROJECT_TARGET_FLAGS\s*=\s*\{/);
        if (at === -1) return "";
        const open = source.indexOf("{", at);
        let depth = 1;
        let i = open + 1;
        for (; i < source.length && depth > 0; i++) {
            if (source[i] === "{") depth++;
            else if (source[i] === "}") depth--;
        }
        return source.slice(open + 1, i - 1);
    })();

    /** `"--out": ` / `"-h": ` — object keys only, so alias targets are not double-counted. */
    const keys = source =>
        argSpecs(source).flatMap(spec => [...`${spec}${/\.\.\.PROJECT_TARGET_FLAGS\b/.test(spec) ? projectTargetSpec : ""}`
            .matchAll(/"(-{1,2}[A-Za-z][\w-]*)"\s*:/g)].map(m => m[1]));

    const flags = new Map();
    // A spec that declares no flags is still a spec: `cora telemetry` parses
    // strictly with `spec: {}`, so it accepts none. Registering nothing for it
    // left the command "not flag-checked", and every flag a doc gave it passed.
    const add = (command, source) => {
        if (argSpecs(source).length === 0) return;
        const set = flags.get(command) ?? new Set();
        for (const f of keys(source)) set.add(f);
        flags.set(command, set);
    };

    // Every module under commands/, indexed by its filename. `generate_sdk.ts`
    // backs `cora generate-sdk`, so both spellings are registered.
    for (const rel of globSync("packages/cli/src/commands/*.ts", { cwd: root })) {
        const base = path.basename(rel, ".ts");
        if (base.endsWith(".test")) continue;
        const source = read(root, rel);
        add(base, source);
        if (base.includes("_")) add(base.replace(/_/g, "-"), source);
    }

    for (const rel of globSync("packages/cli/src/commands/cloud/*.ts", { cwd: root })) {
        if (path.basename(rel).endsWith(".test.ts")) continue;
        add("cloud", read(root, rel));
    }

    // Commands `cli.ts` parses in its own dispatch, with no module of their
    // own to read: `generate-sdk`'s strict spec is written inline in its
    // `case`, so `cora generate-sdk --ouput ./sdk` — the typo that spec
    // exists to reject — passed here.
    for (const [command, body] of switchCases(read(root, "packages/cli/src/cli.ts"), "command") ?? []) {
        add(command, body);
    }

    const driver = read(root, "packages/server-postgres/src/cli.ts");
    if (driver) {
        add("db", driver);
        add("schema", driver);
    }
    // `cora schema reconcile` parses `--drop` and `--yes` in its own module,
    // which `schema.ts` hands the argv to.
    add("schema", read(root, "packages/cli/src/commands/schema-reconcile.ts"));
    // The same for the subcommands other modules answer on a group's behalf:
    // `schema show`, `auth login|logout|whoami|emails|keys` and
    // `storage ls|cp|rm|url|stat`.
    add("schema", read(root, "packages/cli/src/commands/schema-show.ts"));
    add("auth", read(root, "packages/cli/src/commands/auth-session.ts"));
    add("storage", read(root, "packages/cli/src/commands/storage-objects.ts"));

    // `db backup` parses its own argv in the backup module rather than in the
    // driver's cli.ts, so without this the union is missing `--out` — the flag
    // `cora db --help` puts in its own examples. The symptom is a docs
    // finding against a command that works, which is worse than no finding: it
    // sends a reader to "fix" correct documentation.
    for (const rel of globSync("packages/server-postgres/src/backup/*.ts", { cwd: root })) {
        if (path.basename(rel).endsWith(".test.ts")) continue;
        add("db", read(root, rel));
    }
    // `db request-role` and `db provision` likewise, in their own module.
    add("db", read(root, "packages/server-postgres/src/request-role-cli.ts"));
    // `db schema-rename` (0.40's move to the cora schema), in its own module too.
    add("db", read(root, "packages/server-postgres/src/schema-rename-cli.ts"));

    // The same shape one level up: `db pull`, `stop` and `reset` are answered by
    // `db.ts` itself, and it reads their flags straight out of argv with
    // `readFlagValue(rawArgs, "--from")` rather than through an `arg({...})`
    // spec. `argSpecs` cannot see those, so `--from` and `--anonymize` looked
    // like flags the CLI rejects — again a finding against a command that works.
    const dbSelf = read(root, "packages/cli/src/commands/db.ts");
    if (dbSelf) {
        const manual = [
            ...dbSelf.matchAll(/readFlagValue\(\s*rawArgs\s*,\s*"(-{1,2}[A-Za-z][\w-]*)"/g),
            ...dbSelf.matchAll(/rawArgs\.includes\(\s*"(-{1,2}[A-Za-z][\w-]*)"\s*\)/g)
        ].map(m => m[1]);
        if (manual.length) {
            const set = flags.get("db") ?? new Set();
            for (const f of manual) set.add(f);
            flags.set("db", set);
        }
    }

    return flags;
}

/**
 * `npx` flags that make it run only what the project already has installed.
 *
 * A bare `npx <bin>` asks the registry for a package *named* `<bin>` when the
 * project has no such bin — and `rebase-mcp` on npm is somebody else's
 * package. With `--no` (or its older spelling `--no-install`) npx refuses to
 * install and fails instead, so it can only ever run the project's own copy:
 * `npx --no rebase-mcp` is how an npm project starts the `@corabase/mcp` it
 * pinned. `pnpm exec <bin>` never installs at all, so it needs no such flag.
 */
export const NPX_LOCAL_ONLY_FLAGS = new Set(["--no", "--no-install"]);

/**
 * Binary names declared by workspace packages, mapped to the package that ships
 * them.
 *
 * The CLI's binary is `rebase`; its package is `@corabase/cli`. `rebase` on
 * the public registry is an unrelated third party's package, so a doc that says
 * `npm install -g rebase` or `npx cora …` sends the reader to install and
 * execute a stranger's code. Deriving the mapping means every future package
 * whose bin name differs from its package name is covered the day it lands.
 */
export function loadWorkspaceBins(root) {
    const bins = new Map();
    for (const rel of globSync("packages/*/package.json", { cwd: root })) {
        let pkg;
        try {
            pkg = JSON.parse(read(root, rel));
        } catch {
            continue;
        }
        if (!pkg?.bin || !pkg.name) continue;
        const names = typeof pkg.bin === "string" ? [path.basename(rel, ".json")] : Object.keys(pkg.bin);
        for (const name of names) {
            if (name !== pkg.name) bins.set(name, pkg.name);
        }
    }
    return bins;
}

/**
 * Marketing copy says "rebase is", "rebase and", "corabase.dev" constantly, so a
 * bare `cora <word>` match is only a command in two shapes:
 *
 *   1. after a shell prompt or a package runner — `$ cora db push`;
 *   2. as a quoted string in *data* position — `command: "cora db push"` or
 *      `const cmd = "cora dev"`. The CLI page keeps its commands as data and
 *      adds the `$` in the template, so shape 1 alone never sees them; that is
 *      exactly where `cora auth bootstrap` (no such subcommand) sat.
 *
 * Data position is what keeps shape 2 honest. A quoted string anywhere would
 * also match `search("rebase tutorial")`, where "rebase tutorial" is a search
 * query in an SDK example — an argument, not a command.
 */
export const CLI_INVOCATIONS = [
    /(?:\$\s*|npx\s+|pnpm dlx\s+|pnpm\s+)(?:cora|corabase|rebase) ([a-z][a-z0-9-]*)(?:\s+([a-z][a-z0-9-]*))?/g,
    /[:=]\s*["'`](?:cora|corabase|rebase) ([a-z][a-z0-9-]*)(?:\s+([a-z][a-z0-9-]*))?/g
];
