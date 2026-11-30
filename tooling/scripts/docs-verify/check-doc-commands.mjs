/**
 * Shell commands in the agent skills and the example READMEs.
 *
 * The docs and the skills are covered for *TypeScript* — `check-api-names.mjs`
 * greps every locale and `typecheck-snippets.mjs` compiles the English fences.
 * Neither looks at a ```bash fence, and the CLI-command check that does
 * (`check-marketing-snippets.mjs`) was globbed to `website/src/{components,pages}`
 * and had never been pointed anywhere else. Everything this file catches lived
 * in that gap, unnoticed for as long as the files have existed:
 *
 *   - `corabase db studio` documented as a working command in two skills, when
 *     the driver's allowlist has never contained `studio` and it exits 1;
 *   - `corabase dev --port -p`, where the short flag is `-P` and `arg` is
 *     permissive, so `-p 3005` is silently ignored and the port is wrong;
 *   - `npm install -g rebase` / `npx corabase …` in the Kiro onboarding — the
 *     CLI's *binary* is `rebase`, its package is `@corabase/cli`, and the
 *     unscoped name belongs to an unrelated third party. A doc that says this
 *     tells the reader to install and execute a stranger's code;
 *   - `pnpm run dev:backend` as the first command in an example's README, for a
 *     script `app/package.json` does not have.
 *
 * Four checks, all derived from source (see `cli-commands.mjs`) so that a
 * renamed subcommand, a removed flag or a renamed script starts failing on the
 * commit that does it, rather than the day someone reads the doc.
 */
import { readFileSync, existsSync, globSync } from "node:fs";
import path from "node:path";
import { CLI_INVOCATIONS, NPX_LOCAL_ONLY_FLAGS, loadCliCommands, loadCliFlags, loadWorkspaceBins } from "./cli-commands.mjs";
import { AGENT_INSTRUCTION_GLOBS, PACKAGE_README_GLOBS } from "./extract.mjs";

/**
 * Everything outside `website/` that a reader copies a shell command from.
 * One level deep under `examples/` on purpose: every example has its own
 * `node_modules` here, and a `**` glob would walk into it.
 *
 * The repo's own agent instructions are in the list for the same reason the
 * skills are: `corabase db studio` was documented as a working command in the
 * schema-migration workflow, and `db studio` has never been in the driver's
 * allowlist.
 */
const DOC_GLOBS = [
    "tooling/rebase-agent-skills/**/*.md",
    "examples/*/*.md",
    "examples/*.md",
    // The published documentation, every locale.
    //
    // This was the last surface the command check did not reach, and it held
    // the same two bugs the check was written for: `corabase db studio` had a
    // section of its own in the CLI reference *and* in the schema page, and
    // `corabase auth create-user` was the first line of the auth example — six
    // locales each, because the translations are generated from English and
    // inherit whatever it says. Fenced blocks and inline code spans are what
    // `invocations()` already reads, so pointing it here needed no new parser,
    // only the glob nobody had added.
    "website/src/content/docs/**/*.md",
    "website/src/content/docs/**/*.mdx",
    // Every package README, because npm renders them and nothing else checked
    // them. `@corabase/mcp` told its readers to run `npx rebase-mcp` in two
    // places: `rebase-mcp` is this package's *binary*, the package is
    // `@corabase/mcp`, and the unscoped name on npm belongs to somebody else.
    // Check 4 below already knew how to catch that — it had simply never been
    // pointed at the files.
    ...PACKAGE_README_GLOBS,
    ...AGENT_INSTRUCTION_GLOBS
];

/** Only these files get the run-script check — see `checkRunScripts`. */
const RUN_SCRIPT_GLOBS = ["examples/*/*.md", "examples/*.md", ...AGENT_INSTRUCTION_GLOBS];

/**
 * Files whose fences run at the monorepo root rather than in the directory the
 * file sits in.
 *
 * `checkRunScripts` derives the working directory from the doc's own path,
 * which is right for an example README and wrong for the agent instructions:
 * `.agent/workflows/deployment.md` says `pnpm run build`, and it means the
 * root's `build`, not a `package.json` in `.agent/workflows/` that does not and
 * will not exist. Without this the check would report the correct instruction
 * as a finding.
 */
