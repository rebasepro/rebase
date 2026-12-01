/**
 * Extracts fenced code blocks from Markdown/MDX, tracking the source line of
 * every block so compiler diagnostics can be reported against the doc, not
 * against the generated scratch file.
 */
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";
import path from "node:path";

/** Fence languages we typecheck. `js` is compiled as TS — see README note. */
const CHECKED_LANGS = new Set(["ts", "typescript", "tsx", "js", "javascript", "jsx"]);

/**
 * A ```diff fence carries migration guidance, and until now none of it was ever
 * compiled — `diff` is not in CHECKED_LANGS, so every one was silently skipped.
 *
 * That is how 0.13's headline migration shipped wrong. The changelog told readers
 * to rewrite `rebase.data.projects.find()` as `rebase.dataAsAdmin.projects.find()`;
 * the removal was real and the runtime alias was real, but the replacement line
 * did not typecheck against an untyped server singleton. Prose about types is
 * still code, and this is the one kind of code a reader copies while their build
 * is already broken.
 *
 * Opt in per fence by naming the language in the meta — the fence declares what
 * it is rather than a heuristic guessing:
 *
 *     ```diff ts
 *     - const rows = await rebase.data.projects.find();
 *     + const rows = await rebase.dataAsAdmin.projects.find();
 *     ```
 *
 * or, the way Starlight's own syntax highlights a diff, as `lang="ts"`:
 *
 *     ```diff lang="ts"
 *
 * The second form was not recognised, and it is the one the upgrade guides
 * use — so their migration diffs, the code a reader copies while their build
 * is already broken, were skipped by every stage that reads a snippet.
 *
 * Untagged ```diff fences stay skipped, because plenty of them are env files,
 * YAML or shell.
 */
