/**
 * What `corabase build` does with each runtime.
 *
 * A custom runtime's artifact is an image, not a bundle. `corabase build` had no
 * `runtime` check, so an ejected project still got a `dist-bundle/` built for
 * it — one it never deploys. That is worse than doing nothing, because it looks
 * like the thing that ships.
 *
 * This used to be asserted by reading `commands/build.ts` as TEXT and matching
 * regexes against it, including an `indexOf` ordering check. Renaming a local
 * variable broke it, and swapping the branches for two that behave identically
 * wrong passed it. These call the command and observe what it builds.
 */
import fs from "fs";
import os from "os";
import path from "path";
import chalk from "chalk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../bundle", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../bundle")>();
    return {
        ...actual,
        buildBundle: vi.fn(async () => ({
            outDir: "/tmp/dist-bundle",
            tableCount: 0,
            manifest: { schemaVersion: "v1",
hooks: { native: false },
deps: { declared: {} } },
            // The real function always reports this; a double that omits it
            // makes the command look broken when only the double is stale.
            vendor: { vendored: true,
target: { os: "linux",
cpu: "x64",
node: "22" } }
        })),
        detectFrameworkDepDrift: vi.fn(() => ({ behind: [],
disagreeing: [],
conflicting: [] }))
    };
});

vi.mock("../fold-static", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../fold-static")>();
    return { ...actual,
foldFrontendIntoBundle: vi.fn(async () => undefined) };
});

import { buildBundle } from "../bundle";
import { buildCommand, dockerBuildHint } from "./build";
import { getPMCommands } from "../utils/package-manager";

let projectRoot: string;
let cwd: string;

// Colour off for the whole file, because several tests here assert on printed
// text and chalk decides at import time from the environment. `FORCE_COLOR` set
// on a developer's machine turned the two summary-line snapshots red on a clean
// tree — a suite that fails on a terminal preference reads as a broken build.
// Off at the source rather than stripped afterwards: a filter that removes
// escape codes passes whether or not they were there.
const colourLevel = chalk.level;
beforeAll(() => { chalk.level = 0; });
afterAll(() => { chalk.level = colourLevel; });

beforeEach(() => {
    cwd = process.cwd();
    // Resolve symlinks: on macOS the temp dir is under /private/var, and
    // `findProjectRoot` walks up from the *resolved* cwd.
    projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rebase-build-runtime-")));
    vi.mocked(buildBundle).mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(projectRoot, { recursive: true,
force: true });
    vi.restoreAllMocks();
});

function manifest(runtime: "managed" | "custom"): void {
    fs.writeFileSync(path.join(projectRoot, "corabase.json"), JSON.stringify({
        corabase: "^1",
        apps: {
            backend: {
                type: "backend",
                runtime,
                ...(runtime === "custom" ? { dockerfile: "Dockerfile" } : {})
            }
        }
    }));
    process.chdir(projectRoot);
}

describe("what `corabase build` does with each runtime", () => {

    it("skips the bundle for a custom backend", async () => {
        manifest("custom");
        await buildCommand(["node", "corabase", "build"]);
        expect(buildBundle).not.toHaveBeenCalled();
    });

    it("still bundles a managed backend", async () => {
        manifest("managed");
        await buildCommand(["node", "corabase", "build"]);
        expect(buildBundle).toHaveBeenCalledTimes(1);
        expect(vi.mocked(buildBundle).mock.calls[0][0]).toMatchObject({ appName: "backend" });
    });

    // The parser used to run permissively and then filter `_` for tokens that
    // do not start with `-`, so a mistyped flag was dropped in silence and the
    // build ran as though it had not been asked for anything: `corabase build
    // --skip-typecheck` (the real flag is `--skip-type-check`) typechecked.
    it("refuses a flag nobody declared instead of building anyway", async () => {
        manifest("managed");
        await expect(buildCommand(["node", "corabase", "build", "--skip-typecheck"]))
            .rejects.toThrow(/has no option --/);
        expect(buildBundle).not.toHaveBeenCalled();
    });

    // `rawArgs` is the whole `process.argv`, so `slice(3)` only found the app
    // names when the command word sat at exactly index 2.
    it("still names its target when a flag precedes the command", async () => {
        manifest("managed");
        await buildCommand(["node", "corabase", "--debug", "build", "backend"]);
        expect(vi.mocked(buildBundle).mock.calls[0][0]).toMatchObject({ appName: "backend" });
    });
});

