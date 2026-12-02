/**
 * `cora upgrade`'s rename of the files Corabase keeps in a project from their
 * legacy names: `.rebase/` to `.corabase/`, `rebase.resources.json` to
 * `corabase.resources.json`, the `.rebase-dev-*` files, `.rebaseignore`, and
 * the `.gitignore` lines and script references that name them.
 *
 * Idempotent and never destructive: a legacy file whose new name is free is
 * moved; one whose new name is taken is left where it is and reported (a
 * directory has the entries the new one lacks moved into it, and the rest
 * reported); and the state directory is not touched while a process recorded
 * in it — `cora dev`, its backend, the development database — is running.
 */

import fs from "fs";
import path from "path";
import { PROJECT_FILES, type ProjectFileKind } from "./utils/project-files";

/** What happened to one legacy name. */
export interface ProjectFileRename {
    /** The legacy name, relative to the project root. */
    from: string;
    /** The current name, relative to the project root. */
    to: string;
    /**
     * - `moved`: the legacy file or directory now has the current name.
     * - `merged`: the current directory existed; the legacy entries it lacked were moved into it.
     * - `both`: the current name exists and the legacy one was left (see `kept`).
     * - `busy`: a process recorded in the legacy state directory is running; nothing was moved.
     */
    status: "moved" | "merged" | "both" | "busy";
    /** For `merged` and `both` on a directory: the legacy entries left behind because the new directory has them. */
    kept?: string[];
}

/**
 * What a state directory holds that is regenerated from scratch on its next
 * use: the SQL `db push` renders, the bundle build's tsconfig and lock. When
 * both directories hold one, the legacy copy is deleted rather than reported.
 */
const REGENERATED_STATE = new Set(["sql", "tsconfig.bundle.json", "bundle-build.lock"]);

/** The order the kinds are renamed and reported in. */
const KINDS: readonly ProjectFileKind[] = ["stateDir", "resourceGraph", "devUrl", "devPort", "devSecrets", "contextIgnore"];

function isAlive(pid: unknown): boolean {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error instanceof Error && "code" in error && error.code === "EPERM";
    }
}

/** Whether a process named by a record in `dir` (the dev run, the backend, the development database) is running. */
function stateDirInUse(dir: string): boolean {
    return ["dev.json", "state.json", "pglite.json"].some(name => {
        try {
            const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, name), "utf-8"));
            return typeof parsed === "object" && parsed !== null && "pid" in parsed && isAlive(parsed.pid);
        } catch {
            return false;
        }
    });
}

/**
 * Rename every legacy project file in `projectRoot` to its current name.
 * Returns one entry per legacy name found; nothing for a project that has none.
 * Under `dryRun`, reports what a real run would do and changes nothing.
 */
export function renameLegacyProjectFiles(projectRoot: string, dryRun = false): ProjectFileRename[] {
    const results: ProjectFileRename[] = [];
    for (const kind of KINDS) {
        const { name, legacyName } = PROJECT_FILES[kind];
        const legacy = path.join(projectRoot, legacyName);
        const current = path.join(projectRoot, name);
        if (!fs.existsSync(legacy)) continue;
        const entry = { from: legacyName, to: name };

        if (kind === "stateDir" && stateDirInUse(legacy)) {
            results.push({ ...entry, status: "busy" });
            continue;
        }
        if (!fs.existsSync(current)) {
            if (!dryRun) fs.renameSync(legacy, current);
            results.push({ ...entry, status: "moved" });
            continue;
        }
        if (kind !== "stateDir" || !fs.statSync(current).isDirectory() || !fs.statSync(legacy).isDirectory()) {
            results.push({ ...entry, status: "both" });
            continue;
        }

        // Both directories: what the new one lacks moves in; what both have stays.
        const kept: string[] = [];
        let movedAny = false;
        for (const child of fs.readdirSync(legacy).sort()) {
            if (fs.existsSync(path.join(current, child))) {
                if (REGENERATED_STATE.has(child)) {
                    if (!dryRun) fs.rmSync(path.join(legacy, child), { recursive: true, force: true });
                    movedAny = true;
                } else {
                    kept.push(child);
                }
                continue;
            }
            if (!dryRun) fs.renameSync(path.join(legacy, child), path.join(current, child));
            movedAny = true;
        }
        if (kept.length === 0) {
            if (!dryRun) fs.rmSync(legacy, { recursive: true, force: true });
            results.push({ ...entry, status: "merged" });
        } else {
            results.push({ ...entry, status: movedAny ? "merged" : "both", kept });
        }
    }
    return results;
}

/** A `.gitignore` line that names `name`: optionally anchored with `/`, optionally ending in `/`. */
function namesEntry(line: string, name: string): boolean {
    return line.trim().replace(/^\//, "").replace(/\/$/, "") === name;
}

/**
 * Rewrite the project's `.gitignore` lines for the legacy names to the
 * current ones. A legacy name still present on disk (left by
 * {@link renameLegacyProjectFiles} as `both` or `busy`) keeps its line, with
 * the current name added beside it, so neither is ever committed by
 * accident. Returns whether the file changed (or would, under `dryRun`).
 */
export function rewriteGitignoreForProjectFiles(projectRoot: string, dryRun = false): boolean {
    const file = path.join(projectRoot, ".gitignore");
    let text: string;
    try {
        text = fs.readFileSync(file, "utf-8");
    } catch {
        return false;
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    let lines = text.split(/\r?\n/);
    for (const kind of KINDS) {
        const { name, legacyName } = PROJECT_FILES[kind];
        const index = lines.findIndex(line => namesEntry(line, legacyName));
        if (index === -1) continue;
        const hasCurrent = lines.some(line => namesEntry(line, name));
        const replacement = lines[index].replace(legacyName, name);
        if (fs.existsSync(path.join(projectRoot, legacyName))) {
            if (!hasCurrent) lines = [...lines.slice(0, index + 1), replacement, ...lines.slice(index + 1)];
        } else if (hasCurrent) {
            lines = lines.filter((_line, i) => i !== index);
        } else {
            lines[index] = replacement;
        }
    }
    const next = lines.join(eol);
    if (next === text) return false;
    if (!dryRun) fs.writeFileSync(file, next);
    return true;
}

/**
 * A legacy project-file name as a string literal in source: `".rebase-dev-url"`,
 * `".rebase"` or `".rebase/state.json"` as a path, `"rebase.resources.json"`.
 * The quote is kept; only the name changes.
 */
const LEGACY_FILE_LITERAL = /(["'`])(\.rebase(?:-dev-url|-dev-port|-dev-secrets\.json)?|rebase\.resources\.json)(?=["'`/])/g;

const CURRENT_FOR_LEGACY: Record<string, string> = Object.fromEntries(
    KINDS.map(kind => [PROJECT_FILES[kind].legacyName, PROJECT_FILES[kind].name])
);

/** The current spelling of `text`'s legacy project-file literals: what {@link LEGACY_FILE_LITERAL} matches, renamed. */
export function renameProjectFileLiterals(text: string): string {
    return text.replace(LEGACY_FILE_LITERAL, (_match, quote: string, legacy: string) => `${quote}${CURRENT_FOR_LEGACY[legacy] ?? legacy}`);
}
