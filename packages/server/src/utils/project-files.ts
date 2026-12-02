/**
 * Where a development server finds and writes the files it keeps in a project
 * (`.corabase/state.json`, `.corabase-dev-port`, `.corabase-dev-secrets.json`).
 *
 * The rule is `@corabase/common`'s, shared with the CLI and the MCP server:
 * read the current name, else the legacy (`.rebase`) one with one warning per
 * process, and write the current name. These bind it to the file system.
 */
import fs from "fs";
import path from "path";
import { PROJECT_FILES, projectPathCandidates, resolveProjectPath, type PathProbe, type ProjectFileKind } from "@corabase/common";

const nodeProbe: PathProbe = { exists: candidate => fs.existsSync(candidate), join: (...segments) => path.join(...segments) };

/** The path to read (or use in place) for a project file of `kind`: the current name, else an existing legacy one. */
export function projectPath(projectRoot: string, kind: ProjectFileKind, ...inner: string[]): string {
    return resolveProjectPath(projectRoot, kind, nodeProbe, ...inner);
}

/** The path a write of a project file of `kind` goes to: always the current name. */
export function projectWritePath(projectRoot: string, kind: ProjectFileKind, ...inner: string[]): string {
    return path.join(projectRoot, PROJECT_FILES[kind].name, ...inner);
}

/** Both names a project file of `kind` can have, the current one first. */
export function projectPathsToTry(projectRoot: string, kind: ProjectFileKind, ...inner: string[]): [string, string] {
    return projectPathCandidates(projectRoot, kind, nodeProbe, ...inner);
}

/**
 * The most recently written of the two names that exist, or undefined: for a
 * runtime file another process may be rewriting under the legacy name (a
 * server from an older release beside this one).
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
