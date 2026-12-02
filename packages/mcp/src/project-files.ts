/**
 * Where the MCP server finds the files Corabase keeps in a project
 * (`.corabase/state.json`, `.corabase/cloud.json`) and in the home directory
 * (`~/.corabase/projects.json`).
 *
 * The same rule as `@corabase/common`'s `chooseRenamedPath`, which the CLI and
 * the server use: the current name wins whenever it exists; only when it does
 * not and the legacy `.rebase` name does is the legacy path read. This package
 * does not depend on `@corabase/common`, so it keeps its own copy, held to
 * the shared one by a test.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync, constants as fsConstants } from "node:fs";
import { dirname, join } from "node:path";

/** A name Corabase writes, and the name older releases wrote, which is still read. */
export interface RenamedFileName {
    readonly name: string;
    readonly legacyName: string;
}

/** The per-checkout state directory. */
export const PROJECT_STATE_DIR: RenamedFileName = { name: ".corabase", legacyName: ".rebase" };

/** The per-user directory in the home directory. */
export const USER_CONFIG_DIR: RenamedFileName = { name: ".corabase", legacyName: ".rebase" };

/** What {@link chooseRenamedPath} needs from the file system. */
export interface PathProbe {
    exists(path: string): boolean;
    join(...segments: string[]): string;
}

/** Which of the two names a path was found under. */
export interface ChosenRenamedPath {
    readonly path: string;
    readonly currentPath: string;
    readonly legacyPath: string;
    readonly found: "current" | "legacy" | "none";
    readonly both: boolean;
}

/** `inner` under `base/<name>`, else an existing `base/<legacyName>`, else the current path. */
export function chooseRenamedPath(base: string, names: RenamedFileName, inner: readonly string[], probe: PathProbe): ChosenRenamedPath {
    const currentPath = probe.join(base, names.name, ...inner);
    const legacyPath = probe.join(base, names.legacyName, ...inner);
    if (probe.exists(currentPath)) {
        return { path: currentPath, currentPath, legacyPath, found: "current", both: probe.exists(legacyPath) };
    }
    if (probe.exists(legacyPath)) {
        return { path: legacyPath, currentPath, legacyPath, found: "legacy", both: false };
    }
    return { path: currentPath, currentPath, legacyPath, found: "none", both: false };
}

const nodeProbe: PathProbe = { exists: candidate => existsSync(candidate), join: (...segments) => join(...segments) };

const warned = new Set<string>();

/** One stderr line per process per key; stdout is the MCP transport. */
function warnOnce(key: string, message: string): void {
    if (warned.has(key)) return;
    warned.add(key);
    process.stderr.write(`[corabase-mcp] ${message}\n`);
}

/** `<root>/.corabase/<inner>`, else an existing `<root>/.rebase/<inner>` (said once). */
export function projectStatePath(projectRoot: string, ...inner: string[]): string {
    const chosen = chooseRenamedPath(projectRoot, PROJECT_STATE_DIR, inner, nodeProbe);
    if (chosen.found === "legacy") {
        warnOnce("stateDir", `.rebase/ is the old name of .corabase/; reading ${chosen.legacyPath}. Run \`cora upgrade\` in the project to rename it.`);
    }
    return chosen.path;
}

/**
 * Both state-directory paths that exist, the most recently written first: for
 * the dev server's `state.json`, which a backend from an older release still
 * writes under the legacy name.
 */
export function existingProjectStatePaths(projectRoot: string, ...inner: string[]): string[] {
    const candidates = [join(projectRoot, PROJECT_STATE_DIR.name, ...inner), join(projectRoot, PROJECT_STATE_DIR.legacyName, ...inner)];
    return candidates
        .flatMap(file => {
            try {
                return [{ file, mtime: statSync(file).mtimeMs }];
            } catch {
                return [];
            }
        })
        .sort((a, b) => b.mtime - a.mtime)
        .map(entry => entry.file);
}

/**
 * `<home>/.corabase/<inner>`, the per-user file to read and write. When only
 * `<home>/.rebase/<inner>` exists it is copied to the new place first (said
 * once), the old copy left for older releases; if the copy fails, the old
 * file is read where it is.
 */
export function userConfigPath(home: string, ...inner: string[]): string {
    const chosen = chooseRenamedPath(home, USER_CONFIG_DIR, inner, nodeProbe);
    if (chosen.found !== "legacy") return chosen.currentPath;
    try {
        mkdirSync(dirname(chosen.currentPath), { recursive: true, mode: 0o700 });
        copyFileSync(chosen.legacyPath, chosen.currentPath, fsConstants.COPYFILE_EXCL);
        chmodSync(chosen.currentPath, statSync(chosen.legacyPath).mode & 0o777);
        warnOnce("userConfigDir", `~/.rebase/ is the old name of ~/.corabase/; copied ${chosen.legacyPath} to ${chosen.currentPath}.`);
        return chosen.currentPath;
    } catch {
        warnOnce("userConfigDir", `~/.rebase/ is the old name of ~/.corabase/; reading ${chosen.legacyPath}.`);
        return chosen.legacyPath;
    }
}

/** `<home>/.corabase`. */
export function userConfigDir(home: string): string {
    return join(home, USER_CONFIG_DIR.name);
}
