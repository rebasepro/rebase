/**
 * Project discovery utilities for the Corabase CLI.
 *
 * These helpers locate the project root, backend directory, .env file,
 * and local binaries — used by all CLI command modules.
 */
import fs from "fs";
import { createRequire } from "module";
import path from "path";
import { pathToFileURL } from "url";
import { execSync } from "child_process";
import dotenv from "dotenv";
import chalk from "chalk";
import { detectPackageManager, getPMCommands } from "./package-manager";
import { switchOn } from "./args";
import { withLegacyEnvNames } from "./legacy-env";

/** The authored project manifest. Its presence alone marks a project root. */
export const MANIFEST_FILENAME = "corabase.json";

/** The manifest's name before the rename to Corabase (2026-11-30): still read. */
export const LEGACY_MANIFEST_FILENAME = "rebase.json";

/** The manifest in `dir`: `corabase.json`, else a `rebase.json` from before the rename, else null. */
export function manifestFileIn(dir: string): string | null {
    for (const name of [MANIFEST_FILENAME, LEGACY_MANIFEST_FILENAME]) {
        const file = path.join(dir, name);
        if (fs.existsSync(file)) return file;
    }
    return null;
}

/**
 * Walk up from `startDir` to find the Corabase project root.
 *
 * A directory is the root when it holds a `corabase.json`, or when it holds a
 * `package.json` that either lists `backend` as a workspace or sits beside a
 * `backend/` directory.
 *
 * There is no `config/` requirement any more: the config package is gone (its
 * collections became `backend/schema`, the rest moved into `backend/`), and a
 * BaaS project is a `backend/` and nothing else. The `package.json` is still
 * required beside it, so a stray `backend/` folder deep inside some unrelated
 * tree does not make its parent a project.
 *
 * `corabase.json` is checked first and needs no `package.json` beside it, because
 * the conventions below all describe a repository that *contains the backend*.
 * A repository holding only a frontend — the normal shape once a project's apps
 * live in separate repositories — matches none of them, so without this the
 * tooling could not run there at all.
 */
export function findProjectRoot(startDir: string = process.cwd()): string | null {
    let dir = path.resolve(startDir);
    const root = path.parse(dir).root;

    while (dir !== root) {
        if (manifestFileIn(dir)) {
            return dir;
        }

        const pkgPath = path.join(dir, "package.json");

        if (fs.existsSync(pkgPath)) {
            try {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
                // Check for workspace-based project (monorepo root)
                if (pkg.workspaces && Array.isArray(pkg.workspaces)) {
                    const hasBackend = pkg.workspaces.some((w: string) =>
                        w === "backend"
                    );
                    if (hasBackend) return dir;
                }
            } catch {
                // ignore parse errors
            }

            // A package beside a backend directory.
            if (fs.existsSync(path.join(dir, "backend"))) {
                return dir;
            }
        }

        dir = path.dirname(dir);
    }

    return null;
}

/**
 * Locate the backend directory within the project root.
 */
export function findBackendDir(projectRoot: string): string | null {
    const backendDir = path.join(projectRoot, "backend");
    return fs.existsSync(backendDir) ? backendDir : null;
}

/**
 * Detect the active backend plugin (e.g. @corabase/server-postgres) from the backend's package.json.
 */
export function getActiveBackendPlugin(backendDir: string): string | null {
    const pkgPath = path.join(backendDir, "package.json");
    if (!fs.existsSync(pkgPath)) return null;

    try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        const deps = { ...pkg.dependencies,
...pkg.devDependencies };

        // Collect all @corabase/server-* driver plugins (exclude server itself)
        const candidates = Object.keys(deps).filter(
            dep => dep.startsWith("@corabase/server-") && dep !== "@corabase/server"
        );

        if (candidates.length === 0) return null;

        // Prefer server-postgres — it's the primary supported driver
        if (candidates.includes("@corabase/server-postgres")) {
            return "@corabase/server-postgres";
        }

        // Fallback: return the first candidate that actually has a CLI entry point
        for (const candidate of candidates) {
            if (resolvePluginCliScript(backendDir, candidate)) {
                return candidate;
            }
        }

        // Last resort: return whatever we found
        return candidates[0];
    } catch {
        // Ignore parse errors
    }
    return null;
}

/**
 * Resolve the active plugin's CLI script.
 */