const ROOT_CWD_GLOBS = AGENT_INSTRUCTION_GLOBS;

/**
 * Package-manager subcommands that are not run-scripts. `pnpm build` runs the
 * `build` script; `pnpm install` does not run an `install` script. Anything not
 * listed is treated as a script name, which is the direction that catches
 * things.
 */
const PM_BUILTINS = new Set([
    "install", "i", "add", "remove", "rm", "un", "uninstall", "update", "up", "upgrade",
    "dlx", "exec", "create", "init", "link", "unlink", "import", "rebuild", "prune",
    "publish", "pack", "audit", "licenses", "outdated", "list", "ls", "why", "store",
    "env", "config", "setup", "patch", "patch-commit", "server", "root", "bin", "fund",
    "dedupe", "ci", "login", "logout", "whoami", "version", "cache", "help"
]);

/**
 * Flags accepted anywhere by `arg`, and by the package managers themselves.
 *
 * `--debug` is here rather than in a command's spec because no command reads
 * it: `bin/rebase.js` takes it off `process.argv` to print a stack trace, and
 * it is what the CLI itself tells you to re-run with after any failure. It is
 * therefore valid on every line, and declared per-command only so that strict
 * parsers do not reject the flag their own error message just recommended.
 */
const UNIVERSAL_FLAGS = new Set(["--help", "-h", "--version", "-v", "--debug"]);

/** Line number of an offset, for a clickable `file:line`. */
function lineAt(text, index) {
    return text.slice(0, index).split("\n").length;
}

/**
 * `<!-- docs-verify: ignore -->` on its own line, exempting the block that
 * follows it (up to the next blank line).
 *
 * A doc that warns *against* a command has to spell the command out — the best
 * thing `rebase-deployment` does is say there is no bare `corabase deploy`, and
 * the tables here now say there is no `corabase db studio`. Without an opt-out
 * this check would punish exactly the sentences that fix the problem. The
 * marker is the spelling `extract.mjs` already uses, so there is one convention
 * rather than two.
 *
 * @returns {Set<number>} 1-based line numbers to skip.
 */
function ignoredLines(lines) {
    const ignored = new Set();
    for (let i = 0; i < lines.length; i++) {
        if (!/<!--\s*docs-verify:\s*ignore\s*-->/.test(lines[i])) continue;
        ignored.add(i + 1);
        let j = i + 1;
        while (j < lines.length && lines[j].trim() === "") j++;
        for (; j < lines.length && lines[j].trim() !== ""; j++) ignored.add(j + 1);
    }
    return ignored;
}

/**
 * Every place a `corabase …` (or legacy `rebase …`) command is *shown to a reader* in markdown, with the
 * rest of the invocation so its flags can be checked too.
 *
 * Two shapes, because markdown has two: a line inside a fence (optionally with
 * a `$` prompt), and an inline code span. Prose is deliberately not scanned —
 * "corabase dev" mid-sentence is as likely to be a description as a command.
 */
function* invocations(text) {
    const parse = (raw, index) => {
        const cleaned = raw
            .replace(/^\s*\$\s*/, "")
            .replace(/^(?:npx|bunx)\s+/, "")
            .replace(/^pnpm\s+dlx\s+/, "")
            .replace(/^(?:pnpm|npm|yarn)\s+(?:run\s+)?/, "");
        const m = /^(?:corabase|rebase)\s+([a-z][a-z0-9-]*)((?:\s+\S+)*)\s*$/.exec(cleaned);
        if (!m) return null;
        const rest = m[2] ?? "";
        const subMatch = /^\s+([a-z][a-z0-9-]*)/.exec(rest);
        return { index, command: m[1], subcommand: subMatch?.[1], rest };
    };

    // Inline code spans — headings, tables and prose all use them.
    for (const m of text.matchAll(/`([^`\n]+)`/g)) {
        const found = parse(m[1], m.index);
        if (found) yield found;
    }

    // Whole lines — how a fenced block writes a command. Inside a fence the
    // indentation is the list item's, not part of the command: a fence under
    // `1. Deploy:` is indented three spaces, and reading its lines as written
    // meant no command in one was ever checked.
    let offset = 0;
    let fence = null;
    for (const line of text.split("\n")) {
        const marker = /^\s*(`{3,}|~{3,})/.exec(line);
        if (marker && fence === null) fence = marker[1];
        else if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
        const body = fence !== null && !marker ? line.replace(/^\s+/, "") : line;
        const withoutComment = body.replace(/\s+#.*$/, "");
        const found = parse(withoutComment, offset);
        if (found) yield found;
        offset += line.length + 1;
    }

    // The `npx corabase …` / `pnpm corabase …` shapes the marketing check already
    // knows about, for anything the two passes above did not reach.
    for (const re of CLI_INVOCATIONS) {
        for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
            yield { index: m.index, command: m[1], subcommand: m[2], rest: "" };
        }
    }
}

