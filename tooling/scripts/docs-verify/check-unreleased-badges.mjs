/**
 * Every unreleased feature the docs describe carries a "Since" badge.
 *
 * The website publishes from `main`. A feature merged this morning is on
 * corabase.dev this afternoon, months before the release that carries it — so a
 * reader on the installed version follows a page for `cora status`, gets
 * "unknown command", and has no way to tell which half of the page applies to
 * them. Four of the six features this check now covers shipped their docs that
 * way, and the only signal was the CHANGELOG they were not reading.
 *
 * The two sources are the CHANGELOG's `## [Unreleased]` section and the English
 * docs, and the check is the diff between them:
 *
 *   1. A **token** is a feature name written in backticks in the bold lead-in
 *      of an `## [Unreleased]` bullet, matching one of {@link SHAPES}: a CLI
 *      command, an environment variable, a `foo.bar()` API, or a hyphenated
 *      check id.
 *   2. A token is **new** when it appears nowhere in a released section. This
 *      is what keeps the check quiet: `excludeFromApi` and `storagePublicRead`
 *      are all over the Unreleased notes, and both have existed for releases —
 *      badging them would be a lie, and having to exempt them by hand would be
 *      a list nobody maintains.
 *   3. Every English docs section that mentions a new token must carry a badge.
 *      "Section" is heading to heading, so a badge on a page's fifth heading
 *      does not vouch for its first.
 *
 * The reverse direction is checked too: a badge naming a version that is
 * already released is stale, and it is the failure mode nobody notices — the
 * feature works, so the reader is only mildly confused rather than blocked.
 *
 * The badge markup is defined once in `website/src/components/starlight/Since.astro`;
 * most docs pages are plain `.md`, which cannot import a component, so they
 * write the same span by hand.
 */
import { DOCUMENTS as COPIED_DOCUMENTS } from "../../../website/scripts/copy_repo_docs.js";
import { readFileSync, writeFileSync, existsSync, globSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CONTENT, LOCALES, carryStamps } from "./check-translation-freshness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "..", "..", "..");

const GREEN = "[0;32m";
const RED = "[0;31m";
const DIM = "[2m";
const NC = "[0m";

/** English docs only — the other locales are generated from these. */
const DOC_GLOBS = [
    "website/src/content/docs/docs/**/*.md",
    "website/src/content/docs/docs/**/*.mdx"
];

/**
 * Pages that are a record of the past rather than a description of the present.
 * The changelog and the upgrade guide talk about unreleased features by
 * definition, and are already dated by their own headings.
 */
const EXCLUDED = [
    "website/src/content/docs/docs/CHANGELOG.md",
    "website/src/content/docs/docs/upgrading.mdx"
];

/**
 * Pages nobody can badge, because nobody writes them.
 *
 * `docs/ui/**` is generated from the components' own props by
 * `website/scripts/`, and every version-to-version guide under `upgrading/`
 * describes the release it is named after. Asking either for a hand-written
 * badge is asking for an edit that the next regeneration deletes.
 */
const EXCLUDED_PREFIXES = [
    "website/src/content/docs/docs/ui/",
    "website/src/content/docs/docs/upgrading/"
];

/**
 * What a feature name looks like. Anything else in a lead-in is prose.
 *
 * These were four narrow shapes — a `rebase …` command, an `ALL_CAPS` env var
 * with an underscore in it, `foo.bar()`, a three-word hyphenated id — and they
 * matched 14 of the 80 bullets under `## [Unreleased]`. The other 66 yielded no
 * token at all, so the gate reported "9 unreleased features", passed, and said
 * nothing about `timezone` on a cron job (documented as current, in no released
 * section) or about a `belongsTo` delete default that the docs already taught.
 * A gate whose input is empty reads exactly like a gate with nothing to say.
 *
 * Now: any backticked identifier. That is a wider net than the feature names,
 * which is the point — the filtering is done by the "absent from every released
 * section" rule below, and what that rule lets through and should not goes on
 * {@link NOT_NEW} with its reason.
 */