export function resolvePluginCliScript(backendDir: string, pluginName: string): string | null {
    const candidates: string[] = [];

    // Walk up from the backend dir: pnpm links the plugin into
    // backend/node_modules, while npm workspaces hoist it to the project (or an
    // enclosing monorepo) root.
    let dir = path.resolve(backendDir);
    const fsRoot = path.parse(dir).root;
    while (dir !== fsRoot) {
        candidates.push(
            path.join(dir, "node_modules", pluginName, "src", "cli.ts"),
            path.join(dir, "node_modules", pluginName, "dist", "cli.js")
        );
        dir = path.dirname(dir);
    }

    candidates.push(
        // For monorepo dev mode:
        path.resolve(backendDir, "..", "..", "..", "packages", pluginName.replace("@corabase/", ""), "src", "cli.ts"),
        path.resolve(backendDir, "..", "..", "packages", pluginName.replace("@corabase/", ""), "src", "cli.ts"),
        path.resolve(backendDir, "..", "packages", pluginName.replace("@corabase/", ""), "src", "cli.ts")
    );

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

/**
 * Locate the frontend directory within the project root.
 */
export function findFrontendDir(projectRoot: string): string | null {
    const frontendDir = path.join(projectRoot, "frontend");
    return fs.existsSync(frontendDir) ? frontendDir : null;
}

/**
 * Find the .env file. Checks the project root first, then backend.
 */
export function findEnvFile(projectRoot: string): string | null {
    const candidates = [
        path.join(projectRoot, ".env"),
        path.join(projectRoot, "backend", ".env")
    ];

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }

    return null;
}

/**
 * Read the project's `.env` into a plain object.
 *
 * One reader, because there were four: `dotenv` in `start`, a hand-rolled
 * `indexOf("=")` loop in `api-keys`, a single-key regex in `auth`, and its own
 * splitting in `cloud env`. `dotenv` is a declared dependency of this package,
 * so the other three existed for no reason and disagreed with the correct one
 * on the two things people actually write in a `.env`:
 *
 *   - `export KEY=value`, which the hand-rolled parser keyed as
 *     `export KEY` — so the command reported the key as unset while it was
 *     right there in the file;
 *   - `KEY=value # comment`, whose comment travelled into the value and then
 *     into an `Authorization` header, coming back as a 401 with nothing
 *     pointing at the cause.
 *
 * Returns `{}` when the project has no `.env`, so callers can treat "absent"
 * and "empty" alike.
 *
 * A `REBASE_*` line (a file written before the rename to Corabase) is also
 * returned under its `CORABASE_*` name when the file does not set that one, as
 * the server reads it — `REBASE_SERVICE_KEY` was ignored by every command
 * that reads this.
 */
export function readEnvFile(projectRoot: string): Record<string, string> {
    const envFile = findEnvFile(projectRoot);
    if (!envFile || !fs.existsSync(envFile)) return {};
    try {
        return withLegacyEnvNames(dotenv.parse(fs.readFileSync(envFile, "utf-8")));
    } catch {
        // An unreadable or malformed file is not worth failing a command over;
        // the caller reports the missing value it was looking for.
        return {};
    }
}

/**
 * Resolve a binary from the project's node_modules/.bin.
 * Checks backend, root, parent monorepo root, then falls back to PATH.
 */
export function resolveLocalBin(projectRoot: string, binName: string): string | null {
    const candidates = [
        path.join(projectRoot, "backend", "node_modules", ".bin", binName),
        path.join(projectRoot, "node_modules", ".bin", binName)
    ];

    // Also check parent directories (for monorepo setups where app/ is nested)
    let parent = path.dirname(projectRoot);
    const rootDir = path.parse(parent).root;
    while (parent !== rootDir) {
        candidates.push(path.join(parent, "node_modules", ".bin", binName));
        parent = path.dirname(parent);
    }

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }

    // Fall back to globally installed binary via which
    try {
        const globalPath = execSync(`which ${binName}`, { encoding: "utf-8" }).trim();
        if (globalPath && fs.existsSync(globalPath)) return globalPath;
    } catch {
        // not found globally
    }

    return null;
}

/**
 * Resolve the tsx binary. Checks backend node_modules first, then root.
 */
export function resolveTsx(projectRoot: string): string | null {
    return resolveLocalBin(projectRoot, "tsx");
}