/**
 * Flags written in an invocation's tail — this command's, and not the next
 * one's.
 *
 * The tail is cut at the first shell operator, because everything past it
 * belongs to a different program. `corabase cloud status --json | jq -r '.x'`
 * contributed `-r` to `corabase cloud`'s flags and was reported as a flag the
 * CLI does not accept — a finding against a line that works, which is worse
 * than no finding: it sends a reader to "fix" correct documentation, and the
 * fix is to make the example worse.
 */
function flagsIn(rest) {
    const upToOperator = rest.split(/\s(?:\||\|\||&&|;|>|>>|2>)\s/)[0];
    return [...upToOperator.matchAll(/(?:^|\s)(-{1,2}[A-Za-z][\w-]*)/g)].map(m => m[1]);
}

/**
 * Options tables.
 *
 * `| `--port` | `-p` | Set the backend port |` is a claim about the CLI exactly
 * as much as a fenced command is, and it is the shape that drifts silently:
 * nobody runs a table. The command it belongs to is the nearest preceding
 * heading that names one.
 */
function* tableFlags(text) {
    let command = null;
    let offset = 0;
    /** Index of the `Default` column in the table currently being read. */
    let defaultColumn = -1;
    /** Commands named by the rows of the table currently being read. */
    let named = new Set();
    for (const line of text.split("\n")) {
        const start = offset;
        offset += line.length + 1;

        if (/^#{2,6}\s/.test(line)) {
            // Backticks required. A bare word from the heading looks tempting
            // — "### Auth Commands" is how half these sections are titled —
            // and it is wrong often enough to be useless: the German
            // translation of "Compute, and what it costs" opens with the word
            // "Resources", which is a command, and the dial table under it is
            // not `corabase resources`'s options. The command table below fills
            // the gap with a signal that cannot be a coincidence.
            const quoted = /`(?:(?:corabase|rebase)\s+)?([a-z][a-z0-9-]*)(?:\s+[a-z][a-z0-9-]*)?`/.exec(line);
            command = quoted?.[1] ?? null;
            defaultColumn = -1;
            continue;
        }
        if (!line.startsWith("|")) {
            // A blank line ends the table, and with it the column layout. Two
            // tables under one heading do not have to agree on where `Default`
            // sits, and reading the previous one's index into this one is how a
            // "Description" cell gets compared against a default.
            if (line.trim() !== "") continue;
            // A `| \`corabase db push\` | … |` command table immediately above an
            // options table names the command that table is about, and names it
            // more precisely than the heading does. Only when its rows agree:
            // a section listing two families cannot say which one the options
            // belong to, and guessing there is worse than not checking.
            if (named.size === 1) command = [...named][0];
            named = new Set();
            defaultColumn = -1;
            continue;
        }

        const cells = line.split("|").slice(1, -1);
        const invocation = /^\s*`(?:corabase|rebase)\s+([a-z][a-z0-9-]*)/.exec(cells[0] ?? "");
        if (invocation) named.add(invocation[1]);

        const header = cells.findIndex(c => /^\s*Default\s*$/i.test(c));
        if (header !== -1) {
            defaultColumn = header;
            continue;
        }
        if (!command) continue;
        for (const cell of cells.slice(0, 2)) {
            const flag = /^\s*`(-{1,2}[A-Za-z][\w-]*)`\s*$/.exec(cell);
            if (!flag) continue;
            const documentedDefault = defaultColumn === -1 ? null : (cells[defaultColumn] ?? "").trim();
            yield { index: start, command, flag: flag[1], documentedDefault };
        }
    }
}

/**
 * `(default: …)` as each command's own `--help` page states it.
 *
 * A documented flag that *exists* was already checked; a documented flag whose
 * stated default is wrong is the same claim one level down, and it is the one
 * that survives a rename. `corabase auth reset-password --help` has said
 * "(default: one is generated and printed)" since the CLI stopped shipping a
 * fixed password, while the skills' CLI reference went on printing
 * `NewPassword123!` in the Default column — a value an agent will type.
 *
 * Read out of the help blocks, not out of the `arg` spec: `arg` has no notion
 * of a default, and the help page is what a reader compares a doc against.
 *
 * @returns {Map<string, Map<string, string>>} command → flag → default text
 */
function loadFlagDefaults(root) {
    const out = new Map();
    const files = [
        ...globSync("packages/cli/src/commands/*.ts", { cwd: root }),
        ...globSync("packages/cli/src/commands/cloud/*.ts", { cwd: root })
    ];
    for (const rel of files) {
        const base = path.basename(rel, ".ts");
        if (base.endsWith(".test")) continue;
        const command = rel.includes(`${path.sep}cloud${path.sep}`) ? "cloud" : base.replace(/_/g, "-");
        const source = readFileSync(path.join(root, rel), "utf8");
        for (const line of source.split("\n")) {
            const stated = /\(default:\s*([^)]*)\)/.exec(line);
            if (!stated) continue;
            // `${DEFAULT_BUNDLE_DIR}` is resolved at print time; this reads
            // source. An unresolvable default is not a claim to compare.
            const value = stated[1].trim();
            if (!value || value.includes("${")) continue;
            // Only the part of the line before the default, so a flag named
            // inside the default text ("defaults to --out") is not the subject.
            const before = line.slice(0, stated.index);
            const flagsHere = [...before.matchAll(/(-{1,2}[A-Za-z][\w-]*)/g)].map(m => m[1]);
            if (!flagsHere.length) continue;
            const map = out.get(command) ?? new Map();
            for (const flag of flagsHere) if (!map.has(flag)) map.set(flag, value);
            out.set(command, map);
        }
    }
    return out;
}

/** Compare a documented default with the help page's, ignoring presentation. */
function sameDefault(documented, stated) {
    const clean = s => s
        .replace(/`/g, "")
        .replace(/\*\*/g, "")
        .replace(/[.,;]$/, "")
        .trim()
        .toLowerCase();
    return clean(documented) === clean(stated);
}