/**
 * The CLI runs the frontend's own build command; it does not drive Vite, so it
 * cannot add `rebaseBackendGuard()` to the build. It refuses to run a build
 * whose Vite config lacks it instead, before anything is built.
 */
describe("`corabase build` and the backend guard", () => {
    function frontend(viteConfig: string): void {
        manifest("managed");
        fs.mkdirSync(path.join(projectRoot, "backend"), { recursive: true });
        fs.mkdirSync(path.join(projectRoot, "frontend"), { recursive: true });
        fs.writeFileSync(path.join(projectRoot, "frontend", "vite.config.ts"), viteConfig);
    }

    it("refuses a frontend whose Vite config does not use rebaseBackendGuard()", async () => {
        frontend("export default { plugins: [] };");
        const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
            throw new Error(`exit ${String(code)}`);
        });
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        await expect(buildCommand(["node", "corabase", "build"])).rejects.toThrow("exit 1");
        expect(exit).toHaveBeenCalledWith(1);
        expect(error.mock.calls.flat().join("\n")).toContain("frontend/vite.config.ts does not use rebaseBackendGuard()");
        expect(buildBundle).not.toHaveBeenCalled();
    });

    it("builds one that does", async () => {
        frontend("import { rebaseBackendGuard } from \"@corabase/app/vitePlugin\";\nexport default { plugins: [rebaseBackendGuard()] };");
        await buildCommand(["node", "corabase", "build"]);
        expect(buildBundle).toHaveBeenCalledTimes(1);
    });
});

/**
 * `--output` names one bundle directory.
 *
 * It was handed to every app the build produced a bundle for, and each bundle
 * build empties its directory first — so `corabase build --output out` on a stock
 * scaffold built the backend into `out/`, then the admin's static bundle
 * deleted it and took its place, and the command said "✓ Build complete." over
 * a directory holding the wrong artifact. The two apps also resolved the path
 * against different directories: the backend against the project root, the
 * static app against the cwd.
 */
describe("`corabase build --output`", () => {
    function twoApps(): void {
        fs.writeFileSync(path.join(projectRoot, "corabase.json"), JSON.stringify({
            corabase: "^1",
            apps: {
                backend: { type: "backend", runtime: "managed" },
                admin: { type: "static", root: "admin", path: "/admin", build: "true", output: "admin-dist" }
            }
        }));
        process.chdir(projectRoot);
    }

    it("refuses to send several apps' bundles into one directory", async () => {
        twoApps();

        await expect(buildCommand(["node", "corabase", "build", "--output", "out"]))
            .rejects.toThrow(/--output names one bundle directory.*backend, admin/);
        expect(buildBundle).not.toHaveBeenCalled();
    });

    it("builds the one app it is given, into the directory named from where it was typed", async () => {
        twoApps();
        const sub = path.join(projectRoot, "backend");
        fs.mkdirSync(sub);
        process.chdir(sub);

        await buildCommand(["node", "corabase", "build", "backend", "--output", "out"]);

        expect(vi.mocked(buildBundle).mock.calls[0][0]).toMatchObject({ outDir: path.join(sub, "out") });
    });
});

