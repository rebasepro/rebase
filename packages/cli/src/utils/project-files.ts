/**
 * Where the CLI finds and writes the files it keeps in a project
 * (`.corabase/`, `corabase.resources.json`, `.corabase-dev-*`,
 * `.corabaseignore`) and in the home directory (`~/.corabase/`).
 *
 * The rule is `@corabase/common`'s, shared with the server: read the current
 * name, else the legacy (`.rebase`) name with one warning per process, and
 * write the current name. These bind it to the real file system.
 */

import fs from "fs";
import os from "os";
import path from "path";
import {
    chooseRenamedPath,
    warnDeprecated,
    PROJECT_FILES,
    projectPathCandidates,
    resolveProjectPath,
    resolveUserConfigPath,
    USER_CONFIG_DIR,
    type PathProbe,
    type ProjectFileKind
} from "@corabase/common";

export { PROJECT_FILES, USER_CONFIG_DIR, type ProjectFileKind };

const nodeProbe: PathProbe = { exists: candidate => fs.existsSync(candidate), join: (...segments) => path.join(...segments) };

/** The state directory's name, `.corabase`. */
export const PROJECT_STATE_DIR = PROJECT_FILES.stateDir.name;

/** The path to read (or use in place) for a project file of `kind`: the current name, else an existing legacy one. */
export function projectPath(projectRoot: string, kind: ProjectFileKind, ...inner: string[]): string {
    return resolveProjectPath(projectRoot, kind, nodeProbe, ...inner);
}

/** The path a write of a project file of `kind` goes to: always the current name. */
export function projectWritePath(projectRoot: string, kind: ProjectFileKind, ...inner: string[]): string {
    return path.join(projectRoot, PROJECT_FILES[kind].name, ...inner);
}

/** `<root>/.corabase/<inner>`, else an existing `<root>/.rebase/<inner>`. */
export function projectStatePath(projectRoot: string, ...inner: string[]): string {
    return projectPath(projectRoot, "stateDir", ...inner);
}

/** `<root>/.corabase/<inner>`: where a write into the state directory goes. */
export function projectStateWritePath(projectRoot: string, ...inner: string[]): string {
    return projectWritePath(projectRoot, "stateDir", ...inner);
}

/** Both candidate paths for a project file, the current name first. */
export function projectPathsToTry(projectRoot: string, kind: ProjectFileKind, ...inner: string[]): [string, string] {
    return projectPathCandidates(projectRoot, kind, nodeProbe, ...inner);
}

/**
 * The most recently written of the two candidates that exist, or undefined.
 *
 * For runtime files that a running process rewrites — the dev server's
 * `state.json`, `.corabase-dev-url`, `.corabase-dev-port` — where a backend
 * from an older release may be the one writing the legacy name right now, and
 * a stale copy under the other name must not win.
 */
export function freshestProjectPath(projectRoot: string, kind: ProjectFileKind, ...inner: string[]): string | undefined {
    let best: { file: string; mtime: number } | undefined;
    for (const file of projectPathsToTry(projectRoot, kind, ...inner)) {
        let mtime: number;
        try {
            mtime = fs.statSync(file).mtimeMs;
        } catch {
            continue;
        }
        if (!best || mtime > best.mtime) best = { file, mtime };
    }
    return best?.file;
}

/**
 * `<home>/.corabase/<inner>`, the per-user file to read and write.
 *
 * When only `<home>/.rebase/<inner>` exists, it is copied to the new place
 * first (said once per process), so the file moves on its first read and the
 * warning is not repeated on every later command; the old copy stays for a
 * CLI from an older release. If the copy cannot be made, the old file is read
 * where it is.
 */
export function userConfigPath(inner: string | readonly string[], home: string = os.homedir()): string {
    const segments = typeof inner === "string" ? [inner] : [...inner];
    const chosen = chooseRenamedPath(home, USER_CONFIG_DIR, segments, nodeProbe);
    if (chosen.found !== "legacy") return chosen.currentPath;
    try {
        fs.mkdirSync(path.dirname(chosen.currentPath), { recursive: true, mode: 0o700 });
        fs.copyFileSync(chosen.legacyPath, chosen.currentPath, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(chosen.currentPath, fs.statSync(chosen.legacyPath).mode & 0o777);
        warnDeprecated(
            "project-files.userConfigDir.copied",
            `~/${USER_CONFIG_DIR.legacyName}/ is the old name of ~/${USER_CONFIG_DIR.name}/; copied ${chosen.legacyPath} to ${chosen.currentPath}. ` +
            `The old copy is left for older CLIs.`
        );
        return chosen.currentPath;
    } catch {
        return resolveUserConfigPath(home, nodeProbe, ...segments);
    }
}

/** `<home>/.corabase/<inner>`, without looking at the legacy name: for a cache whose loss costs nothing. */
export function userConfigWritePath(inner: string | readonly string[], home: string = os.homedir()): string {
    return path.join(home, USER_CONFIG_DIR.name, ...(typeof inner === "string" ? [inner] : inner));
}

/** Whether `dir` is the per-user directory under either name (it is never a project). */
export function isUserConfigDir(dir: string, home: string = os.homedir()): boolean {
    const resolved = path.resolve(dir);
    const base = path.resolve(home);
    return resolved === path.join(base, USER_CONFIG_DIR.name) || resolved === path.join(base, USER_CONFIG_DIR.legacyName);
}

/** Remove a project file under both names, so a legacy copy cannot reappear in its place. */
export function removeProjectFile(projectRoot: string, kind: ProjectFileKind, ...inner: string[]): void {
    for (const file of projectPathsToTry(projectRoot, kind, ...inner)) fs.rmSync(file, { force: true });
}