/** Cells that mean "no default", which is not a claim about one. */
const NO_DEFAULT = /^(?:|—|-|–|n\/a|none|\(none\)|\(required\)|required|\(optional\))$/i;

/**
 * `pnpm run <script>` in an example README must name a script that exists.
 *
 * Scoped to `examples/` because only there is the working directory knowable:
 * a fence starts in the directory the README lives in, and `cd` moves it (from
 * the repo root as well as from the current directory, since example READMEs
 * write both). A skill's fences run in the reader's own project, which this
 * repository does not have.
 */
function checkRunScripts(root, rel, text, findings, home = path.dirname(rel)) {
    const scriptsOf = dir => {
        const pkgPath = path.join(root, dir, "package.json");
        if (!existsSync(pkgPath)) return null;
        try {
            return new Set(Object.keys(JSON.parse(readFileSync(pkgPath, "utf8")).scripts ?? {}));
        } catch {
            return null;
        }
    };

    /** Workspace package directories, by package name, for `--filter`. */
    const byName = new Map();
    for (const pkgRel of globSync(["packages/*/package.json", "examples/*/package.json", "app/*/package.json", "app/package.json"], { cwd: root })) {
        try {
            const name = JSON.parse(readFileSync(path.join(root, pkgRel), "utf8")).name;
            if (name) byName.set(name, path.dirname(pkgRel));
        } catch { /* not a package we can read */ }
    }

    let cwd = home;
    let inFence = false;
    let offset = 0;

    for (const line of text.split("\n")) {
        const start = offset;
        offset += line.length + 1;

        if (/^\s*```/.test(line)) {
            inFence = !inFence;
            // Each fence is its own shell session, starting where the README is.
            if (inFence) cwd = home;
            continue;
        }
        if (!inFence) continue;

        const cd = /^\s*cd\s+(\S+)/.exec(line.replace(/\s+#.*$/, ""));
        if (cd) {
            const target = cd[1].replace(/^\.\//, "");
            const fromCwd = path.normalize(path.join(cwd, target));
            // Example READMEs say "from the repo root" as often as they say
            // "from this folder", so try both readings and take the one that
            // names a directory that exists.
            if (existsSync(path.join(root, fromCwd))) cwd = fromCwd;
            else if (existsSync(path.join(root, target))) cwd = target;
            continue;
        }

        const run = /^\s*(?:\$\s*)?(pnpm|npm|yarn)\s+(.*)$/.exec(line.replace(/\s+#.*$/, ""));
        if (!run) continue;

        let rest = run[2].trim().split("&&")[0].trim().split(/\s+/);
        let dir = cwd;

        // `pnpm --filter <pkg> <script>` names its own directory.
        const filterAt = rest.indexOf("--filter");
        if (filterAt !== -1 && rest[filterAt + 1]) {
            const target = rest[filterAt + 1].replace(/^["']|["']$/g, "");
            const resolved = byName.get(target) ?? (existsSync(path.join(root, target)) ? target : null);
            if (!resolved) {
                findings.push({
                    file: rel,
                    line: lineAt(text, start),
                    message: `\`--filter ${target}\` names no workspace package and no directory`
                });
                continue;
            }
            dir = resolved;
            rest = rest.slice(filterAt + 2);
        }

        rest = rest.filter(token => !token.startsWith("-"));
        if (!rest.length) continue;

        let script = rest[0];
        if (script === "run") script = rest[1];
        else if (PM_BUILTINS.has(script)) continue;
        if (!script) continue;

        const scripts = scriptsOf(dir);
        if (!scripts) {
            findings.push({
                file: rel,
                line: lineAt(text, start),
                message: `\`${run[1]} ${script}\` runs in \`${dir || "."}\`, which has no package.json`
            });
            continue;
        }
        if (!scripts.has(script)) {
            findings.push({
                file: rel,
                line: lineAt(text, start),
                message:
                    `\`${run[1]} ${script}\` — \`${path.join(dir, "package.json")}\` declares no such script. ` +
                    `Known: ${[...scripts].sort().join(", ")}`
            });
        }
    }
}