const SHAPES = [
    // `timezone`, `belongsTo`, `RESTRICT`, `policy.registered()`, `rls-check`,
    // `admin.browserCallbacks`, `boot/sources.ts`
    /^[A-Za-z_$][\w$]*(?:[.\-/][A-Za-z_$][\w$]*)*(?:\(\))?$/,
    // `cora db branch switch`, `cora db pull --database-url`
    /^(?:cora|corabase|rebase) [a-z][a-z0-9-]*(?:[ ][A-Za-z0-9.\-]+)*$/
];

/**
 * The identifiers an `import { … } from "@corabase/*"` names.
 *
 * {@link SHAPES} reads one backticked span at a time, and an import statement is
 * not an identifier — so `import { z } from "@corabase/server"` yielded no
 * token at all, and the docs page teaching that exact line went unbadged while
 * npm `latest` had no `z` to import. Same for `queue`, for `amendResourceKind`,
 * and for the two `@corabase/common` helpers the Breaking notes tell readers to
 * migrate *to*: every one of them is a bare exported name, which is the shape a
 * docs snippet imports and the shape the released tarball is missing.
 *
 * This reads the whole `## [Unreleased]` section rather than only the bold
 * lead-ins. A lead-in is one sentence naming the change; the import that proves
 * what the change is called is written below it, in the entry's own example. The
 * "absent from every released section" rule still does the filtering, and the
 * specifier has to be a `@corabase/*` one — an `import { z } from "zod"` in a
 * note is a third-party name nobody here releases.
 */
export function importedIdentifiers(text) {
    const names = new Set();
    const IMPORT = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["'](@corabase\/[^"']+)["']/g;
    for (const [, clause] of text.matchAll(IMPORT)) {
        for (const part of clause.split(",")) {
            // `type Foo`, `foo as bar` — the exported name is what npm has to carry.
            const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
            if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
        }
    }
    return names;
}

/**
 * Tokens the "absent from every released section" rule calls new and that are
 * not, as `{ "token": "reason" }`. Each needs a reason, and the reason has to be
 * that the *surface* is old even though this spelling of it never appeared in a
 * release note.
 *
 * A file rather than a literal here because a release has to edit it. Every
 * entry exempts a token under `## [Unreleased]`, and a release moves that whole
 * section under its version, so every entry is dead weight the moment the
 * changelog is stamped. The 0.21.0 cut left `formView` behind as a finding on the
 * next push. {@link pruneNotNew} is what the release runs instead.
 */
const NOT_NEW_FILE = "tooling/scripts/docs-verify/not-new.json";

function readNotNew(root) {
    const file = path.join(root, NOT_NEW_FILE);
    if (!existsSync(file)) return new Map();
    return new Map(Object.entries(JSON.parse(readFileSync(file, "utf8"))));
}

/**
 * Unreleased **behaviour** that no token names, as
 * `{ "<what>": { "entry": "<text of its [Unreleased] entry>", "pattern": "<regex>" } }`.
 *
 * A token is a name, and some changes rename nothing. `cora dev` regenerating
 * the SDK types on every save is one: its entry's only backticked lead-in is the
 * flag it removed, and `generated/sdk` is a path that has shipped for releases.
 * So four pages — the quickstart among them — described the new behaviour as
 * current, and a reader on 0.23 waited for a `generated/` directory that never
 * appeared, with no badge to say why.
 *
 * Each entry is live while its `entry` text is under `## [Unreleased]`: an
 * unbadged section whose prose matches `pattern` (case-insensitive, whitespace
 * collapsed) is a finding. Once a release moves the entry out, the behaviour has
 * shipped and the entry is dead weight — reported, and deleted by
 * {@link pruneNotNew}, which the release runs.
 */
const BEHAVIOURS_FILE = "tooling/scripts/docs-verify/unreleased-behaviours.json";

function readBehaviours(root) {
    const file = path.join(root, BEHAVIOURS_FILE);
    if (!existsSync(file)) return new Map();
    return new Map(Object.entries(JSON.parse(readFileSync(file, "utf8"))));
}