const DIFF_LANG_IN_META = /(?:^|\s)(?:lang=(["']?))?(ts|typescript|tsx|js|javascript|jsx)\1(?=\s|$)/;

/**
 * Reduce a diff body to the code it is telling the reader to end up with.
 *
 * Removed lines become EMPTY rather than being dropped: a `-` line is the old
 * API, which after a breaking change does not compile by design, and deleting
 * the line outright would shift every subsequent line number so diagnostics
 * pointed at the wrong line of the doc.
 */
function applyDiff(lines) {
    return lines.map((line) => {
        if (/^\s*-/.test(line)) return "";
        // `+ foo` and ` foo` (context) both become `foo`: strip the marker and
        // the single space diff convention puts after it.
        const plus = line.match(/^(\s*)\+ ?(.*)$/);
        if (plus) return plus[1] + plus[2];
        return line.replace(/^ /, "");
    });
}

/**
 * Opt-out for deliberately-pseudocode blocks. Either form works:
 *   ```ts no-verify
 *   <!-- docs-verify: ignore -->  (on the line immediately above the fence)
 * The comment form exists because some fences carry a `title="..."` meta that
 * Starlight renders, and authors may prefer keeping the meta clean.
 */
const META_OPT_OUT = /(^|\s)no-verify(\s|$)/;
const COMMENT_OPT_OUT = /<!--\s*docs-verify:\s*ignore\s*-->/;

/**
 * A ratchet on the opt-out.
 *
 * Every `no-verify` is a fence the reader can copy and the verifier will not
 * read. The mechanism is necessary — some fences really are pseudocode — but it
 * is also the cheapest way to make a failing check go away, and nothing stopped
 * the number climbing. It sat at 96 before the strictNullChecks and
 * whole-declaration passes landed; those turned up 25 more fences whose owners
 * were other workstreams (W2-03, W4-03, W10-02), each marked with an HTML
 * comment naming the task that would unmark it.
 *
 * All three have landed. Twenty-two of those marks are gone: `listen`,
 * `listenById` and `count` are no longer optional, and the two malformed
 * literals and the `admin:` key that was never on `AppView` were fixed rather
 * than excused. Four were real — `client.ws` and `rebase.storage` are genuinely
 * optional — and are narrowed in the samples instead.
 *
 * So: the number may go down, never up. Lower this constant when you clear
 * fences; raising it needs a reason written next to it.
 *
 * **+1 (99 → 100): `sdk/relations.md`'s typed-include sample.** It imports
 * `IncludeFor` and `RowWith` from `./database.types` — a file the *reader's*
 * project generates from *their* collections, so there is nothing in this
 * workspace to compile it against. The types themselves are not unchecked:
 * `packages/codegen/test/generated-output-compiles.test.ts` generates that file
 * from a fixture schema and compiles a consumer of it, including the
 * `@ts-expect-error` cases this fence shows.
 */
export const NO_VERIFY_BUDGET = 100;

/**
 * The repository's own agent instructions.
 *
 * These are documentation by every definition that matters — an agent reads
 * them before it writes a line — and no glob in this repository covered them.
 * That is not a hypothetical gap: while every checked surface stayed clean,
 * `AGENT.md` and `.agent/workflows/schema-migration.md` went on teaching
 * `cardinality` + `direction` on a relation for months after the authored
 * relation type became a closed `kind` union and `direction` stopped existing
 * anywhere in `packages/types`.
 *
 * `AGENT.md` was `.gitignore`d (the maintainer's local copy), so CI never saw
 * it — and Claude Code does not read that name, so no agent session did
 * either. Its rules are tracked now as the root `AGENTS.md` (which
 * `CLAUDE.md` imports) and `.agent/workflows/`, both globbed here and both
 * held by the blocking CI gate. There was also a `.agents/AGENTS.md` — one
 * letter apart, which is how it came to hold a near-duplicate of the same
 * type-safety rule; it is merged into `.agent/workflows/coding-standards.md`.
 */
export const AGENT_INSTRUCTION_GLOBS = [
    "AGENTS.md",
    ".agent/workflows/*.md"
];

/**
 * The package READMEs — the page npm renders for every `@corabase/*` package,
 * shipped with every release whatever the package's `files` says.
 *
 * Past two single-package checks (`mcp`'s tool tables, `rls-check`'s count and
 * flags), only `check-doc-commands.mjs` read them, so their shell commands were
 * held to the CLI and their TypeScript was held to nothing. The first run of
 * the name, prose-type and snippet stages against them, at 0.21.0, reported 27
 * findings in ten of the twenty-one — names renamed or deleted months earlier:
 * `<Corabase collections dataSource>` for a component that takes neither,
 * `buildSnapshotPropertiesFromData`, `RebaseUser`, `CollectionConfig`.
 *
 * `*` rather than `**` on purpose: `packages/cli/templates/` holds the READMEs
 * a scaffold copies into the reader's project, which name the reader's files,
 * not ours.
 */
export const PACKAGE_README_GLOBS = ["packages/*/README.md"];

/** Default doc + skill sources, relative to the monorepo root. */
export const DEFAULT_GLOBS = [
    // English only: the other five locales are machine-translated from these by
    // website/scripts/translate_docs.mjs, so a fix here propagates. Locales are
    // covered by the cheaper identifier check instead.
    "website/src/content/docs/docs/**/*.md",
    "website/src/content/docs/docs/**/*.mdx",
    "tooling/corabase-agent-skills/**/*.md",
    // One level deep: every example has its own `node_modules` here, and a
    // `**` glob would walk into it.
    "examples/*/*.md",
    ...PACKAGE_README_GLOBS,
    ...AGENT_INSTRUCTION_GLOBS
];

/**
 * @typedef {object} Snippet
 * @property {string} file      doc path, relative to root
 * @property {number} line      1-based line of the block's first code line
 * @property {string} lang      fence language as written
 * @property {string} code      block body
 * @property {string} id        stable slug used for the scratch filename
 */

/**
 * @param {string} root
 * @param {string[]} [globs]
 * @param {{ includeOptedOut?: boolean }} [opts] `includeOptedOut` also returns
 *   the `no-verify` fences, flagged `optedOut: true`. They are still counted in
 *   `skipped`: opting out of compilation is not opting out of every check, and
 *   a fence that declares a real type's shape is wrong whether it compiles or not.
 * @returns {{ snippets: Array<Snippet & { optedOut?: boolean }>, skipped: number, skippedFences: Array<{ file: string, line: number, lang: string }>, files: number }}
 */
export function extractSnippets(root, globs = DEFAULT_GLOBS, { includeOptedOut = false } = {}) {
    const files = [...new Set(globs.flatMap((g) => globSync(g, { cwd: root })))].sort();
    /** @type {Snippet[]} */
    const snippets = [];
    /** @type {Array<{ file: string, line: number, lang: string }>} */
    const skippedFences = [];
    let skipped = 0;

    for (const file of files) {
        const text = readFileSync(path.join(root, file), "utf8");
        const lines = text.split("\n");
        let inFence = false;
        let fenceIndent = "";
        let fenceChar = "";
        let fenceLen = 0;
        let lang = "";
        let isDiff = false;
        let optedOut = false;
        let bodyStart = 0;
        /** @type {string[]} */
        let body = [];
        let n = 0;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const open = line.match(/^([ \t]*)(`{3,}|~{3,})([A-Za-z0-9+#-]*)(.*)$/);

            if (!inFence) {
                if (!open) continue;
                inFence = true;
                fenceIndent = open[1];
                fenceChar = open[2][0];
                fenceLen = open[2].length;
                lang = (open[3] || "").toLowerCase();
                // A language-tagged diff is compiled as that language, with the
                // diff markers resolved when the fence closes.
                isDiff = lang === "diff";
                if (isDiff) {
                    const tagged = open[4].toLowerCase().match(DIFF_LANG_IN_META);
                    lang = tagged ? tagged[2] : lang;
                }
                const prev = i > 0 ? lines[i - 1] : "";
                optedOut = META_OPT_OUT.test(open[4]) || COMMENT_OPT_OUT.test(prev);
                bodyStart = i + 2; // 1-based line of the first body line
                body = [];
                continue;
            }

            // Closing fence: same char, at least as long, nothing but the fence.
            const close = line.match(/^([ \t]*)(`{3,}|~{3,})[ \t]*$/);
            if (close && close[2][0] === fenceChar && close[2].length >= fenceLen) {
                inFence = false;
                if (CHECKED_LANGS.has(lang)) {
                    if (optedOut) {
                        skipped++;
                        skippedFences.push({ file, line: bodyStart, lang });
                    }
                    if (!optedOut || includeOptedOut) {
                        const dedented = body
                            .map((l) => (fenceIndent && l.startsWith(fenceIndent) ? l.slice(fenceIndent.length) : l));
                        const code = (isDiff ? applyDiff(dedented) : dedented).join("\n");
                        if (code.trim()) {
                            snippets.push({
                                file,
                                line: bodyStart,
                                lang,
                                code,
                                id: `${file.replace(/[^A-Za-z0-9]+/g, "_")}__${++n}`,
                                ...(optedOut ? { optedOut: true } : {})
                            });
                        }
                    }
                }
                continue;
            }
            body.push(line);
        }
    }

    return { snippets, skipped, skippedFences, files: files.length };
}
