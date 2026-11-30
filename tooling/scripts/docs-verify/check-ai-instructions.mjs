/**
 * The always-on instruction files, against the server client they describe.
 *
 * `templates/template/ai-instructions.md` is loaded into every session an
 * assistant has in a scaffolded project, and the page that documents it is
 * translated into six locales. Rule 3 said "always use `rebase.data.<slug>`".
 * `RebaseServerClient` is declared as `Omit<RebaseClient, "data">` — `data` is
 * removed there deliberately, so that server-side code has to say whose
 * identity a read runs under. The one rule an assistant sees before every task
 * named the one accessor that does not exist.
 *
 * Two checks, both derived:
 *
 *   1. Every `rebase.<name>` in those files is a member of
 *      `RebaseServerClient`.
 *   2. Every `@corabase/…` subpath in them is one the package actually
 *      publishes, read from its own `exports` map — which catches the other
 *      half of the same drift, a guard import pointed at a subpath that is not
 *      there. A longer path *into* a package must start with something its
 *      `files` ships, since that is all `node_modules` will hold.
 *   3. Every pointer file the scaffold writes names an agent the skills
 *      installer actually supports.
 *   4. Every script in the scaffold's own `package.json` is named in the
 *      instruction file, and the scaffold ships an `.mcp.json` pointing at
 *      `@corabase/mcp`. An assistant that has to guess at the run scripts
 *      invents `npm run migrate`; one with no MCP block never finds the tools
 *      at all.
 */
import { readFileSync, globSync } from "node:fs";
import path from "node:path";
import { loadSdkExports } from "./sdk-exports.mjs";
import { NPX_LOCAL_ONLY_FLAGS, loadWorkspaceBins } from "./cli-commands.mjs";

/** Every file that is loaded into a session, or documents one that is. */
const INSTRUCTION_GLOBS = [
    "packages/cli/templates/**/ai-instructions.md",
    "packages/cli/templates/template/CLAUDE.md",
    "website/src/content/docs/**/ai/instruction-files.md"
];

/**
 * `rebase.` followed by something that is not a member access at all.
 *
 * `corabase.json` is a filename, `corabase.dev` is the domain and
 * `*.rebase.website` is the managed hostname. All three are written in
 * backticks beside real accessors, and all three are fixed strings rather than
 * a category that grows — an unknown fourth one should be reported, not
 * guessed at.
 */
const NOT_ACCESSORS = new Set(["json", "pro", "website"]);

/**
 * Every specifier a `@corabase/*` package publishes, from its own `exports`
 * map — the authority on what an import line may name.
 *
 * `PACKAGE_ENTRIES` in `sdk-exports.mjs` lists only the subpaths the snippet
 * typechecker compiles, which is a smaller set on purpose; a subpath missing
 * from it is not a broken import.
 */