/**
 * Tokens that name two different things, with the page pattern that means the
 * unreleased one.
 *
 * `timezone` is the whole entry for a cron job's IANA zone, and it is also a
 * date property's option and a `DateTimeField` prop, both of which have shipped
 * for releases. A one-word token cannot tell them apart, and the answer is not
 * to drop it — the cron page is the one that was documenting an unreleased
 * option as current. Keep the list this short: an entry is a name the CHANGELOG
 * gave without enough context to be looked up.
 */
const SCOPED = new Map([
    ["timezone", { pattern: /\/backend\/cron-jobs\.md$|\/cli\/cron/, why: "a cron job's IANA zone; a date property's `timezone` is older" }]
]);

/**
 * `### ` headings whose bullets describe a change to something that already
 * shipped.
 *
 * The "new means absent from every released section" rule is right for an
 * addition and backwards for a breaking change: `RESTRICT` is quoted in a 0.15
 * note about dropping a schema, so the rule filed the `belongsTo` delete default
 * as old and skipped the page teaching the *previous* default as current. Under
 * a Breaking heading the token being old is the whole point of the entry.
 */
const CHANGES_AN_OLD_SURFACE = new Set(["Breaking", "Changed", "Removed"]);

/**
 * Features that are unreleased but whose CHANGELOG entry names them only in
 * prose, so no token can be extracted. Keep this short: an entry here is a
 * feature whose release note does not say what it is called.
 */
const EXTRA_TOKENS = new Map([
    ["CORABASE_ADMIN_EMAIL", "\"A fresh deployment gave admin to whoever registered first\""],
    ["CORABASE_ADMIN_PASSWORD", "same entry"],
    ["DISABLE_SELF_REGISTRATION", "same entry"]
]);

/**
 * The version a badge should name: the next minor after what is published.
 *
 * This message used to hardcode `0.18`, which was the release being prepared
 * the day it was written. Every reader since has been told to write a badge two
 * releases stale — a wrong number is worse than none here, because the badge's
 * whole job is to tell someone whether the feature is in the version they have.
 */
function nextVersion() {
    try {
        const pkg = JSON.parse(readFileSync(path.join(DEFAULT_ROOT, "packages/server/package.json"), "utf8"));
        const [major, minor] = String(pkg.version).split(".");
        return `${major}.${Number(minor) + 1}`;
    } catch {
        return "the next release";
    }
}

