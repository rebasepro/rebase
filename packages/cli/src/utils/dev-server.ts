/**
 * Where `cora dev` serves a project's backend.
 *
 * Not the `PORT` in `.env`: `cora dev` overrides it with a port derived from
 * the project's path, so two projects on one machine do not collide, and that
 * `PORT` is what `cora start` listens on. A command that talks to the backend
 * and gets no answer has to be able to say both — its hint named only `.env`'s
 * 3001, for a project whose dev server had been on 3732.
 */
import fs from "fs";
import { freshestProjectPath, type ProjectFileKind } from "./project-files";

import { findProjectRoot } from "./project";
import { isOwnProcessAlive, readRunningDev } from "./dev-run";

/**
 * The address `cora dev` is starting its backend on, handed to the
 * `generate-sdk` child it runs.
 *
 * Dev regenerates the SDK at boot, beside the database start and before the
 * backend binds — so before the backend writes `.corabase/state.json`, which is
 * where `generate-sdk` otherwise reads the address for the README's example.
 * Dev knows the port it hands the backend, and the child's environment is the
 * only channel between them.
 */
export const DEV_BACKEND_URL_ENV = "CORABASE_DEV_BACKEND_URL";

/**
 * The port `cora dev` derives from the project root path.
 * Range: 3001–3999 (avoids privileged ports and common services).
 * Two different project directories will almost always get different ports.
 */
export function getProjectPort(projectRoot: string): number {
    let hash = 0;
    for (let i = 0; i < projectRoot.length; i++) {
        hash = ((hash << 5) - hash + projectRoot.charCodeAt(i)) | 0;
    }
    return 3001 + (Math.abs(hash) % 999);
}

/** A TCP port out of a string or a number, or null. */
function portOf(raw: unknown): number | null {
    const port = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN;
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

function readText(file: string): string | null {
    try {
        return fs.readFileSync(file, "utf-8").trim();
    } catch {
        return null;
    }
}

/**
 * The text of the most recently written of a runtime file's two names: a
 * backend from an older release still writes the legacy one.
 */
function readFreshest(projectRoot: string, kind: ProjectFileKind, ...inner: string[]): string | null {
    const file = freshestProjectPath(projectRoot, kind, ...inner);
    return file ? readText(file) : null;
}

/**
 * This project's backend while it runs — where it answers, and which record
 * says so — or `null`.
 *
 * One answer for every command that looks for the local backend. First the
 * running `cora dev`'s own record (`.corabase/dev.json`, see `dev-run.ts`):
 * the port its backend announced, while that `cora dev` is alive. Then the
 * `.corabase/state.json` the server writes when it binds — under `cora dev`
 * and `cora start` alike — while the pid it names is alive: a backend that
 * was killed leaves the file behind. `.corabase-dev-url` is never one of them:
 * it is for scripts, and it outlives a killed `cora dev` with nothing in it
 * to say so.
 */
export function runningBackend(projectRoot: string): { url: string; pid: number; source: "cora dev" | "state" } | null {
    const dev = readRunningDev(projectRoot);
    if (dev?.backendUrl) return { url: dev.backendUrl, pid: dev.pid, source: "cora dev" };

    const state = readFreshest(projectRoot, "stateDir", "state.json");
    if (!state) return null;
    try {
        const parsed: unknown = JSON.parse(state);
        if (typeof parsed !== "object" || parsed === null || !("pid" in parsed)) return null;
        const pid = parsed.pid;
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || !isOwnProcessAlive(pid)) return null;
        if ("baseUrl" in parsed && typeof parsed.baseUrl === "string" && parsed.baseUrl.trim()) {
            return { url: parsed.baseUrl.trim(), pid, source: "state" };
        }
        const port = "port" in parsed ? portOf(parsed.port) : null;
        return port !== null ? { url: `http://localhost:${port}`, pid, source: "state" } : null;
    } catch {
        return null;
    }
}

/** The address of this project's backend while it runs, or `null`: {@link runningBackend}'s URL. */
export function runningBackendUrl(projectRoot: string): string | null {
    return runningBackend(projectRoot)?.url ?? null;
}

/**
 * The URL `cora dev` serves this project on, and how that is known:
 *
 *   - `running` — this project's backend is up there ({@link runningBackend});
 *   - `recorded` — the address the last run left behind: the URL it printed
 *     into `.corabase-dev-url`, the port in `.corabase/state.json` or
 *     `.corabase-dev-port` (all three outlive a dev that did not shut down
 *     cleanly, so none of them is proof that anything is serving);
 *   - `derived` — nothing is recorded, so the port it derives for this path.
 *
 * Asked only to describe where dev is; a `PORT` in the shell would move the
 * next run, and is not something a stopped dev left behind.
 */
export function devServerUrl(projectRoot: string): { url: string; source: "running" | "recorded" | "derived" } {
    const running = runningBackend(projectRoot);
    if (running) return { url: running.url, source: "running" };

    const printed = readFreshest(projectRoot, "devUrl");
    if (printed) return { url: printed, source: "recorded" };

    const state = readFreshest(projectRoot, "stateDir", "state.json");
    if (state) {
        try {
            const parsed: unknown = JSON.parse(state);
            const port = typeof parsed === "object" && parsed !== null && "port" in parsed ? portOf(parsed.port) : null;
            if (port !== null) return { url: `http://localhost:${port}`, source: "recorded" };
        } catch { /* fall through to the port file */ }
    }

    const portFile = portOf(readFreshest(projectRoot, "devPort")?.split(/\s+/)[0]);
    if (portFile !== null) return { url: `http://localhost:${portFile}`, source: "recorded" };

    return { url: `http://localhost:${getProjectPort(projectRoot)}`, source: "derived" };
}

/**
 * What to say when nothing answered at `baseUrl`.
 *
 * The first line is the question it always asked. The second is added when
 * `cora dev` serves this project somewhere else, because then `baseUrl` is
 * almost always `.env`'s `PORT`, and a reader who just stopped `cora dev`
 * reads the number as the one it was using.
 */
export function serverUnreachableHint(baseUrl: string, projectRoot: string | null = findProjectRoot()): string[] {
    const lines = [`  Is the Corabase server running at ${baseUrl}? Start it with \`cora dev\`, or set CORABASE_BASE_URL in .env.`];
    if (!projectRoot) return lines;

    const dev = devServerUrl(projectRoot);
    let same = false;
    try {
        same = new URL(dev.url).origin === new URL(baseUrl).origin;
    } catch {
        // An unparseable URL on either side is not the same address.
    }
    if (same) return lines;

    const why = dev.source === "derived" ? "the port it picks for this project" : "the port it last used";
    lines.push(`  \`cora dev\` serves this project at ${dev.url} (${why}), and this command uses that address while it runs.`);

    return lines;
}
