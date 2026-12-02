/**
 * Which database the last `cora dev` ran on, when nothing else records it.
 *
 * `cora dev --docker` is a choice made on one command line, and every other
 * command resolved without it: while dev served the project from its compose
 * database, `cora db url` printed a managed PGlite URL — and started that
 * daemon to print it — and `db push`, `console` and the rest would have used
 * the same empty database. Nothing said the two disagreed.
 *
 * So `cora dev` records its choice here, and the other commands follow it
 * (`resolve.ts`, rule 5). Only Docker is recorded. Every other database is
 * already somewhere each command reads — `--database-url` aside, which is a
 * choice for one command line — or is the default, so the record holds
 * `docker` exactly when the last `cora dev` ran on it, and any other start
 * of `cora dev` removes it. That is also the way back: `cora dev` without
 * `--docker`.
 *
 * Beside the branch pointer in `.corabase/`, which is gitignored: which database
 * this checkout last ran on is a fact about one machine, never the project.
 */

import fs from "fs";
import path from "path";
import { projectStatePath, projectStateWritePath, removeProjectFile } from "../utils/project-files";

import type { DevDatabase } from "./resolve";

export function lastDevDatabasePath(projectRoot: string): string {
    return projectStatePath(projectRoot, "dev-database.json");
}

/** Whether the last `cora dev` ran on the compose database. */
export function readLastDevDocker(projectRoot: string): boolean {
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(lastDevDatabasePath(projectRoot), "utf8"));
        return typeof parsed === "object" && parsed !== null && "kind" in parsed && parsed.kind === "docker";
    } catch {
        // Absent is the common case; unreadable has the same answer.
        return false;
    }
}

/** What this `cora dev` was asked for, beside what it runs on. */
export interface LastDevRun {
    /** `--docker` was on this command line. */
    dockerFlag?: boolean;
}

/**
 * Record what this `cora dev` runs on, and say what the last one ran on.
 *
 * A run that asked for Docker and was outranked by a connection string leaves
 * the record as it was. It is not on Docker, so it records nothing; but it is
 * not a run without `--docker` either, which is what forgets the record. The
 * reader was told to comment the `.env` line out to reach Docker, and once
 * they have, the other commands follow Docker as they did before.
 *
 * Best effort: a checkout whose `.corabase/` cannot be written still runs, and
 * the other commands then resolve as they did before this existed.
 */
export function recordLastDevDatabase(
    projectRoot: string,
    kind: DevDatabase["kind"],
    run: LastDevRun = {}
): { previous: "docker" | null } {
    const previous = readLastDevDocker(projectRoot) ? "docker" : null;
    if (run.dockerFlag && kind !== "docker") return { previous };
    const file = projectStateWritePath(projectRoot, "dev-database.json");
    try {
        if (kind === "docker") {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, `${JSON.stringify({ kind: "docker", recordedAt: new Date().toISOString() }, null, 2)}\n`);
        } else {
            removeProjectFile(projectRoot, "stateDir", "dev-database.json");
        }
    } catch {
        // See above: not worth failing a dev start over.
    }

    return { previous };
}

/**
 * What `cora dev` says when it leaves the Docker database the last run used.
 *
 * Said rather than left to be noticed: the data a developer was working with
 * is in the container, and the managed database this run is on is a different,
 * possibly empty, one. Not said to a run that asked for Docker: the line that
 * says `--docker` was ignored, and what outranked it, is the one that applies.
 */
export function lastDevDatabaseNotice(previous: "docker" | null, kind: DevDatabase["kind"], run: LastDevRun = {}): string | null {
    if (previous !== "docker" || kind === "docker" || run.dockerFlag) return null;

    return "The last `cora dev` ran on Postgres in Docker; this one does not. "
        + "Pass --docker to stay on it — the other commands now follow this run.";
}