const BADGE = /<span[^>]*class="since-badge"[^>]*data-since="([^"]+)"|<Since\s[^>]*v=["']([^"']+)["']/g;

/** `## [Unreleased]` body, and everything below it. */
function splitChangelog(text) {
    const start = text.indexOf("## [Unreleased]");
    if (start === -1) return null;
    const next = text.indexOf("\n## [", start + 1);
    return next === -1
        ? { unreleased: text.slice(start), released: "" }
        : { unreleased: text.slice(start, next), released: text.slice(next) };
}

/** The released versions, newest first — used to date a badge. */
function releasedVersions(released) {
    return [...released.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map(m => m[1]);
}

/** Whether a badge's version (`0.21`, or `0.21.0`) is one of `versions`. */
function isReleased(version, versions) {
    return versions.some(v => v === version || v.startsWith(`${version}.`));
}

/** The English pages this check reads, and so the pages whose badges it judges. */
function badgedPages(root) {
    return [...new Set(DOC_GLOBS.flatMap(g => globSync(g, { cwd: root })))]
        .filter(f => !EXCLUDED.includes(f))
        .filter(f => !EXCLUDED_PREFIXES.some(p => f.startsWith(p)))
        .sort();
}

/**
 * The spelling a token had before Corabase became Corabase (0.39): the CLI was
 * `rebase` (now `cora`), env vars `REBASE_*`, packages `@rebasepro/*`, the manifest
 * `rebase.json`. A released section quotes the old spelling of a surface the
 * rename only re-spelled, and that surface is not new — the old names keep
 * working as aliases.
 */
export function legacySpelling(token) {
    return token
        .replace(/@corabase\//g, "@rebasepro/")
        .replace(/\bCORABASE_/g, "REBASE_")
        .replace(/\bcorabase\.json\b/g, "rebase.json")
        .replace(/\bcorabase-mcp\b/g, "rebase-mcp")
        .replace(/(^|[^\w@/.-])(?:cora|corabase)(?=\s|$)/g, "$1rebase")
        .replace(/Corabase/g, "Rebase")
        .replace(/\bcorabase(?=[A-Z])/g, "rebase");
}

export function checkUnreleasedBadges(root = DEFAULT_ROOT) {
    const findings = [];
    const changelogPath = path.join(root, "CHANGELOG.md");
    if (!existsSync(changelogPath)) return { findings, tokens: [], scanned: 0, deadNotNew: [], deadBehaviours: [] };

    const split = splitChangelog(readFileSync(changelogPath, "utf8"));
    if (!split) return { findings, tokens: [], scanned: 0, deadNotNew: [], deadBehaviours: [] };
    const { unreleased, released } = split;
    const NOT_NEW = readNotNew(root);

    // ── 1 + 2: the tokens that are new ────────────────────────────────────
    const tokens = new Set();
    let heading = "";
    const suppressed = new Set();
    for (const bullet of unreleased.matchAll(/^(?:### ([^\n]+))|^- \*\*(.+?)\*\*/gms)) {
        // The regex alternates between the `### ` headings and the bullets, in
        // document order, so the last heading seen is the bullet's own.
        if (bullet[1] !== undefined) { heading = bullet[1].trim(); continue; }
        const changesAnOldSurface = CHANGES_AN_OLD_SURFACE.has(heading);
        for (const [, token] of bullet[2].matchAll(/`([^`\n]+)`/g)) {
            const t = token.trim();
            if (!SHAPES.some(shape => shape.test(t))) continue;
            if (!changesAnOldSurface && (released.includes(`\`${t}\``) || released.includes(`\`${legacySpelling(t)}\``))) continue; // shipped already
            if (NOT_NEW.has(t)) { suppressed.add(t); continue; }
            tokens.add(t);
        }
    }
    for (const t of EXTRA_TOKENS.keys()) {
        if (!released.includes(`\`${t}\``) && !released.includes(`\`${legacySpelling(t)}\``)) tokens.add(t);
    }

    // Names an Unreleased entry imports from `@corabase/*`. Old when a released
    // note imported the same name from the same scope — and *only* then. The
    // backticked-in-a-released-section rule the lead-in tokens use is wrong
    // here: a released note lists `cache`, `queue` or `search` as kinds someone
    // might register one day, which is not evidence that `queue` was ever an
    // export, and it filtered out the export the docs teach today.
    const releasedImports = importedIdentifiers(released);
    /** The subset of {@link tokens} that came from an import, matched differently below. */
    const imported = new Set();
    for (const name of importedIdentifiers(unreleased)) {
        if (releasedImports.has(name) || releasedImports.has(legacySpelling(name))) continue;
        if (NOT_NEW.has(name)) { suppressed.add(name); continue; }
        tokens.add(name);
        imported.add(name);
    }

    // A `NOT_NEW` entry nothing suppressed this run is dead weight, and a dead
    // exemption is how a real finding gets silently absorbed later. Usage
    // rather than "a released section quotes it": under a Breaking heading a
    // released quote no longer filters the token, so that test would call a
    // live exemption dead.
    const deadNotNew = [];
    for (const [t, why] of NOT_NEW) {
        if (!suppressed.has(t)) {
            deadNotNew.push(t);
            findings.push({
                file: NOT_NEW_FILE,
                line: 0,
                message:
                    `NOT_NEW exempts \`${t}\` (${why}) and nothing under ## [Unreleased] ` +
                    "produces that token any more. Delete the entry."
            });
        }
    }

    /** Live unreleased behaviours, as `[what, pattern]`. */
    const behaviours = [];
    const deadBehaviours = [];
    for (const [what, { entry, pattern }] of readBehaviours(root)) {
        if (unreleased.replace(/\s+/g, " ").includes(entry.replace(/\s+/g, " "))) {
            behaviours.push([what, new RegExp(pattern, "i")]);
            continue;
        }
        deadBehaviours.push(what);
        findings.push({
            file: BEHAVIOURS_FILE,
            line: 0,
            message:
                `"${what}" names an entry that is no longer under ## [Unreleased], so the behaviour ` +
                "has shipped. Delete the entry."
        });
    }

    // ── 3: every section mentioning one of them carries a badge ───────────
    const versions = releasedVersions(released);
    const files = badgedPages(root);

    for (const file of files) {
        const text = readFileSync(path.join(root, file), "utf8");
        const lines = text.split("\n");

        // A badge whose words are the head of its sentence. The release takes
        // the badge out, and the sentence with it loses its first words.
        for (const { line, version, sentence } of sentenceCarryingBadges(text)) {
            findings.push({
                file,
                line,
                message:
                    `the "Since ${version}" badge is the start of its sentence ("Since ${version} ${sentence}…"), ` +
                    "and the release removes the badge, leaving the sentence without its first words. " +
                    "Write the sentence so it reads on its own (\"On <the version before>, …\") and keep the badge beside it."
            });
        }

        // Section boundaries: every heading starts one. Frontmatter and fenced
        // code are skipped so a `#` in a shell comment does not split a page.
        /** @type {Array<{ start: number, end: number }>} */
        const sections = [];
        let sectionStart = 0;
        let inFence = false;
        let inFrontmatter = lines[0] === "---";
        /** Which lines are inside a code fence, so a reference block can be read on its own. */
        const isCode = new Array(lines.length).fill(false);
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (inFrontmatter) {
                if (i > 0 && line === "---") { inFrontmatter = false; sectionStart = i + 1; }
                continue;
            }
            if (/^\s*(?:`{3,}|~{3,})/.test(line)) { inFence = !inFence; continue; }
            if (inFence) { isCode[i] = true; continue; }
            if (/^#{1,6}\s/.test(line)) {
                if (i > sectionStart) sections.push({ start: sectionStart, end: i });
                sectionStart = i;
            }
        }
        sections.push({ start: sectionStart, end: lines.length });

        for (const { start, end } of sections) {
            const body = lines.slice(start, end).join("\n");
            const fenced = lines.slice(start, end).filter((_, i) => isCode[start + i]).join("\n");
            const badged = [...body.matchAll(BADGE)].map(m => m[1] || m[2]);

            // A badge *inside* a heading joins the heading's text, so
            // `## First User Bootstrap` becomes `#first-user-bootstrap-since-018`
            // and every link written against the old anchor 404s in silence.
            // The badge goes on the line under the heading instead.
            if (/^#{1,6}\s/.test(lines[start] || "") && BADGE.test(lines[start])) {
                BADGE.lastIndex = 0;
                findings.push({
                    file,
                    line: start + 1,
                    message:
                        "badge is inside the heading, which rewrites the heading's anchor — " +
                        "put it on the line below instead."
                });
            }
            BADGE.lastIndex = 0;

            for (const version of badged) {
                // A badge for something already out is worse than none: the
                // reader trusts it and skips a feature they have.
                if (isReleased(version, versions)) {
                    findings.push({
                        file,
                        line: start + 1,
                        message: `badge says "Since ${version}", which is already released — drop it.`
                    });
                }
            }
            if (badged.length) continue;

            const prose = lines.slice(start, end).filter((_, i) => !isCode[start + i]).join(" ").replace(/\s+/g, " ");
            const behaviour = behaviours.find(([, pattern]) => pattern.test(prose));
            if (behaviour) {
                const heading = lines[start]?.trim().replace(/^#+\s*/, "") || "(page intro)";
                findings.push({
                    file,
                    line: start + 1,
                    message:
                        `"${heading}" describes ${behaviour[0]}, which is only in ## [Unreleased] — ` +
                        `add <span class="since-badge" data-since="${nextVersion()}">Since ${nextVersion()}</span> ` +
                        "beside the sentence, and say what the released version does instead."
                });
                continue;
            }

            for (const token of tokens) {
                const scope = SCOPED.get(token);
                if (scope && !scope.pattern.test(`/${file}`)) continue;
                const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const inFencedCode = imported.has(token)
                    // An imported name is short and often an ordinary English
                    // word: `queue` is "the job queue" in four pages of prose
                    // that happen to sit in a fence, and `z` is the `z` of
                    // `/^[a-z]+$/`. So an import token counts in a fence only
                    // where it is used as the export it is — imported by name,
                    // or called.
                    ? importedIdentifiers(fenced).has(token)
                        || new RegExp(`(^|[^\\w$.])${escaped}\\s*[<(]`).test(fenced)
                    // A reference page documents an option by putting it in
                    // an interface fence, not in backticked prose:
                    // `cron-jobs.md` names `timezone` exactly once, on the
                    // `timezone?: string;` line of `CronJobDefinition`. A
                    // token seen only there is still a section teaching it.
                    // A command is a whole word too: `cora cloud access` is
                    // not `cora cloud access-token`.
                    : new RegExp(`(^|[^\\w$.])${escaped}${token.includes(" ") ? "(?![\\w-])" : "\\b"}`).test(fenced);
                const mentioned = token.includes("(")
                    ? body.includes(`\`${token}\``)
                    : new RegExp(`\`${escaped}\``).test(body) || inFencedCode;
                if (!mentioned) continue;
                const heading = lines[start]?.trim().replace(/^#+\s*/, "") || "(page intro)";
                findings.push({
                    file,
                    line: start + 1,
                    message:
                        `"${heading}" describes \`${token}\`, which is only in ## [Unreleased] — ` +
                        `add <span class="since-badge" data-since="${nextVersion()}">Since ${nextVersion()}</span> `
                        + "on the line BELOW the heading — inside it, the badge rewrites the anchor."
                });
                break; // one finding per section is enough to act on
            }
        }
    }

    return { findings, tokens: [...tokens].sort(), scanned: files.length, deadNotNew, deadBehaviours };
}

/** A whole badge element: the hand-written span `.md` pages use, or `<Since v="…" />`. */
const BADGE_ELEMENT = /<span\b[^>]*\bclass="since-badge"[^>]*>[^<]*<\/span>|<Since\b[^>]*\/>/g;

/** The version a badge element names. */
function badgeVersion(el) {
    return el.match(/data-since="([^"]+)"|\bv=["']([^"']+)["']/)?.slice(1).find(Boolean);
}

/** The words a badge shows: the span's text, or what `<Since v="…" />` renders. */
function badgeWords(el) {
    const text = el.match(/>([^<]*)</)?.[1]?.trim();
    return text || `Since ${badgeVersion(el)}`;
}

/**
 * Whether the badge at `[start, end)` of `lines[i]` is the head of its own
 * sentence: the sentence starts at the badge, and goes on in lowercase.
 *
 * Written `<badge> for the SDK types: on 0.23, …`, the page reads "Since 0.24
 * for the SDK types: on 0.23, …" — the badge's words are the sentence's
 * subject. Take the badge out and what is left starts mid-sentence. The 0.24.0
 * cut did exactly that on ten pages ("above the list it reports…", "for
 * reading every file, stopping on a broken one, …"), because a badge's words
 * were never part of what removing it considered.
 *
 * "Starts a sentence" means: the text before the badge on its line ends a
 * sentence, or there is none and the line opens a paragraph, follows a
 * heading, or follows a line that ends a sentence. Anything else — `and <badge>
 * the database fills it`, a table cell, a list item after a dash — is a badge
 * in the middle of a sentence that reads the same without it.
 *
 * @param {string[]} lines the page
 * @param {number} i the badge's line
 * @param {string} before the line's text before the badge
 * @param {string} after the line's text after the badge
 */
export function carriesItsSentence(lines, i, before, after) {
    if (!/^\s*\p{Ll}/u.test(after)) return false;
    const ENDS_A_SENTENCE = /[.!?]["'”’)*_]*$/;
    const lead = before.trim();
    if (lead) return ENDS_A_SENTENCE.test(lead);
    const previous = (lines[i - 1] ?? "").trim();
    return previous === "" || previous === "---" || /^#{1,6}\s/.test(previous) || ENDS_A_SENTENCE.test(previous);
}

/**
 * Every badge in `text`, outside fenced code, that heads its own sentence (see
 * {@link carriesItsSentence}), as `{ line, version, sentence }`.
 */
export function sentenceCarryingBadges(text) {
    const lines = text.split("\n");
    const found = [];
    let inFence = false;
    let inFrontmatter = lines[0] === "---";
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (inFrontmatter) {
            if (i > 0 && line === "---") inFrontmatter = false;
            continue;
        }
        if (/^\s*(?:`{3,}|~{3,})/.test(line)) { inFence = !inFence; continue; }
        if (inFence) continue;
        for (const match of line.matchAll(BADGE_ELEMENT)) {
            const before = line.slice(0, match.index);
            const after = line.slice(match.index + match[0].length);
            if (!carriesItsSentence(lines, i, before, after)) continue;
            found.push({ line: i + 1, version: badgeVersion(match[0]), sentence: after.trim().slice(0, 60) });
        }
    }
    return found;
}

/**
 * `text` without the badges whose version `released` accepts, and how many of
 * each it took out (`"badge 0.21" → 2`).
 *
 * A badge goes with one space beside it, so `machine. <span…>Since 0.21</span>
 * \`db connect\`` reads `machine. \`db connect\``. A badge on a line of its
 * own goes with the line, and with one of the blank lines around it when it sat
 * between two, so the heading above it keeps the spacing it had. Fenced code is
 * left alone: a badge there is an example of the markup, not a claim.
 *
 * A badge that heads its own sentence ({@link carriesItsSentence}) is not taken
 * out: its words are, as plain text, so "Since 0.21 for the SDK types: on 0.20,
 * …" still reads as a sentence, and is still true, once 0.21 is out. Those are
 * counted as `"text 0.21"`. `verify:docs` refuses such a badge on an English
 * page before the release, so this is the fallback, not the plan.
 */
export function removeBadges(text, released) {
    const lines = text.split("\n");
    const out = [];
    const removed = new Map();
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*(?:`{3,}|~{3,})/.test(line)) inFence = !inFence;
        let next = line;
        if (!inFence) {
            for (const el of line.match(BADGE_ELEMENT) ?? []) {
                const version = badgeVersion(el);
                if (!version || !released(version)) continue;
                const at = next.indexOf(el);
                if (carriesItsSentence(lines, i, next.slice(0, at), next.slice(at + el.length))) {
                    next = next.replace(el, badgeWords(el));
                    removed.set(`text ${version}`, (removed.get(`text ${version}`) ?? 0) + 1);
                    continue;
                }
                // A badge set off by punctuation takes it along: `(badge, [details])`
                // left `(, [details])`, `(badge; on 0.24 …)` left `(; on 0.24 …)`,
                // and `(badge)` an empty pair of brackets.
                const opener = [", ", "; ", ": "].find(mark => next.includes(`(${el}${mark}`));
                next = opener ? next.replace(`(${el}${opener}`, "(")
                    : next.includes(`, ${el})`) ? next.replace(`, ${el})`, ")")
                        : next.includes(` (${el})`) ? next.replace(` (${el})`, "")
                            : next.includes(`${el} `) ? next.replace(`${el} `, "")
                                : next.includes(` ${el}`) ? next.replace(` ${el}`, "")
                                    : next.replace(el, "");
                removed.set(`badge ${version}`, (removed.get(`badge ${version}`) ?? 0) + 1);
            }
        }
        if (next === line) { out.push(line); continue; }
        if (next.trim() === "") {
            if (out.at(-1)?.trim() === "" && lines[i + 1]?.trim() === "") i++;
            continue;
        }
        out.push(next);
    }
    return { text: out.join("\n"), removed };
}

/**
 * Drop every badge that names a released version: the edit a release makes true
 * the moment it stamps the changelog.
 *
 * Before the cut the check above demands "Since 0.21" on every section teaching a
 * 0.21 feature; after it, it forbids the same badge. So the tree before the bump
 * and the tree after it cannot both pass by hand, and 0.21.0 committed five
 * stale badges (thirty spans, across six locales) that the next push failed on.
 * The release runs this instead, over the English pages this check reads and
 * their translations. Translations that lose the same badges keep their
 * freshness stamp; see `carryStamps`.
 *
 * A badge that heads its own sentence keeps its words as plain text instead
 * (see {@link removeBadges}); `asText` counts those.
 *
 * @returns {{ dropped: {file: string, count: number, asText: number}[], restamped: string[], leftStale: string[] }}
 */
export function dropReleasedBadges(root = DEFAULT_ROOT) {
    const changelogPath = path.join(root, "CHANGELOG.md");
    const split = existsSync(changelogPath) ? splitChangelog(readFileSync(changelogPath, "utf8")) : null;
    if (!split) return { dropped: [], restamped: [], leftStale: [] };
    const versions = releasedVersions(split.released);

    const english = `${CONTENT}/docs/`;
    const files = badgedPages(root)
        .flatMap(rel => [rel, ...LOCALES.map(locale => `${CONTENT}/${locale}/docs/${rel.slice(english.length)}`)])
        .filter(rel => existsSync(path.join(root, rel)));

    /** @type {Map<string, {before: string, after: string, swaps: Map<string, number>}>} */
    const edits = new Map();
    const dropped = [];
    for (const rel of files) {
        const before = readFileSync(path.join(root, rel), "utf8");
        const { text: after, removed } = removeBadges(before, version => isReleased(version, versions));
        if (after === before) continue;
        writeFileSync(path.join(root, rel), after);
        edits.set(rel, { before,
after,
swaps: removed });
        const counted = (kind) => [...removed].filter(([what]) => what.startsWith(`${kind} `)).reduce((a, [, n]) => a + n, 0);
        dropped.push({ file: rel,
count: counted("badge"),
asText: counted("text") });
    }

    // A page `website/scripts/copy_repo_docs.js` writes from a repository file
    // (`docs/compatibility.md`, `docs/troubleshooting.md`): the same drop on its
    // source, or the release's own `generate-all` copies the badges back over
    // the edited page — and every translation stamped from the edited page
    // then reads as stale.
    const scriptsDir = path.join(root, "website", "scripts");
    for (const doc of COPIED_DOCUMENTS) {
        const dest = path.relative(root, path.resolve(scriptsDir, doc.dest)).split(path.sep).join("/");
        if (!edits.has(dest)) continue;
        const source = path.resolve(scriptsDir, doc.source);
        if (!existsSync(source)) continue;
        const before = readFileSync(source, "utf8");
        const { text: after } = removeBadges(before, version => isReleased(version, versions));
        if (after !== before) writeFileSync(source, after);
    }

    return { dropped,
...carryStamps(root, edits) };
}

/**
 * Delete every `NOT_NEW` entry that exempts nothing under `## [Unreleased]` —
 * after a cut, all of them. The same finding the check reports, acted on.
 *
 * @returns {{ pruned: string[] }}
 */
export function pruneNotNew(root = DEFAULT_ROOT) {
    const { deadNotNew, deadBehaviours } = checkUnreleasedBadges(root);
    if (deadNotNew.length) {
        const kept = [...readNotNew(root)].filter(([token]) => !deadNotNew.includes(token));
        writeFileSync(path.join(root, NOT_NEW_FILE), `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
    }
    // The behaviours a release shipped go the same way, for the same reason.
    if (deadBehaviours.length) {
        const kept = [...readBehaviours(root)].filter(([what]) => !deadBehaviours.includes(what));
        writeFileSync(path.join(root, BEHAVIOURS_FILE), `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
    }
    return { pruned: [...deadNotNew, ...deadBehaviours] };
}

// `verify:docs` runs this as one stage of many; running the file on its own is
// how you check a single edit without waiting for the other twenty.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { findings, tokens, scanned } = checkUnreleasedBadges();
    console.log(
        `${DIM}${tokens.length} unreleased feature name(s) across ${scanned} English docs page(s)`
        + (tokens.length ? `: ${tokens.join(", ")}` : "") + `.${NC}`
    );
    if (!findings.length) {
        console.log(`${GREEN}✓ Every page describing an unreleased feature says so.${NC}`);
        process.exit(0);
    }
    console.error(`${RED}✗ ${findings.length} section(s) a reader on the released version cannot use:${NC}\n`);
    for (const f of findings) {
        console.error(`  ${RED}${f.file}:${f.line}${NC}`);
        console.error(`      ${DIM}${f.message}${NC}`);
    }
    process.exit(1);
}