function publishedSpecifiers(root) {
    const out = new Set();
    /**
     * Package name → the top-level entries its tarball carries, from `files`;
     * `null` when it has no allowlist, or one this cannot read without a glob
     * engine, and so ships whatever it ships.
     */
    const shipped = new Map();
    for (const rel of globSync("packages/*/package.json", { cwd: root })) {
        let pkg;
        try {
            pkg = JSON.parse(readFileSync(path.join(root, rel), "utf8"));
        } catch {
            continue;
        }
        if (!pkg.name?.startsWith("@corabase/")) continue;
        out.add(pkg.name);
        for (const key of Object.keys(pkg.exports ?? {})) {
            if (key === "." || key === "./package.json") continue;
            out.add(pkg.name + key.replace(/^\./, ""));
        }
        const files = Array.isArray(pkg.files) ? pkg.files : null;
        shipped.set(
            pkg.name,
            files && !files.some((f) => f.includes("*"))
                ? new Set(files.map((f) => f.replace(/^\.\//, "").split("/")[0]))
                : null
        );
    }
    return { specifiers: out, shipped };
}

/** What npm puts in every tarball whatever `files` says. */
const ALWAYS_SHIPPED = /^(package\.json|readme|license|licence|changelog)(\..*)?$/i;

/** Backticked spans and fenced lines — where an identifier is shown, not described. */
function* codeSpans(text) {
    for (const m of text.matchAll(/`([^`\n]+)`/g)) yield { text: m[1], index: m.index };
    let offset = 0;
    let inFence = false;
    for (const line of text.split("\n")) {
        if (/^\s*```/.test(line)) inFence = !inFence;
        else if (inFence) yield { text: line, index: offset };
        offset += line.length + 1;
    }
}

function lineAt(text, index) {
    return text.slice(0, index).split("\n").length;
}

export function checkAiInstructions(root) {
    const findings = [];
    const { membersOf } = loadSdkExports(root);
    const members = membersOf("@corabase/types", "RebaseServerClient");
    const { specifiers, shipped } = publishedSpecifiers(root);

    // A resolution failure would silently pass every file. Say so instead.
    if (!members.size) {
        return {
            findings: [
                {
                    file: "packages/types/src/controllers/client.ts",
                    line: 0,
                    message:
                        "`RebaseServerClient` resolved to no members — this check is not running. " +
                        "Fix the type resolution before trusting a clean result."
                }
            ],
            scanned: 0
        };
    }

    const files = new Set(INSTRUCTION_GLOBS.flatMap((g) => globSync(g, { cwd: root })));
    let scanned = 0;

    for (const rel of files) {
        if (rel.split(path.sep).some((p) => p === "node_modules")) continue;
        scanned++;
        const text = readFileSync(path.join(root, rel), "utf8");
        const reported = new Set();
        const report = (line, message) => {
            const key = `${line}:${message}`;
            if (reported.has(key)) return;
            reported.add(key);
            findings.push({ file: rel, line, message });
        };

        for (const span of codeSpans(text)) {
            // `rebase.resources.json` is a file the scaffold commits, not an
            // accessor; the trailing word boundary stops a shorter backtracked
            // match from slipping past the lookahead.
            for (const m of span.text.matchAll(/\brebase\.([A-Za-z_$][\w$]*)\b(?!\.json\b)/g)) {
                const name = m[1];
                if (NOT_ACCESSORS.has(name) || members.has(name)) continue;
                report(
                    lineAt(text, span.index),
                    `\`rebase.${name}\` — \`RebaseServerClient\` has no \`${name}\`. ` +
                        `Members: ${[...members].sort().join(", ")}`
                );
            }
            for (const m of span.text.matchAll(/@corabase\/[\w.-]+(?:\/[\w.-]+)*/g)) {
                const written = m[0];
                if (specifiers.has(written)) continue;
                const segments = written.split("/");
                // Three or more segments past the scope is a path *into* a
                // package: a file the reader is sent to open in node_modules,
                // not an import specifier. What is checkable is whether the
                // tarball carries it at all. The scaffold's UI rule sent every
                // assistant to `@corabase/app/src/components/…` while that
                // package's `files` was `["dist"]` — a file no install contains.
                if (segments.length > 3) {
                    const pkgName = `${segments[0]}/${segments[1]}`;
                    const top = shipped.get(pkgName);
                    if (top === null || top?.has(segments[2]) || ALWAYS_SHIPPED.test(segments[2])) continue;
                    report(
                        lineAt(text, span.index),
                        top === undefined
                            ? `\`${written}\` is a path into \`${pkgName}\`, which is not a package in this repository.`
                            : `\`${written}\` is not in the published \`${pkgName}\`: its \`files\` ships ` +
                              `${[...top].sort().join(", ")}, not \`${segments[2]}/\`. Name an export instead.`
                    );
                    continue;
                }
                // Exactly one segment past the package name is a subpath claim,
                // and that is checkable against `exports`.
                if (segments.length !== 3) continue;
                report(
                    lineAt(text, span.index),
                    `\`${written}\` is not a published subpath of \`${segments[0]}/${segments[1]}\`. ` +
                        `Known: ${[...specifiers].filter((s) => s.startsWith(`${segments[0]}/${segments[1]}`)).sort().join(", ")}`
                );
            }
        }
    }

    checkScaffold(root, findings);
    checkPointerAgents(root, findings);
    checkPointerRules(root, findings);
    checkQuotedPointer(root, findings);
    return { findings, scanned };
}

/**
 * The `CLAUDE.md` block on the docs page against the file `corabase init` writes.
 *
 * The page showed a two-line pointer and said so in the prose ("Each pointer
 * file is two lines"). The template writes three: the third tells the assistant
 * to install the skills, which is the line that makes the whole feature
 * discoverable — and the page had quietly dropped it, so the one page
 * describing the file disagreed with the file.
 *
 * Only the English page is diffed. The five translations carry the same fence
 * verbatim (a code block is not translated), and holding them to it would
 * report a translation lag as a content error; the English page is where the
 * claim is made.
 */
function checkQuotedPointer(root, findings) {
    const PAGE = "website/src/content/docs/docs/ai/instruction-files.md";
    const TEMPLATE = "packages/cli/templates/template/CLAUDE.md";
    let page, template;
    try {
        page = readFileSync(path.join(root, PAGE), "utf8");
        template = readFileSync(path.join(root, TEMPLATE), "utf8");
    } catch {
        findings.push({ file: PAGE, line: 0, message: `could not read ${PAGE} or ${TEMPLATE}` });
        return;
    }

    const fence = /```markdown title="CLAUDE\.md"\n([\s\S]*?)```/.exec(page);
    if (!fence) {
        findings.push({
            file: PAGE,
            line: 0,
            message:
                'no ```markdown title="CLAUDE.md" block — the page has stopped quoting the file ' +
                "`corabase init` writes, and this check cannot compare them."
        });
        return;
    }
    if (fence[1].trim() !== template.trim()) {
        findings.push({
            file: PAGE,
            line: lineAt(page, fence.index),
            message:
                `the quoted \`CLAUDE.md\` is not the one ${TEMPLATE} writes.\n` +
                `      page:     ${JSON.stringify(fence[1].trim())}\n` +
                `      template: ${JSON.stringify(template.trim())}`
        });
    }

    // The same page quotes `.mcp.json`, and that block said "there is no
    // `CORABASE_PROJECT_DIR` in it on purpose" for as long as the scaffold agreed.
    // Compared as parsed JSON rather than as text: indentation is a rendering
    // choice, the contents are the claim.
    const mcpFence = /```json title="\.mcp\.json"\n([\s\S]*?)```/.exec(page);
    if (mcpFence) {
        const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
        const quoted = parse(mcpFence[1]);
        const actual = parse(readFileSync(path.join(root, SCAFFOLD, ".mcp.json"), "utf8"));
        if (!quoted) {
            findings.push({
                file: PAGE,
                line: lineAt(page, mcpFence.index),
                message: "the quoted `.mcp.json` is not valid JSON."
            });
        } else if (actual && JSON.stringify(quoted) !== JSON.stringify(actual)) {
            findings.push({
                file: PAGE,
                line: lineAt(page, mcpFence.index),
                message:
                    `the quoted \`.mcp.json\` is not the one ${SCAFFOLD}/.mcp.json writes.\n` +
                    `      page:     ${JSON.stringify(quoted)}\n` +
                    `      scaffold: ${JSON.stringify(actual)}`
            });
        }
    }

    // The prose counts the lines, and a count is the half a diff cannot catch:
    // the fence can be right while the sentence above it says "two lines".
    const lines = template.trim().split("\n").length;
    const words = ["zero", "one", "two", "three", "four", "five", "six"];
    const stated = /Each pointer file is (\w+) lines/.exec(page);
    if (stated && stated[1] !== words[lines]) {
        findings.push({
            file: PAGE,
            line: lineAt(page, stated.index),
            message: `states "${stated[1]} lines"; ${TEMPLATE} is ${words[lines] ?? lines}.`
        });
    }
}

/** The default `corabase init` layout — the one every quickstart produces. */
const SCAFFOLD = "packages/cli/templates/template";

/** The MCP server's package — what `mcpServers.corabase` has to start. */
const MCP_PACKAGE = "@corabase/mcp";

/**
 * How an MCP server block starts `@corabase/mcp`: `"package"` by its package
 * name, `"bin"` by its binary through a runner that only ever runs the
 * project's own copy, or `null` when it does neither.
 *
 * The binary is `corabase-mcp` (`rebase-mcp` is its old alias), and on npm a bare name is somebody else's package,
 * so a block may name it only through a runner that cannot fetch it:
 * `pnpm exec corabase-mcp` (pnpm's own options may come before `exec`) or
 * `npx --no corabase-mcp` / `npx --no-install corabase-mcp`. A bare
 * `npx corabase-mcp`, or `npx -y corabase-mcp`, may fetch a stranger's package and
 * is not a way to start this one.
 *
 * @param {{ command?: unknown, args?: unknown } | undefined} server
 * @param {Iterable<string>} bins the binaries `@corabase/mcp` declares
 * @returns {"package" | "bin" | null}
 */
export function mcpLaunchKind(server, bins) {
    const args = Array.isArray(server?.args) ? server.args.filter(a => typeof a === "string") : [];
    if (args.includes(MCP_PACKAGE)) return "package";
    const binNames = new Set(bins);
    if (server?.command === "pnpm") {
        const at = args.indexOf("exec");
        return at !== -1 && binNames.has(args[at + 1]) ? "bin" : null;
    }
    if (server?.command === "npx") {
        const at = args.findIndex(a => !a.startsWith("-"));
        if (at === -1 || !binNames.has(args[at])) return null;
        return args.slice(0, at).some(flag => NPX_LOCAL_ONLY_FLAGS.has(flag)) ? "bin" : null;
    }
    return null;
}

/** Whether a `package.json` declares `name` as a dependency of any kind it installs. */
function declaresDependency(manifest, name) {
    return ["dependencies", "devDependencies"].some(field => typeof manifest?.[field]?.[name] === "string");
}

/**
 * What a fresh scaffold hands its assistant: the run scripts, and the MCP block.
 *
 * The headless overlay is deliberately not checked here. It deletes
 * `config/collections` and ships a smaller script list, so it is a different
 * file's job, and asserting the base template's scripts against it would only
 * teach the check to accept less.
 */
function checkScaffold(root, findings) {
    const instructions = path.join(root, SCAFFOLD, "ai-instructions.md");
    let text;
    try {
        text = readFileSync(instructions, "utf8");
    } catch {
        findings.push({ file: `${SCAFFOLD}/ai-instructions.md`, line: 0, message: "missing" });
        return;
    }

    let manifest = {};
    try {
        manifest = JSON.parse(readFileSync(path.join(root, SCAFFOLD, "package.json"), "utf8")) ?? {};
    } catch {
        /* the template package.json is checked elsewhere */
    }
    const scripts = manifest.scripts ?? {};
    for (const name of Object.keys(scripts)) {
        if (text.includes(`\`pnpm ${name}\``) || text.includes(`\`${name}\``)) continue;
        findings.push({
            file: `${SCAFFOLD}/ai-instructions.md`,
            line: 0,
            message:
                `the scaffold declares a \`${name}\` script that this file never names. ` +
                "An assistant that cannot see a command invents one."
        });
    }

    const mcpPath = path.join(root, SCAFFOLD, ".mcp.json");
    let mcp;
    try {
        mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    } catch {
        findings.push({
            file: `${SCAFFOLD}/.mcp.json`,
            line: 0,
            message: "missing or unparseable — a fresh scaffold must ship the MCP server block"
        });
        return;
    }
    const server = mcp?.mcpServers?.corabase;
    const mcpBins = [...loadWorkspaceBins(root)].filter(([, owner]) => owner === MCP_PACKAGE).map(([bin]) => bin);
    const launch = mcpLaunchKind(server, mcpBins);
    if (launch === null) {
        findings.push({
            file: `${SCAFFOLD}/.mcp.json`,
            line: 0,
            message:
                `\`mcpServers.corabase\` does not run \`${MCP_PACKAGE}\` ` +
                `(command: ${JSON.stringify(server?.command)}, args: ${JSON.stringify(server?.args ?? [])})`
        });
    } else if (launch === "bin" && !declaresDependency(manifest, MCP_PACKAGE)) {
        // `pnpm exec corabase-mcp` runs what `node_modules/.bin` holds, so the
        // block is only the project's own server if the project depends on it.
        findings.push({
            file: `${SCAFFOLD}/package.json`,
            line: 0,
            message:
                `\`.mcp.json\` starts the MCP server by its binary, and this does not declare \`${MCP_PACKAGE}\` — ` +
                "a fresh project would have nothing for the runner to start."
        });
    }

    // `~/.rebase/projects.json` is machine-wide and its `default` entry carries
    // a project's directory, backend URL and dev service key. A scaffold that
    // names no project of its own falls through to whatever the last project on
    // this machine persisted — so the first project to register anything became
    // every later project's backend, with its admin key. Naming the directory
    // in the scaffold's own config block is what stops that.
    const projectDir = mcp?.mcpServers?.corabase?.env?.CORABASE_PROJECT_DIR;
    if (projectDir !== ".") {
        findings.push({
            file: `${SCAFFOLD}/.mcp.json`,
            line: 0,
            message:
                `\`mcpServers.corabase.env.CORABASE_PROJECT_DIR\` is ${JSON.stringify(projectDir)}, expected ".". ` +
                "Without it the server falls back to the machine-wide registry default, which is another project."
        });
    }
}

/**
 * Every pointer file the scaffold writes names an agent the installer supports.
 *
 * `corabase init` writes five: `CLAUDE.md`, `AGENTS.md`, `.cursorrules`,
 * `.windsurfrules` and `.github/copilot-instructions.md`. `skills.ts` knew four
 * agents, and neither Codex nor Copilot was among them — so two of the five
 * files a project ships told their reader, in the project's own repository, to
 * run an installer that would answer "unknown agent".
 *
 * Each pointer file carries its own `corabase skills install --agent <key>` line,
 * which is what makes this checkable rather than a hardcoded table: the mapping
 * lives in the file it describes, and the keys are read out of `AGENTS`.
 */
/**
 * Every pointer file carries the same "Before you write any code" block.
 *
 * The block is in all five because an assistant does not reliably follow the
 * link to `ai-instructions.md`: an agent building a game on Corabase made twelve
 * tables with `CREATE TABLE` in a function, and the rule against it was one
 * link away the whole time. Five copies of one block drift, so they are held
 * to the `CLAUDE.md` one here.
 */
function checkPointerRules(root, findings) {
    const HEADING = "## Before you write any code";
    const files = ["CLAUDE.md", "AGENTS.md", ".cursorrules", ".windsurfrules", ".github/copilot-instructions.md"]
        .map((name) => `${SCAFFOLD}/${name}`);
    const blockOf = (rel) => {
        const text = readFileSync(path.join(root, rel), "utf8");
        const at = text.indexOf(HEADING);
        return at === -1 ? null : text.slice(at).trim();
    };
    let reference;
    for (const rel of files) {
        let block;
        try {
            block = blockOf(rel);
        } catch {
            findings.push({ file: rel, line: 0, message: "could not read this pointer file." });
            continue;
        }
        if (block === null) {
            findings.push({ file: rel, line: 0, message: `no \`${HEADING}\` block: the rules an assistant must see first are missing here.` });
            continue;
        }
        if (reference === undefined) reference = block;
        else if (block !== reference) {
            findings.push({ file: rel, line: 0, message: `the \`${HEADING}\` block differs from ${files[0]}'s: the five copies must be the same.` });
        }
    }
}

function checkPointerAgents(root, findings) {
    let source;
    try {
        source = readFileSync(path.join(root, "packages/cli/src/commands/skills.ts"), "utf8");
    } catch {
        return;
    }
    const block = /const AGENTS = \{([\s\S]*?)\n\} as const;/.exec(source);
    if (!block) {
        findings.push({
            file: "packages/cli/src/commands/skills.ts",
            line: 0,
            message: "could not read the `AGENTS` map — the pointer-file check is not running."
        });
        return;
    }
    const keys = new Set([...block[1].matchAll(/^ {4}([a-z][\w]*):\s*\{/gm)].map((m) => m[1]));

    const pointers = globSync(
        [`${SCAFFOLD}/*.md`, `${SCAFFOLD}/.cursorrules`, `${SCAFFOLD}/.windsurfrules`, `${SCAFFOLD}/.github/*.md`],
        { cwd: root }
    );
    for (const rel of pointers) {
        const text = readFileSync(path.join(root, rel), "utf8");
        // Only the pointer files — `ai-instructions.md` and `README.md` are not.
        if (!/instructions defined in \[ai-instructions\.md\]/.test(text)) continue;
        const named = /(?:corabase|rebase) skills install --agent ([a-z][\w]*)/.exec(text);
        if (!named) {
            findings.push({
                file: rel,
                line: 0,
                message:
                    "a pointer file with no `corabase skills install --agent <key>` line. " +
                    "It is what says which installer target serves this assistant."
            });
            continue;
        }
        if (keys.has(named[1])) continue;
        findings.push({
            file: rel,
            line: 0,
            message:
                `names \`--agent ${named[1]}\`, which \`AGENTS\` in packages/cli/src/commands/skills.ts ` +
                `does not define. Known: ${[...keys].sort().join(", ")}`
        });
    }
}