/**
 * tsx's loader, as the URL `node --import` takes, or null when none resolves.
 *
 * For running a TypeScript entry in one Node process. The `tsx` binary is a
 * relay — pnpm's `.bin/tsx` shell shim, then tsx's CLI in one Node, which
 * spawns a second Node with this same loader to run the script — so spawning
 * through it costs a shell and a Node start (~50–100 ms) on every hop, and
 * `cora dev` pays a hop on every start and every collection save.
 *
 * Resolved the way Node resolves the package, from the project first — the
 * backend, where a scaffold declares tsx, then the root and everything above it
 * — so the tsx used is the one {@link resolveTsx} would have found; then from
 * this package, as the repository's own tests resolve `tsx/cli`. A URL rather
 * than a path: a Windows path is not a valid `--import` specifier.
 */
export function resolveTsxLoader(projectRoot: string): string | null {
    const bases = [
        path.join(projectRoot, "backend", "noop.js"),
        path.join(projectRoot, "noop.js"),
        import.meta.url
    ];
    for (const base of bases) {
        try {
            return pathToFileURL(createRequire(base).resolve("tsx")).href;
        } catch {
            // Not resolvable from here; try the next base.
        }
    }
    return null;
}

/**
 * Validate that a resolved tsx binary actually has an intact installation.
 *
 * `resolveLocalBin` only checks whether `node_modules/.bin/tsx` (a symlink)
 * exists. If the pnpm content-addressable store was cleaned or a previous
 * install was interrupted, the symlink can exist while critical files inside
 * the tsx package (e.g. `dist/preflight.cjs`) are missing — causing a
 * confusing MODULE_NOT_FOUND error at runtime.
 *
 * This function follows the symlink, walks up to find the tsx package root
 * (`package.json` with `name: "tsx"`), and verifies that `dist/preflight.cjs`
 * is present. Returns `null` when the installation looks healthy, or an
 * error description string when it appears corrupted.
 */
export function validateTsxInstallation(tsxBinPath: string): string | null {
    try {
        // Follow the symlink chain to the real tsx entry script
        const realPath = fs.realpathSync(tsxBinPath);

        // Walk up from the real binary to locate the tsx package root
        let dir = path.dirname(realPath);
        const fsRoot = path.parse(dir).root;
        for (let depth = 0; depth < 10 && dir !== fsRoot; depth++) {
            const pkgPath = path.join(dir, "package.json");
            if (fs.existsSync(pkgPath)) {
                try {
                    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
                    if (pkg.name === "tsx") {
                        // Found the tsx package root — verify critical preload file
                        const preflightPath = path.join(dir, "dist", "preflight.cjs");
                        if (!fs.existsSync(preflightPath)) {
                            return `tsx package at ${dir} is missing dist/preflight.cjs`;
                        }
                        return null; // Installation looks healthy
                    }
                } catch {
                    // Malformed package.json — keep walking
                }
            }
            dir = path.dirname(dir);
        }

        // Could not determine tsx root — don't block, assume valid
        return null;
    } catch (err) {
        // realpathSync throws if the symlink target is completely gone
        return `tsx binary symlink is broken: ${err instanceof Error ? err.message : String(err)}`;
    }
}

/**
 * The one sentence a command says when the project's dependencies are missing.
 *
 * Six commands each had their own wording for the same state, and none of them
 * named the remedy:
 *
 *   ✗ Could not find CLI entry point for @corabase/server-postgres.
 *   ✗ Could not find tsx binary.
 *   ✗ Could not find tsx binary for backend.
 *
 * All three mean "you have not installed yet" — `getActiveBackendPlugin` has
 * already read the driver out of `backend/package.json` by the time the first
 * one fires, so the package is declared and simply not on disk, and `tsx` is a
 * devDependency of every scaffold. But they read as *Corabase* being broken, and
 * they name an internal path or a binary the developer never asked for rather
 * than the command that fixes it. That is the whole of the failure someone sees
 * on a fresh clone, where `node_modules/` is the one thing a checkout does not
 * carry.
 *
 * So: one sentence, naming the package manager this project uses and the
 * directory to run it in — the working directory is usually neither.
 */
export function dependenciesNotInstalled(projectRoot: string): string {
    const install = getPMCommands(detectPackageManager(projectRoot)).install.join(" ");
    return `Dependencies are not installed — run \`${install}\` in ${projectRoot}`;
}

/**
 * Print {@link dependenciesNotInstalled} and exit 1.
 *
 * For the five commands that report and stop. `db.ts` throws instead, because
 * its caller adds the `✗` and the exit itself.
 */