/**
 * Environment variables a scaffolded project actually has.
 *
 * The template's `.env.example`, plus every variable the scaffold's own files
 * read — `scripts/example.ts` reads `CORABASE_URL`, `docker-compose.yml`
 * interpolates `${CORABASE_VERSION}`, the frontend reads `import.meta.env.VITE_*`.
 * A page telling a reader to paste `$SOMETHING` that is in none of these is
 * telling them to paste an empty string.
 *
 * @param {string} root
 * @returns {Set<string>}
 */
function loadScaffoldEnvKeys(root) {
    const keys = new Set();
    for (const rel of [
        "packages/cli/templates/template/.env.example",
        "packages/cli/templates/overlays/baas/.env.example"
    ]) {
        const file = path.join(root, rel);
        if (!existsSync(file)) continue;
        // Commented-out keys count: `corabase init` writes some of them commented
        // and the reader uncomments them.
        for (const m of readFileSync(file, "utf8").matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)) keys.add(m[1]);
    }
    for (const rel of globSync("packages/cli/templates/**/*.{ts,tsx,js,mjs,json,yml,yaml}", { cwd: root })) {
        const text = readFileSync(path.join(root, rel), "utf8");
        for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) keys.add(m[1]);
        for (const m of text.matchAll(/process\.env\[["']([A-Z][A-Z0-9_]*)["']\]/g)) keys.add(m[1]);
        for (const m of text.matchAll(/import\.meta\.env\.([A-Z][A-Z0-9_]*)/g)) keys.add(m[1]);
        for (const m of text.matchAll(/\$\{?([A-Z][A-Z0-9_]*)[:}\s]/g)) keys.add(m[1]);
    }
    return keys;
}

/**
 * Names the shell or the platform provides, which no project has to define.
 */
const SHELL_VARS = new Set([
    "PATH", "HOME", "PWD", "OLDPWD", "USER", "SHELL", "EDITOR", "LANG", "LC_ALL",
    "TMPDIR", "TERM", "CI", "OSTYPE", "RANDOM", "PS1", "SHLVL",
    "GITHUB_TOKEN", "GITHUB_SHA", "GITHUB_REF", "GITHUB_REPOSITORY"
]);

/**
 * `$VAR` references inside shell fences, with what the fence itself assigns.
 *
 * @param {string} text
 * @returns {Array<{ line: number, name: string, assigned: Set<string> }>}
 */
function shellVariables(text) {
    const lines = text.split("\n");
    const out = [];
    let fence = null;          // the delimiter that opened the current fence
    let isShell = false;
    let assigned = new Set();
    for (let i = 0; i < lines.length; i++) {
        const open = lines[i].match(/^\s*(`{3,}|~{3,})([A-Za-z0-9+#-]*)/);
        if (open) {
            if (fence && open[1][0] === fence[0] && open[1].length >= fence.length) {
                fence = null;
                isShell = false;
            } else if (!fence) {
                fence = open[1];
                isShell = /^(bash|sh|shell|zsh|console)$/i.test(open[2]);
                assigned = new Set();
            }
            continue;
        }
        if (!isShell) continue;
        for (const m of lines[i].matchAll(/(?:^|[\s(;&|])(?:export\s+)?([A-Z][A-Z0-9_]*)=/g)) assigned.add(m[1]);
        // `read -rs SECRET` fills SECRET from the terminal, which is how a page
        // keeps a value off the command line.
        for (const m of lines[i].matchAll(/(?:^|[\s(;&|])read((?:\s+-[A-Za-z]+)*)((?:\s+[A-Z][A-Z0-9_]*)+)/g)) {
            for (const name of m[2].trim().split(/\s+/)) assigned.add(name);
        }
        for (const m of lines[i].matchAll(/\$\{?([A-Z][A-Z0-9_]*)\}?/g)) {
            out.push({ line: i + 1, name: m[1], assigned: new Set(assigned) });
        }
    }
    return out;
}

export function checkDocCommands(root) {
    const cli = loadCliCommands(root);
    const flags = loadCliFlags(root);
    const defaults = loadFlagDefaults(root);
    const bins = loadWorkspaceBins(root);
    const envKeys = loadScaffoldEnvKeys(root);
    const findings = [];
    let scanned = 0;

    const runScriptFiles = new Set(RUN_SCRIPT_GLOBS.flatMap(g => globSync(g, { cwd: root })));
    const rootCwdFiles = new Set(ROOT_CWD_GLOBS.flatMap(g => globSync(g, { cwd: root })));

    for (const rel of new Set(DOC_GLOBS.flatMap(g => globSync(g, { cwd: root })))) {
        if (rel.split(path.sep).some(part => part === "node_modules" || part === "dist")) continue;
        // A changelog is a record of what *was* true. `corabase link` and `rebase
        // db pull` both shipped and were both later removed; the entries
        // announcing them are correct history, and rewriting them to match
        // today's CLI would be the actual error. It is also generated from the
        // release notes, so an edit here would not survive `check:generated`.
        if (path.basename(rel) === "CHANGELOG.md") continue;
        scanned++;
        const text = readFileSync(path.join(root, rel), "utf8");
        const skip = ignoredLines(text.split("\n"));
        const reported = new Set();
        const report = (line, message) => {
            if (skip.has(line)) return;
            const key = `${line}:${message}`;
            if (reported.has(key)) return;
            reported.add(key);
            findings.push({ file: rel, line, message });
        };

        // 1 + 2. Subcommands and flags shown to a reader must dispatch.
        for (const { index, command, subcommand, rest } of invocations(text)) {
            const line = lineAt(text, index);
            const subs = cli.sub.get(command);

            if (!cli.top.has(command)) {
                report(line, `\`corabase ${command}\` is not a CLI command — it exits 1 with "Unknown command"`);
                continue;
            }
            if (subs && subcommand && !subs.has(subcommand)) {
                report(
                    line,
                    `\`corabase ${command} ${subcommand}\` is not a subcommand of \`${command}\` — ` +
                        `it exits 1. Known: ${[...subs].sort().join(", ")}`
                );
                continue;
            }

            const accepted = flags.get(command);
            if (!accepted) continue;
            for (const flag of flagsIn(rest)) {
                if (UNIVERSAL_FLAGS.has(flag) || accepted.has(flag)) continue;
                report(
                    line,
                    `\`corabase ${command}\` does not accept \`${flag}\` — \`arg\` runs permissive here, ` +
                        `so it is silently ignored rather than rejected. Accepted: ${[...accepted].sort().join(", ")}`
                );
            }
        }

        // 3. Options tables make the same claim, in the shape nobody runs.
        for (const { index, command, flag, documentedDefault } of tableFlags(text)) {
            const accepted = flags.get(command);
            if (!accepted) continue;
            if (!UNIVERSAL_FLAGS.has(flag) && !accepted.has(flag)) {
                report(
                    lineAt(text, index),
                    `\`corabase ${command}\` does not accept \`${flag}\` — documented in an options table. ` +
                        `Accepted: ${[...accepted].sort().join(", ")}`
                );
                continue;
            }

            // 3b. And its stated default is the one `--help` prints.
            const stated = defaults.get(command)?.get(flag);
            if (!stated || documentedDefault === null || NO_DEFAULT.test(documentedDefault)) continue;
            if (sameDefault(documentedDefault, stated)) continue;
            report(
                lineAt(text, index),
                `\`corabase ${command} ${flag}\` is documented with the default ` +
                    `\`${documentedDefault}\`; \`--help\` says "(default: ${stated})".`
            );
        }

        // 4. A binary name is not a package name.
        //
        // Unless the runner cannot reach the registry: `npx --no rebase-mcp`
        // (or `--no-install`) runs the project's own `@corabase/mcp` or fails,
        // and `pnpm exec rebase-mcp` is not an install shape at all.
        const INSTALLS = /(npm\s+(?:install|i|add)|pnpm\s+(?:add|install|dlx)|yarn\s+(?:global\s+)?add|npx|bunx)\s+((?:-{1,2}[\w-]+\s+)*)([@\w][\w@/.-]*)/g;
        for (const m of text.matchAll(INSTALLS)) {
            const [, runner, runnerFlags, pkg] = m;
            const owner = bins.get(pkg);
            if (!owner) continue;
            if (runner === "npx" && runnerFlags.split(/\s+/).some(flag => NPX_LOCAL_ONLY_FLAGS.has(flag))) continue;
            report(
                lineAt(text, m.index),
                `\`${pkg}\` is the *binary* name shipped by \`${owner}\`, not a package on npm — ` +
                    `installing or running it fetches an unrelated third party's package. Use \`${owner}\`.`
            );
        }

        // 6. A `$VAR` a reader is told to paste, that nothing gives them.
        //
        // `getting-started/headless.md` had `curl "$API_URL/api/data/posts"` and
        // `baseUrl: process.env.API_URL!` in a snippet titled with the name of a
        // file the scaffold already ships — under `CORABASE_URL`. Pasted as
        // written, the URL is `undefined` and the page's own "use it" section is
        // the first thing that does not work.
        //
        // Four ways to be fine: the fence assigns it, the scaffold defines it,
        // the shell provides it, or the page says in prose what it is (`$TOKEN`
        // is the reader's own JWT, and the pages that use it say so).
        for (const { line, name, assigned } of shellVariables(text)) {
            if (assigned.has(name) || envKeys.has(name) || SHELL_VARS.has(name)) continue;
            if (text.includes(`\`$${name}\``) || text.includes(`\`\${${name}}\``)) continue;
            report(
                line,
                `\`$${name}\` is not defined by any shipped \`.env*\` or scaffold file, not assigned ` +
                    "in this block, and not explained on this page — pasted as written it expands to " +
                    "the empty string. Name a variable the scaffold has, assign it above, or say what it is."
            );
        }

        // 5. Example READMEs: every `pnpm run <script>` must exist.
        if (runScriptFiles.has(rel)) {
            checkRunScripts(root, rel, text, findings, rootCwdFiles.has(rel) ? "" : undefined);
        }
    }

    return { findings, scanned };
}
