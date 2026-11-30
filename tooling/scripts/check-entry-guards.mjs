#!/usr/bin/env node
/**
 * No "am I the entry point" check may compare `import.meta.url` with a path.
 *
 * `import.meta.url` is a file URL: percent-encoded (`My%20Projects`), and
 * `file:///C:/…` on Windows. `process.argv[1]` is a plain path. The driver CLI
 * (`packages/server-postgres/src/cli.ts`) checked
 *
 *     import.meta.url === `file://${argv1Real}`
 *
 * which holds only while the path contains nothing a URL encodes. In a project
 * under a directory with a space in its name, `corabase db push | generate |
 * migrate`, `rebase schema …` and `corabase doctor` printed their banner and
 * exited 0 having run nothing — a CI `corabase db migrate` reported success with
 * nothing applied — and on Windows they never ran at all. The two generators
 * used `import.meta.url.endsWith(process.argv[1])`, the same comparison.
 *
 * So, on any line of a tracked script:
 *  - `import.meta.url` compared with `===`/`!==`/`==`/`!=` must have
 *    `pathToFileURL(` on the same line (URL against URL), or be the argument of
 *    `fileURLToPath(` (path against path);
 *  - `import.meta.url.endsWith(` / `.startsWith(` / `.includes(` /
 *    `.indexOf(` is never right.
 *
 * In package code use `isProcessEntry(import.meta.url)`
 * (`packages/server-postgres/src/process-entry.ts`), which compares real paths.
 *
 *     pnpm check:entry-guards
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const SCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

/** Generated or vendored output: not where a guard is written. */
// The gate's own test quotes the refused guards as fixtures; it runs none of them.
const SKIPPED = [/(^|\/)dist\//, /(^|\/)node_modules\//, /\.d\.ts$/, /^tooling\/scripts\/test\/entry-guards\.test\.mjs$/];

/** Comment lines describe the old guard; they do not run it. */
const COMMENT = /^\s*(\/\/|\*|\/\*)/;

const COMPARED = /import\.meta\.url\s*[!=]==?|[!=]==?\s*import\.meta\.url\b/;
const STRING_MATCHED = /import\.meta\.url\.(endsWith|startsWith|includes|indexOf)\(/;

/**
 * Why `line` compares a module URL with a path, or `undefined` when it does not.
 *
 * @param {string} line
 * @returns {string | undefined}
 */
export function entryGuardProblem(line) {
    if (COMMENT.test(line)) return undefined;
    if (STRING_MATCHED.test(line)) {
        return "matches import.meta.url (a percent-encoded URL) as a string against something else";
    }
    if (!COMPARED.test(line)) return undefined;
    // URL against URL.
    if (line.includes("pathToFileURL(")) return undefined;
    // Path against path: the URL side turned into one.
    if (/fileURLToPath\(\s*import\.meta\.url\s*\)\s*[!=]==?|[!=]==?\s*fileURLToPath\(\s*import\.meta\.url\s*\)/.test(line)) return undefined;
    return "compares import.meta.url (a percent-encoded URL) with something that is not built by pathToFileURL()";
}

/** @param {string} rel a tracked path */
export function isScanned(rel) {
    return SCRIPT_EXTENSIONS.has(path.extname(rel)) && !SKIPPED.some((re) => re.test(rel));
}

function trackedFiles() {
    const out = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
    return out.toString("utf-8").split("\0").filter(Boolean);
}

function main() {
    const offenders = [];
    for (const rel of trackedFiles()) {
        if (!isScanned(rel)) continue;
        const abs = path.join(ROOT, rel);
        if (!fs.existsSync(abs)) continue;
        const text = fs.readFileSync(abs, "utf-8");
        if (!text.includes("import.meta.url")) continue;
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i++) {
            const problem = entryGuardProblem(lines[i]);
            if (problem) offenders.push({ file: rel, line: i + 1, problem, text: lines[i].trim() });
        }
    }

    if (offenders.length > 0) {
        console.error(`✗ ${offenders.length} entry-point check(s) compare a module URL with a path:\n`);
        for (const o of offenders) {
            console.error(`  ${o.file}:${o.line}  ${o.problem}\n    ${o.text}`);
        }
        console.error(
            "\n  import.meta.url is percent-encoded (a space is %20) and file:///C:/… on Windows;" +
            "\n  process.argv[1] is a plain path. Such a check is false in any directory whose name" +
            "\n  a URL encodes, and the script then exits 0 having done nothing." +
            "\n\n  Compare like with like: isProcessEntry(import.meta.url) in package code," +
            "\n  or path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) in a script.\n"
        );
        process.exit(1);
    }

    console.log("✓ no entry-point check compares a module URL with a path");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