describe("the build summary line", () => {
    /** Every `console.log` argument of one build, joined. */
    async function summary(schemaVersion: string): Promise<string> {
        manifest("managed");
        vi.mocked(buildBundle).mockResolvedValueOnce({
            outDir: path.join(projectRoot, "dist-bundle"),
            tableCount: 0,
            manifest: {
                bundleFormat: 2,
                runtime: { range: "^1", builtAgainst: "1.4.2", contract: 1 },
                schemaVersion,
                app: "backend",
                kind: "backend",
                entry: {},
                hooks: { native: false },
                deps: { declared: {} },
                build: { cli: "0.11.0", node: "22", createdAt: "2026-07-24T00:00:00Z" }
            },
            vendor: { vendored: false },
            release: () => undefined
        });
        await buildCommand(["node", "corabase", "build"]);
        const printed = vi.mocked(console.log).mock.calls.map(c => String(c[0]));
        return printed.find(line => line.includes("table(s)")) ?? "";
    }

    it("omits the schema clause for a headless build, rather than dangling", async () => {
        // A headless project's manifest carries `schemaVersion: ""` — its API is
        // introspected at boot — and the line interpolated it anyway, ending in
        // `0 table(s), schema ` with nothing after it. That reads as a
        // value that failed to render.
        expect(await summary("")).toMatchInlineSnapshot(`"    0 table(s)"`);
    });

    it("still names the schema when there is one", async () => {
        expect(await summary("v1")).toMatchInlineSnapshot(`"    0 table(s), schema v1"`);
    });
});

/**
 * `corabase build` writes `rebase.resources.json`, which is committed — a host
 * reads it to provision what the project declares, and `corabase resources
 * --check` holds it to the config — and said nothing, so the first build of a
 * scaffold left `?? rebase.resources.json` in `git status` with no word on what
 * to do with it.
 */
describe("the resource graph a build writes", () => {
    const printed = (): string => vi.mocked(console.log).mock.calls.map(c => String(c[0])).join("\n");

    it("says to commit it when the build changed it, and only then", async () => {
        manifest("managed");
        await buildCommand(["node", "corabase", "build"]);
        expect(fs.existsSync(path.join(projectRoot, "rebase.resources.json"))).toBe(true);
        expect(printed()).toMatch(/rebase\.resources\.json updated — commit it/);

        vi.mocked(console.log).mockClear();
        await buildCommand(["node", "corabase", "build"]);
        expect(printed()).not.toContain("rebase.resources.json");
    });
});

/**
 * The command a custom runtime is told to run has to be one that works.
 *
 * It was `docker build -f <dockerfile> .` for every project, with the `.` a
 * guess and `context` validated, stored, and read by nothing. For the reference
 * project the guess is wrong: `app/backend/Dockerfile` copies `pnpm-lock.yaml`
 * and `pnpm-workspace.yaml`, which live at the monorepo root, so the command
 * died on its first instruction — while `infra/cloudbuild.yaml`, the deploy
 * that does work, had always said `-f app/backend/Dockerfile .` from the root.
 *
 * Asserted on the text because the text is the whole feature: nothing here runs
 * docker, so a wrong path has no other symptom until somebody pastes it.
 */
describe("the docker build command printed for a custom runtime", () => {
    it("builds in place when the context is the project", () => {
        expect(dockerBuildHint("/repo", "backend", { dockerfile: "backend/Dockerfile" }, getPMCommands("npm")))
            .toEqual([
                "    npm run build -w backend  then  docker build -f backend/Dockerfile ."
            ]);
    });

    it("re-expresses the Dockerfile against a context above the project", () => {
        // `-f` resolves against the working directory, not the context, so the
        // path that is right from `app/` is wrong from the root. Printing the
        // declared path unchanged is what made the old line unfixable for one
        // of the two.
        expect(dockerBuildHint("/repo/app", "backend", {
            dockerfile: "backend/Dockerfile",
            context: ".."
        }, getPMCommands("npm"))).toEqual([
            "    npm run build -w backend",
            "    cd .. && docker build -f app/backend/Dockerfile ."
        ]);
    });

    it("offers no command when the Dockerfile sits outside its own context", () => {
        // Legal to docker and useless: nothing the Dockerfile COPYs is in the
        // context. A command here would fail on a line the reader did not write.
        expect(dockerBuildHint("/repo", "backend", {
            dockerfile: "backend/Dockerfile",
            context: "frontend"
        }, getPMCommands("npm"))).toEqual([
            "    npm run build -w backend",
            "    ⚠ backend/Dockerfile is outside the build context (frontend) — nothing it COPYs is reachable.",
            "      Widen \"context\" in corabase.json, or move the Dockerfile inside it."
        ]);
    });
});