export function exitDependenciesNotInstalled(projectRoot: string): never {
    console.error(chalk.red(`✗ ${dependenciesNotInstalled(projectRoot)}`));
    process.exit(1);
}

/** One problem inside a refusal, when the command found several. */
export interface JsonFailureIssue {
    /** Where it is — a config path, a manifest key, a file. */
    path?: string;
    message: string;
}

/**
 * The refusal envelope, for a caller that asked for JSON.
 *
 * Same shape as the cloud family's `fail()` — `{ error: { message, code, hint } }`
 * — because there is one CLI and a caller should not have to know which half of
 * it answered. `code` is what a caller branches on and is never absent; the
 * cloud family's reasoning about that applies here unchanged. `issues` carries
 * the per-problem detail a human reader gets as a bullet list, because a
 * refusal that says "2 problem(s)" and does not say which two is not
 * machine-readable in any useful sense.
 *
 * On **stdout**, like every other `--json` result: the contract those commands
 * make is that stdout holds one JSON value, and a caller that pipes stdout to a
 * parser must get a parseable refusal rather than an empty stream and a
 * human sentence it never sees. That contract used to hold for exactly one
 * failure of each command — the one that goes through `requireProjectRoot` —
 * while every other exit of the *same* command wrote human text to stderr and
 * left stdout empty. So `cora status --json` was parseable outside a project
 * and unparseable inside a broken one, which is the case a caller actually has
 * to handle.
 *
 * The flag is read off `process.argv` because the failure happens inside a
 * helper the command calls before it has parsed anything. Coarse — a literal
 * `--json` as some other flag's value would count — and worth it: the failure
 * mode of being coarse is a JSON error where a human one was wanted, and the
 * failure mode of not doing it is an unparseable stream.
 */
export function failAsJson(
    message: string,
    code: string,
    hint?: string,
    issues?: JsonFailureIssue[]
): never {
    const error: Record<string, unknown> = { message, code };
    if (hint !== undefined) error.hint = hint;
    if (issues !== undefined) error.issues = issues;
    console.log(JSON.stringify({ error }, null, 2));
    process.exit(1);
}

/**
 * Did the command line ask for machine-readable output? Read as the parser
 * reads a switch: `--json`, `--json=true` and `--json=1` ask for it,
 * `--json=false` and `--json=0` do not.
 */
export function wantsJsonOutput(argv: readonly string[] = process.argv): boolean {
    return switchOn(argv, "--json");
}

/**
 * Require the project root or exit with a helpful error.
 */
export function requireProjectRoot(): string {
    const root = findProjectRoot();
    if (!root) {
        if (wantsJsonOutput()) {
            // `cora status --json` outside a project wrote four grey lines to
            // stderr and nothing at all to stdout, so the agent or CI step that
            // asked for JSON got an empty parse and no reason.
            failAsJson(
                "Could not find a Corabase project root.",
                "no_project_root",
                `Looked in this directory and every parent for a ${MANIFEST_FILENAME}, `
                + "a package.json with a \"backend\" workspace, or a package.json next to a backend/."
            );
        }
        // Name what is actually looked for, in the order `findProjectRoot`
        // looks for it. The old wording ("backend/, frontend/, and config/")
        // described neither the manifest — which is the primary marker and the
        // only one `cora init` writes — nor a `--headless` project, which has
        // no frontend at all and would read this as "you are in the wrong
        // place" while standing in the right one.
        console.error(chalk.red("✗ Could not find a Corabase project root."));
        console.error(chalk.gray(`  Looked in this directory and every parent for a ${MANIFEST_FILENAME},`));
        console.error(chalk.gray("  a package.json with a \"backend\" workspace, or a package.json next to a backend/."));
        console.error(chalk.gray("  Run this from inside a project, or create one with `cora init`."));
        process.exit(1);
    }
    return root;
}

/**
 * Require the backend directory or exit with a helpful error.
 */
export function requireBackendDir(projectRoot: string): string {
    const backendDir = findBackendDir(projectRoot);
    if (!backendDir) {
        if (wantsJsonOutput()) {
            failAsJson(
                "Could not find a backend/ directory.",
                "no_backend_dir",
                `Expected at: ${path.join(projectRoot, "backend")}`
            );
        }
        console.error(chalk.red("✗ Could not find a backend/ directory."));
        console.error(chalk.gray(`  Expected at: ${path.join(projectRoot, "backend")}`));
        process.exit(1);
    }
    return backendDir;
}
