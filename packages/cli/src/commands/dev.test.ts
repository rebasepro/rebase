/**
 * Tests for the dev command's deterministic port logic.
 *
 * These verify that `getProjectPort` produces stable, non-colliding ports
 * and that the port resolution strategy (flag → env → file → hash) works
 * correctly.
 *
 * They used to reproduce `getProjectPort` locally, on the grounds that it was
 * not exported — so every assertion exercised the copy in this file and dev.ts
 * could have been deleted without a failure. `resolveStartPort`, which the
 * docblock claimed to cover, was never called at all. Both are exported now and
 * imported here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import { createRequire } from "module";
import net from "net";
import os from "os";
import path from "path";

import { execa } from "execa";

import { getProjectPort } from "../utils/dev-server";
import { appBannerLines, backendWatchCommand, DEV_FLAGS, DEV_PORT_FILENAME, databaseBannerValue, devCommand, devRestartTrigger, devServedSiteUrl, devStaticShape, devWatchArgs, devWatchIncludes, envFileHiddenFromTsx, needsStaleSchemaPreflight, pathWithinApp, pinnedPortRefusal, readEnvValue, devSwitchesMcpOn, mcpMountedUrl, mcpBannerLines, resolveStartPort, portMovedNotice, SCAFFOLD_DEFAULT_PORT, schemaPushArgv, START_PORT_SOURCE_LABELS } from "./dev";
import type { PreparedDatabase } from "../dev-db/prepare";
import { validateManifest } from "../manifest";

/**
 * `cora dev` must notice a function or cron that did not exist when it
 * started.
 *
 * tsx restarts on changes to what the entrypoint imports, and the runtime does
 * not import these — it scans their directories at boot. So a brand-new
 * `backend/functions/new.ts` was invisible until somebody restarted by hand,
 * which is the opposite of what a watch mode is for. (The flag once meant to
 * watch such a directory, `--watch=<glob>`, is not a tsx flag at all, so tsx
 * dropped it and the directory was never watched.) The schema directory and
 * the backend modules beside it are imported, so tsx tracks those itself.
 */
describe("devWatchIncludes", () => {
    const paths = {
        CORABASE_DEV_FUNCTIONS: "backend/functions",
        CORABASE_DEV_CRONS: "backend/crons"
    };

    it("watches the functions and crons directories, absolute", () => {
        expect(devWatchIncludes("/srv/app", paths)).toEqual([
            path.join("/srv/app", "backend", "functions"),
            path.join("/srv/app", "backend", "crons")
        ]);
    });

    it("honours a manifest that moved the directories", () => {
        expect(devWatchIncludes("/srv/app", {
            CORABASE_DEV_FUNCTIONS: "services/api/handlers",
            CORABASE_DEV_CRONS: "services/api/schedules"
        })).toEqual([
            path.join("/srv/app", "services", "api", "handlers"),
            path.join("/srv/app", "services", "api", "schedules")
        ]);
    });

    it("drops an entry the manifest did not resolve", () => {
        expect(devWatchIncludes("/srv/app", { CORABASE_DEV_FUNCTIONS: "backend/functions" }))
            .toEqual([path.join("/srv/app", "backend", "functions")]);
    });
});

/**
 * One save of a schema file, one backend restart.
 *
 * The runtime `import()`s the schema, so tsx tracked it as a dependency and
 * restarted the moment a file was saved — before dev had regenerated
 * `schema.generated.ts`. That boot logged "schema.generated.ts no longer
 * describes the database … Run `cora schema generate`" (the command dev was
 * running at that moment), and the regeneration then rewrote the file and
 * restarted the backend a second time. The schema directory is dev's to
 * react to: tsx is told to leave it alone, and dev restarts the backend once,
 * after the regeneration, through a trigger file tsx watches.
 */
describe("devWatchArgs", () => {
    const paths = { CORABASE_DEV_FUNCTIONS: "backend/functions", CORABASE_DEV_CRONS: "backend/crons" };

    it("hands the schema directory to dev, and watches the trigger instead", () => {
        const args = devWatchArgs("/srv/app", paths, "entry.mjs", "/tmp/corabase-dev/x/restart");
        const pairs = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
        expect(pairs("--exclude")).toContain("/srv/app/backend/schema/**");
        expect(pairs("--include")).toContain("/tmp/corabase-dev/x/restart");
        // backend/resources.ts and the rest are imported, so tsx restarts on them itself.
        expect(pairs("--exclude")).not.toContain("/srv/app/backend/**");
        expect(args.at(-1)).toBe("entry.mjs");
        expect(args[0]).toBe("watch");
        // tsx stops reading its own flags at the first one it does not know and
        // hands the rest to Node ("node: bad option: --include").
        expect(args.lastIndexOf("--include")).toBeLessThan(args.indexOf("--conditions"));
        expect(args.indexOf("--exclude")).toBeLessThan(args.indexOf("--conditions"));
    });

    it("leaves the schema to tsx when there is no trigger it could watch", () => {
        const args = devWatchArgs("/srv/app", paths, "entry.mjs", null);
        const excludes = args.flatMap((a, i) => (a === "--exclude" ? [args[i + 1]] : []));
        expect(excludes).not.toContain("/srv/app/backend/schema/**");
    });

    /**
     * tsx applies its default ignores relative to its cwd, `backend/`, so they
     * never reached a sibling directory: chokidar crawled the old config
     * package's `node_modules` before the first spawn (17 s in the monorepo's
     * example app) and restarted the backend on every install there, and on a
     * `.DS_Store`. A functions directory the manifest moves outside `backend/`
     * is that sibling now.
     */
    it("gives every included directory tsx's default ignores, as absolute globs", () => {
        for (const trigger of ["/tmp/corabase-dev/x/restart", null]) {
            const args = devWatchArgs("/srv/app", paths, "entry.mjs", trigger);
            const excludes = args.flatMap((a, i) => (a === "--exclude" ? [args[i + 1]] : []));
            for (const dir of devWatchIncludes("/srv/app", paths)) {
                const root = dir.split(path.sep).join("/");
                expect(excludes).toEqual(expect.arrayContaining([
                    `${root}/**/{node_modules,bower_components,vendor}/**`,
                    `${root}/**/.*/**`,
                    `${root}/**/.*`
                ]));
            }
            expect(args.lastIndexOf("--exclude")).toBeLessThan(args.indexOf("--conditions"));
        }
    });

    it("does not restart on dependency churn or a dotfile in a directory outside backend/, under the real tsx", async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "corabase-dev-watch-scope-")));
        const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
        const moved = { CORABASE_DEV_FUNCTIONS: "services/functions" };
        try {
            const dependency = path.join(root, "services", "functions", "node_modules", "dep", "index.js");
            fs.mkdirSync(path.dirname(dependency), { recursive: true });
            fs.writeFileSync(dependency, "module.exports = 1;\n");
            const handler = path.join(root, "services", "functions", "hello.ts");
            fs.writeFileSync(handler, "export default {};\n");
            fs.mkdirSync(path.join(root, "backend"));
            const boots = path.join(root, "boots.log");
            fs.writeFileSync(path.join(root, "backend", "entry.mjs"), [
                "import fs from 'node:fs';",
                `fs.appendFileSync(${JSON.stringify(boots)}, 'boot\\n');`,
                "setInterval(() => {}, 1000);"
            ].join("\n"));

            const count = () => (fs.existsSync(boots) ? fs.readFileSync(boots, "utf8").split("\n").filter(Boolean).length : 0);
            const waitFor = async (n: number) => {
                for (let i = 0; i < 100 && count() < n; i++) await new Promise(r => setTimeout(r, 100));
                return count();
            };

            const { execa } = await import("execa");
            const child = execa(process.execPath, [tsxCli, ...devWatchArgs(root, moved, "entry.mjs", null)], { cwd: path.join(root, "backend"), reject: false });
            try {
                expect(await waitFor(1), "tsx never ran the entry").toBe(1);
                await new Promise(r => setTimeout(r, 500));
                fs.appendFileSync(dependency, "module.exports = 2;\n");
                fs.writeFileSync(path.join(root, "services", "functions", ".DS_Store"), "x");
                fs.mkdirSync(path.join(root, "services", "functions", "node_modules", ".vite-temp"));
                fs.writeFileSync(path.join(root, "services", "functions", "node_modules", ".vite-temp", "vite.config.mjs.timestamp-1.mjs"), "x");
                await new Promise(r => setTimeout(r, 1500));
                expect(count(), "tsx restarted on a write it was never meant to watch").toBe(1);

                // A real edit there still restarts the backend.
                fs.appendFileSync(handler, "export const touched = true;\n");
                expect(await waitFor(2)).toBe(2);
            } finally {
                child.kill("SIGTERM");
                await child;
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);

    /**
     * Under `cora dev`, an `.env` edit restarted Vite and not the backend:
     * the server reads the file at boot, tsx watches only what the entry
     * imports, and `STORAGE_PATH__MEDIA` had no effect until a watched file
     * changed.
     */
    it("watches the project's .env, and restarts on an edit to it, under the real tsx", async () => {
        expect(devWatchArgs("/srv/app", paths, "entry.mjs", null, "/srv/app/.env"))
            .toEqual(expect.arrayContaining(["--include", "/srv/app/.env"]));

        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "corabase-dev-watch-env-")));
        const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
        try {
            fs.mkdirSync(path.join(root, "backend"));
            const envFile = path.join(root, ".env");
            fs.writeFileSync(envFile, "STORAGE_PATH__MEDIA=./uploads/media\n");
            const boots = path.join(root, "boots.log");
            fs.writeFileSync(path.join(root, "backend", "entry.mjs"), [
                "import fs from 'node:fs';",
                `fs.appendFileSync(${JSON.stringify(boots)}, 'boot\\n');`,
                "setInterval(() => {}, 1000);"
            ].join("\n"));

            const count = () => (fs.existsSync(boots) ? fs.readFileSync(boots, "utf8").split("\n").filter(Boolean).length : 0);
            const waitFor = async (n: number) => {
                for (let i = 0; i < 100 && count() < n; i++) await new Promise(r => setTimeout(r, 100));
                return count();
            };

            const { execa } = await import("execa");
            const child = execa(process.execPath, [tsxCli, ...devWatchArgs(root, {}, "entry.mjs", null, envFile)], { cwd: path.join(root, "backend"), reject: false });
            try {
                expect(await waitFor(1), "tsx never ran the entry").toBe(1);
                // The watcher is ready a moment after the first boot.
                await new Promise(r => setTimeout(r, 1500));
                fs.writeFileSync(envFile, "STORAGE_PATH__MEDIA=./elsewhere\n");
                expect(await waitFor(2), "an .env edit did not restart the backend").toBe(2);
            } finally {
                child.kill("SIGTERM");
                await child;
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);

    it("knows which .env tsx cannot see: one inside backend/, under its dotfile ignore", () => {
        expect(envFileHiddenFromTsx("/srv/app/backend/.env", "/srv/app/backend")).toBe(true);
        expect(envFileHiddenFromTsx("/srv/app/.env", "/srv/app/backend")).toBe(false);
    });

    it("puts the trigger where tsx is willing to watch it", () => {
        // tsx ignores every path with a dot-named segment, so a trigger under
        // `.corabase/` would never fire and the backend would never restart.
        const trigger = devRestartTrigger("/srv/app");
        expect(trigger).not.toBeNull();
        expect(trigger!.split(path.sep).filter(Boolean).some(segment => segment.startsWith("."))).toBe(false);
        expect(devRestartTrigger("/srv/app")).toBe(trigger);
        expect(devRestartTrigger("/srv/other")).not.toBe(trigger);
    });

    it("restarts once on the trigger and not on a schema save, under the real tsx", async () => {
        // The arguments are only half of it: the claim is about what tsx does
        // with them — that `--exclude` beats its own dependency tracking — so
        // run it.
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "corabase-dev-watch-")));
        // Resolved the way `dev-crash-marker.test.ts` does it. tsx is the
        // root's devDependency, not this package's, so a clean install has no
        // `packages/cli/node_modules/.bin/tsx`: spawning that path failed, and
        // `reject: false` turned the failure into "no boot".
        const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
        try {
            fs.mkdirSync(path.join(root, "backend", "schema"), { recursive: true });
            const collection = path.join(root, "backend", "schema", "posts.mjs");
            fs.writeFileSync(collection, "export const posts = { slug: 'posts' };\n");
            const boots = path.join(root, "boots.log");
            fs.writeFileSync(path.join(root, "backend", "entry.mjs"), [
                "import fs from 'node:fs';",
                "import { pathToFileURL } from 'node:url';",
                `await import(pathToFileURL(${JSON.stringify(collection)}).href);`,
                `fs.appendFileSync(${JSON.stringify(boots)}, 'boot\\n');`,
                "setInterval(() => {}, 1000);"
            ].join("\n"));
            const trigger = path.join(root, "trigger", "restart");
            fs.mkdirSync(path.dirname(trigger));
            fs.writeFileSync(trigger, "0");

            const count = () => (fs.existsSync(boots) ? fs.readFileSync(boots, "utf8").split("\n").filter(Boolean).length : 0);
            const waitFor = async (n: number) => {
                for (let i = 0; i < 100 && count() < n; i++) await new Promise(r => setTimeout(r, 100));
                return count();
            };

            const { execa } = await import("execa");
            const child = execa(process.execPath, [tsxCli, ...devWatchArgs(root, {}, "entry.mjs", trigger)], { cwd: path.join(root, "backend"), reject: false });
            try {
                expect(await waitFor(1), "tsx never ran the entry").toBe(1);
                await new Promise(r => setTimeout(r, 500));
                fs.appendFileSync(collection, "export const touched = true;\n");
                await new Promise(r => setTimeout(r, 1500));
                expect(count(), "tsx restarted on a schema save").toBe(1);

                fs.writeFileSync(trigger, String(Date.now()));
                expect(await waitFor(2)).toBe(2);
            } finally {
                child.kill("SIGTERM");
                await child;
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);
});

/**
 * One driver process for the schema on a `cora dev` start, not two.
 *
 * Dev regenerates `schema.generated.ts` before the database, then used to run
 * the driver's `schema stale --fix` too — which compares that file against the
 * generator that wrote it a moment earlier, so it could only answer "nothing
 * stale", for ~0.6 s of every start. It still runs when there was nothing to
 * regenerate or the regeneration failed: then it is the only safety net.
 */
/**
 * The backend is spawned through a shell, which reads the line it is given as
 * it stands — so the tsx binary, which lives under the project directory, is
 * quoted as its arguments are.
 */
describe.skipIf(process.platform === "win32")("backendWatchCommand", () => {
    let root: string;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-dev-quote-"));
    });
    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("runs a tsx under a directory with a space, a quote and a $( ) in its name", async () => {
        const binDir = path.join(root, "My Projects", "it's $(touch pwned)", "node_modules", ".bin");
        fs.mkdirSync(binDir, { recursive: true });
        const tsx = path.join(binDir, "tsx");
        fs.writeFileSync(tsx, "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done\n", { mode: 0o755 });

        const command = backendWatchCommand(tsx, ["watch", "--include", path.join(root, "my config"), "entry.mjs"]);
        const { stdout } = await execa(command.file, command.args, { shell: true, cwd: root });

        expect(stdout.split("\n")).toEqual(["watch", "--include", path.join(root, "my config"), "entry.mjs"]);
        expect(fs.existsSync(path.join(root, "pwned"))).toBe(false);
    });
});

describe("needsStaleSchemaPreflight", () => {
    it("is skipped after a regeneration that succeeded", () => {
        expect(needsStaleSchemaPreflight("generated")).toBe(false);
    });

    it("still runs when the regeneration was skipped or failed", () => {
        expect(needsStaleSchemaPreflight("skipped")).toBe(true);
        expect(needsStaleSchemaPreflight("failed")).toBe(true);
    });
});

describe("getProjectPort", () => {
    it("returns a port in the range 3001–3999", () => {
        const paths = [
            "/Users/dev/project-a",
            "/Users/dev/project-b",
            "/home/user/apps/my-rebase-app",
            "/tmp/test",
            "C:\\Users\\dev\\my-app"
        ];

        for (const p of paths) {
            const port = getProjectPort(p);
            expect(port).toBeGreaterThanOrEqual(3001);
            expect(port).toBeLessThanOrEqual(3999);
        }
    });

    it("is deterministic — same path always returns same port", () => {
        const p = "/Users/francesco/rebase/app";
        expect(getProjectPort(p)).toBe(getProjectPort(p));
    });

    it("produces different ports for different directories", () => {
        const portA = getProjectPort("/Users/dev/project-alpha");
        const portB = getProjectPort("/Users/dev/project-beta");
        // Not guaranteed by a hash, but extremely likely for distinct strings
        expect(portA).not.toBe(portB);
    });

    it("handles deeply nested paths", () => {
        const port = getProjectPort("/a/very/deeply/nested/path/to/project");
        expect(port).toBeGreaterThanOrEqual(3001);
        expect(port).toBeLessThanOrEqual(3999);
    });

    it("handles single-character paths", () => {
        const port = getProjectPort("/");
        expect(port).toBeGreaterThanOrEqual(3001);
        expect(port).toBeLessThanOrEqual(3999);
    });
});

describe("port collision resistance", () => {
    it("produces at least 50 unique ports from 100 random-looking paths", () => {
        const ports = new Set<number>();
        for (let i = 0; i < 100; i++) {
            ports.add(getProjectPort(`/Users/dev/project-${i}`));
        }
        // With 999 possible values and 100 inputs, collisions are possible
        // but having fewer than 50 unique values would indicate a broken hash
        expect(ports.size).toBeGreaterThan(50);
    });
});

describe("resolveStartPort", () => {

    let projectRoot: string;
    let savedPortEnv: string | undefined;

    beforeEach(() => {
        projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-dev-port-"));
        savedPortEnv = process.env.PORT;
        delete process.env.PORT;
    });

    afterEach(() => {
        if (savedPortEnv === undefined) delete process.env.PORT;
        else process.env.PORT = savedPortEnv;
        fs.rmSync(projectRoot, { recursive: true,
force: true });
    });

    const writePortFile = (port: string) =>
        fs.writeFileSync(path.join(projectRoot, DEV_PORT_FILENAME), port, "utf-8");

    it("falls back to the project hash when nothing else says otherwise", () => {
        expect(resolveStartPort(projectRoot)).toEqual({ port: getProjectPort(projectRoot), source: "derived" });
    });

    it("prefers the saved port file over the hash", () => {
        writePortFile("4321");
        expect(resolveStartPort(projectRoot)).toEqual({ port: 4321, source: "affinity" });
    });

    it("prefers PORT over the saved port file", () => {
        writePortFile("4321");
        process.env.PORT = "5555";
        expect(resolveStartPort(projectRoot)).toEqual({ port: 5555, source: "PORT" });
    });

    it("prefers the explicit flag over everything", () => {
        writePortFile("4321");
        process.env.PORT = "5555";
        expect(resolveStartPort(projectRoot, 6006)).toEqual({ port: 6006, source: "--port" });
    });

    it("ignores a port file holding an out-of-range or unparseable value", () => {
        const hashed = getProjectPort(projectRoot);
        for (const bad of ["0", "-1", "65536", "999999", "not-a-port", ""]) {
            writePortFile(bad);
            expect(resolveStartPort(projectRoot)).toEqual({ port: hashed, source: "derived" });
        }
    });

    it("tolerates trailing whitespace in the port file", () => {
        writePortFile("4321\n");
        expect(resolveStartPort(projectRoot)).toEqual({ port: 4321, source: "affinity" });
    });

    // The twin of the port-file case above. It was the branch without the
    // check: `PORT=oops` reached `parseInt` and came back `NaN`, which was
    // returned as the port to start from.
    it("ignores a PORT holding an out-of-range or unparseable value", () => {
        const hashed = getProjectPort(projectRoot);
        for (const bad of ["0", "-1", "65536", "999999", "not-a-port", "80.5", "  "]) {
            process.env.PORT = bad;
            const resolved = resolveStartPort(projectRoot);
            expect(Number.isInteger(resolved.port)).toBe(true);
            expect(resolved).toEqual({ port: hashed, source: "derived" });
        }
    });

    it("falls back to the port file, not the hash, when PORT is unusable", () => {
        writePortFile("4321");
        process.env.PORT = "not-a-port";
        expect(resolveStartPort(projectRoot)).toEqual({ port: 4321, source: "affinity" });
    });

    it("tolerates surrounding whitespace in PORT", () => {
        process.env.PORT = " 5555 ";
        expect(resolveStartPort(projectRoot)).toEqual({ port: 5555, source: "PORT" });
    });

    it("falls back to the hash when the project directory does not exist", () => {
        const missing = path.join(projectRoot, "gone");
        expect(resolveStartPort(missing)).toEqual({ port: getProjectPort(missing), source: "derived" });
    });
});

/**
 * The help is an instruction, so a flag it names has to exist.
 *
 * This page advertised `--port, -p` while the spec has only ever declared `-P`
 * — the same shape as the `auth` bug, where a `-p` that was documented and
 * undeclared was pushed into the positionals. Here it was silent rather than
 * destructive: `cora dev -p 4000`, typed straight off this page, started on
 * the project's default port and said nothing about the flag it ignored.
 */
describe("readEnvValue", () => {
    it("returns undefined for a variable that is set to nothing", () => {
        // The scaffold ships `VITE_API_URL=` empty and a commented line right
        // under it. The old `\\s*(.+?)\\s*$` let the leading `\\s*` eat the
        // newline, so this returned "# VITE_GOOGLE_CLIENT_ID=" — and every
        // first `cora dev` warned that a variable nobody had set was being
        // ignored.
        const env = [
            "VITE_API_URL=",
            "# VITE_GOOGLE_CLIENT_ID=",
            ""
        ].join("\n");

        expect(readEnvValue(env, "VITE_API_URL")).toBeUndefined();
    });

    it("reads a value on its own line", () => {
        expect(readEnvValue("PORT=3001\nNODE_ENV=development\n", "PORT")).toBe("3001");
    });

    it("strips surrounding quotes", () => {
        expect(readEnvValue('FRONTEND_URL="http://localhost:5173"\n', "FRONTEND_URL"))
            .toBe("http://localhost:5173");
    });

    it("is undefined for a key that is not there", () => {
        expect(readEnvValue("PORT=3001\n", "DATABASE_URL")).toBeUndefined();
    });

    it("does not read a commented-out line as a value", () => {
        // `# DATABASE_URL=…` is how the scaffold says "not this one".
        expect(readEnvValue("# DATABASE_URL=postgres://x\n", "DATABASE_URL")).toBeUndefined();
    });

    it("names the port the scaffold ships", () => {
        expect(SCAFFOLD_DEFAULT_PORT).toBe(3001);
    });
});

describe("the dev help and the dev flag spec", () => {
    it("advertises only short aliases the spec declares", async () => {
        const printed: string[] = [];
        const spy = vi.spyOn(console, "log").mockImplementation(message => {
            printed.push(String(message));
        });
        try {
            await devCommand(["node", "cora", "dev", "--help"]);
        } finally {
            spy.mockRestore();
        }

        // eslint-disable-next-line no-control-regex
        const help = printed.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
        const advertised = [...help.matchAll(/--[a-z-]+, (-[a-zA-Z])/g)].map(match => match[1]);

        expect(advertised.length).toBeGreaterThan(0);
        for (const alias of advertised) {
            expect(Object.keys(DEV_FLAGS)).toContain(alias);
        }
    });

    it("documents every flag the spec accepts", async () => {
        // The other direction, and the one that was broken: `--database-url`
        // and `--docker` were both accepted and neither appeared in --help, so
        // the only way to learn that `dev` can use your own Postgres was to
        // read resolve.ts.
        const printed: string[] = [];
        const spy = vi.spyOn(console, "log").mockImplementation(message => {
            printed.push(String(message));
        });
        try {
            await devCommand(["node", "cora", "dev", "--help"]);
        } finally {
            spy.mockRestore();
        }

        // eslint-disable-next-line no-control-regex
        const help = printed.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
        const longFlags = Object.entries(DEV_FLAGS)
            .filter(([name, spec]) => name.startsWith("--") && typeof spec !== "string")
            .map(([name]) => name);

        expect(longFlags).toEqual(expect.arrayContaining(["--docker", "--database-url"]));
        for (const flag of longFlags) {
            expect(help, `${flag} is accepted by the parser but missing from --help`).toContain(flag);
        }
    });

    it.each(["--generate", "-g", "--generate=true", "--generate=1"])("refuses the removed %s by name, not as a typo", async (flag) => {
        // What it switched on is the default now. A generic "unknown option"
        // would send the reader hunting for the right spelling of a flag that
        // no longer has one.
        await expect(devCommand(["node", "cora", "dev", flag]))
            .rejects.toThrow(/--generate` is gone.*Drop the flag/s);
    });

    // Off is not the removed flag asked for: no "is gone", only the refusal
    // any undeclared flag gets.
    it("does not read --generate=false as asking for the removed flag", async () => {
        const refused = await devCommand(["node", "cora", "dev", "--generate=false"]).catch((error: unknown) => error);
        expect(String(refused)).not.toContain("is gone");
        expect(String(refused)).toContain("has no option --generate");
    });

    it("names only corabase.json keys the manifest carries", async () => {
        // "Which database" listed `devDatabase: "docker"` in corabase.json as
        // rung 5. The manifest never modelled the key and no caller read it,
        // so a project that set it got the managed database anyway.
        const printed: string[] = [];
        const spy = vi.spyOn(console, "log").mockImplementation(message => {
            printed.push(String(message));
        });
        try {
            await devCommand(["node", "cora", "dev", "--help"]);
        } finally {
            spy.mockRestore();
        }

        // eslint-disable-next-line no-control-regex
        const help = printed.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
        for (const [, key, value] of help.matchAll(/(\w+): "([^"]*)"\)? in corabase\.json/g)) {
            const { manifest } = validateManifest({ corabase: "^1", apps: {}, [key]: value });
            expect(manifest && key in manifest, `--help names "${key}" in corabase.json, which the manifest drops`).toBe(true);
        }
        expect(help).not.toContain("devDatabase");
    });

    it("reads --no-db in exactly one place", () => {
        // The flag used to be read twice: once to disable the preflight, once
        // not at all for the managed database, which starts on the *other*
        // branch. So `cora dev --no-db` wrote .corabase/pglite/, booted a
        // daemon and served against it — the one database a scaffolded project
        // would otherwise get, started by the flag that asks for none. Two
        // reads of the same flag are two things that have to agree; one is not.
        const source = fs.readFileSync(
            path.join(import.meta.dirname, "dev.ts"),
            "utf8"
        );

        const reads = source.match(/args\["--no-db"\]/g) ?? [];
        expect(reads).toHaveLength(1);
        expect(source).toContain("const noDb =");
    });

    it("names every rung of the port ladder, and which PORT is read", async () => {
        // `getting-started/configuration.md` said `cora dev` ignores `PORT`.
        // It is precedence rung 2 — for a `PORT` in the *shell*; a `PORT` in
        // `.env` really is ignored, because the port is resolved before the
        // file is loaded. Neither the doc nor this page distinguished the two,
        // so both readings of the sentence were available and one was wrong.
        const printed: string[] = [];
        const spy = vi.spyOn(console, "log").mockImplementation(message => {
            printed.push(String(message));
        });
        try {
            await devCommand(["node", "cora", "dev", "--help"]);
        } finally {
            spy.mockRestore();
        }

        // eslint-disable-next-line no-control-regex
        const help = printed.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
        expect(help).toContain("Which port");
        expect(help).toContain("PORT");
        expect(help).toContain("in the shell environment");
        expect(help).toContain(".corabase-dev-port");
        // The distinction the doc was missing, stated where the flag is read.
        expect(help).toMatch(/PORT.* in the project's \.env is .*not.* read here/);
    });

    it("has a banner label for every rung the resolver can return", () => {
        // The labels are what the start banner prints after the port. A rung
        // added without one would print `undefined` next to the number.
        const source = fs.readFileSync(path.join(import.meta.dirname, "dev.ts"), "utf8");
        const declared = source.match(/export type StartPortSource = ([^;]+);/);
        expect(declared).not.toBeNull();
        const rungs = [...declared![1].matchAll(/"([^"]+)"/g)].map(match => match[1]);

        expect(rungs).toEqual(expect.arrayContaining(["--port", "PORT", "derived"]));
        for (const rung of rungs) {
            expect(START_PORT_SOURCE_LABELS[rung as keyof typeof START_PORT_SOURCE_LABELS]).toBeTruthy();
        }
    });

    it("no longer claims a docker-compose db service is started first", async () => {
        // It is started only for `--docker`, or for a DATABASE_URL that already
        // points at this machine. A scaffolded project sets neither and runs on
        // the managed database, so the old description described a path the
        // documented first run never takes.
        const printed: string[] = [];
        const spy = vi.spyOn(console, "log").mockImplementation(message => {
            printed.push(String(message));
        });
        try {
            await devCommand(["node", "cora", "dev", "--help"]);
        } finally {
            spy.mockRestore();
        }

        // eslint-disable-next-line no-control-regex
        const help = printed.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
        expect(help).not.toContain("service is started first");
        expect(help).toContain("the managed development database");
    });
});

describe("portMovedNotice", () => {
    /**
     * The banner prints `↳ PORT = 3014` before the server binds, because the
     * backend's environment is fixed when it spawns. When the port is taken the
     * server moves and says so — and the banner is then wrong, with the true
     * number appearing in a `[backend]` line a hundred lines of DDL later.
     */
    it("reads both ports out of the backend's own warning", () => {
        expect(portMovedNotice("⚠️ [WARN] Port 4017 is in use — trying 4018."))
            .toEqual({ from: "4017", to: "4018" });
    });

    it("reads it through the colour the logger writes", () => {
        expect(portMovedNotice("[33m⚠️ Port 3013 is in use — trying 3014.[0m"))
            .toEqual({ from: "3013", to: "3014" });
    });

    it("says nothing about the last port, which is not a move", () => {
        // "Port N is in use, and it was the last one to try." — there is no new
        // number to correct the banner with.
        expect(portMovedNotice("Port 3013 is in use, and it was the last one to try.")).toBeNull();
    });

    it("says nothing about an ordinary log line", () => {
        expect(portMovedNotice("Server running at http://localhost:3001")).toBeNull();
        expect(portMovedNotice("[INFO] Port scanning is disabled")).toBeNull();
    });
});

describe("schemaPushArgv", () => {
    /**
     * The first `cora dev --docker` of a fresh scaffold used to start the
     * container and then kill itself. The push ran in-process with
     * `["node", "cora","db","push"]` — an argv naming no database — so
     * `runDriverDbCommand` re-resolved from a `.env` whose `DATABASE_URL` is
     * commented out, decided "managed PGlite", and refused a command that was
     * never meant for PGlite. The container it had just started was two lines
     * above in the same transcript.
     */
    it("names the database the preflight resolved", () => {
        const url = "postgresql://cora_app:pw@127.0.0.1:5435/corabase";

        expect(schemaPushArgv(url)).toEqual(["node", "cora", "db", "push", "--database-url", url]);
    });

    it("says nothing when there is no database to name", () => {
        // `ensureDevDatabase` never reaches a push in this state; the argv stays
        // the plain one rather than carrying an empty flag value.
        expect(schemaPushArgv(undefined)).toEqual(["node", "cora", "db", "push"]);
    });

    it("keeps the argv shape every command in this CLI receives", () => {
        // The driver slices the process argument vector, so the first two
        // entries are not decoration.
        expect(schemaPushArgv("postgres://u@127.0.0.1:5432/db").slice(0, 2)).toEqual(["node", "cora"]);
    });
});

describe("the ↳ Database banner line", () => {
    /**
     * The boot this line introduces writes DDL. Until it named an address, the
     * only output that ever did was a *failed* connection: a successful boot
     * against `postgresql://app:pw@127.0.0.1:3141/appdb` mentioned neither 3141
     * nor `appdb` anywhere in 126 lines.
     */
    const external = (url: string): PreparedDatabase => ({
        database: { kind: "external", url, source: "environment" },
        env: {},
        description: "your database (DATABASE_URL in the environment)"
    });

    it("names the host, the port and the database for an external URL", () => {
        const line = databaseBannerValue(external("postgresql://app:sweep14@127.0.0.1:3141/appdb"));

        expect(line).toContain("127.0.0.1:3141/appdb");
        // The one thing that must never be on a banner.
        expect(line).not.toContain("sweep14");
    });

    it("omits a port the URL does not state", () => {
        expect(databaseBannerValue(external("postgres://u@db.example.com/appdb")))
            .toContain("db.example.com/appdb");
    });

    it("names the socket directory when the DSN has no host", () => {
        expect(databaseBannerValue(external("postgresql:///appdb?host=/var/run/postgresql")))
            .toContain("/var/run/postgresql/appdb");
    });

    it("names the daemon's port for the managed database", () => {
        // The managed DSN is in the environment the child gets, not on the
        // `DevDatabase` — which is why this line could not say where PGlite was.
        const line = databaseBannerValue({
            database: { kind: "managed", source: "managed" },
            env: { DATABASE_URL: "postgresql://postgres@127.0.0.1:5433/postgres?sslmode=disable" },
            description: "the managed development database (PGlite)"
        });

        expect(line).toContain("PGlite");
        expect(line).toContain("127.0.0.1:5433");
    });

    it("says what --no-db left the backend with", () => {
        expect(databaseBannerValue(null)).toContain("--no-db");
    });

    it("falls back to provenance alone when the DSN will not parse", () => {
        // A wrong address is worse than a missing one.
        expect(databaseBannerValue(external("not a url")))
            .toBe("your database (DATABASE_URL in the environment)");
    });

    it("says nothing extra for a --docker project with no compose file", () => {
        expect(databaseBannerValue({
            database: { kind: "docker", source: "docker", url: null },
            env: {},
            description: "Postgres in Docker"
        })).toBe("Postgres in Docker");
    });
});

describe("pinnedPortRefusal", () => {
    /**
     * `--port` used to be advice. `resolveStartPort` returned the number, the
     * banner printed it, and the server walked past the collision to the next
     * free port — so with a backend already on 3140, `cora dev --port 3140`
     * announced 3140, served on 3142, and a `curl localhost:3140` answered 200
     * from the *other* project. Dev ports are derived per project, which is
     * exactly why the number somebody types is so often another Corabase backend.
     */
    const servers: net.Server[] = [];

    afterEach(async () => {
        await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(() => r()))));
    });

    /** A listening server, and the port it took. */
    async function occupy(): Promise<number> {
        const server = net.createServer();
        servers.push(server);
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("no port");
        return address.port;
    }

    async function freePort(): Promise<number> {
        const port = await occupy();
        const server = servers.pop()!;
        await new Promise<void>(r => server.close(() => r()));
        return port;
    }

    it("refuses a pinned port something is answering on, and names it", async () => {
        const occupied = await occupy();

        const refusal = await pinnedPortRefusal(occupied, true);

        expect(refusal).toContain(String(occupied));
        expect(refusal).toContain("--port");
    });

    it("says nothing when the port was derived — that one still walks", async () => {
        const occupied = await occupy();

        expect(await pinnedPortRefusal(occupied, false)).toBeNull();
    });

    it("says nothing about a pinned port that is free", async () => {
        expect(await pinnedPortRefusal(await freePort(), true)).toBeNull();
    });
});

/**
 * The banner's app lines, for projects whose apps are not all on the project's
 * own host.
 *
 * `cora dev` runs one frontend — Vite in `frontend/`, at the root of a
 * localhost port — whatever address the manifest declares for it. The banner
 * used to build the CMS line by appending the declared value to the local URL,
 * which for an app on its own hostname prints
 * `http://localhost:5173https://admin.example.com`: a URL that is neither.
 */
describe("the banner's app lines", () => {
    const LOCAL = "http://localhost:5173";
    const API = "http://localhost:3001";
    const root = "/work/project";
    const frontendDir = path.join(root, "frontend");

    function shapeOf(apps: Record<string, unknown>): ReturnType<typeof devStaticShape> {
        const { manifest, issues } = validateManifest({ corabase: "^1", apps });
        expect(issues).toEqual([]);
        if (!manifest) throw new Error("the fixture manifest did not validate");
        return devStaticShape(manifest, root, frontendDir);
    }

    /** Every value the box would print, so a test can say what must never appear. */
    const values = (lines: Array<[string, string]>): string[] => lines.map(([label, value]) => `${label}${value}`.trim());

    it("names a no-build static app as served by the backend, and never a built one", () => {
        // A plain HTML site was served by `cora start` and by nothing in `cora dev`.
        const shape = shapeOf({
            web: { type: "static", root: "web", output: "web", path: "/", spa: false },
            admin: { type: "static", root: "frontend", output: "frontend/dist", path: "/admin" }
        });
        expect(shape.servedByBackend).toEqual([{ appName: "web", path: "/" }]);
        // Emailed links land on that site, on the backend's port, not on the
        // `.env`'s FRONTEND_URL from an earlier setup.
        expect(devServedSiteUrl(shape, 3082)).toBe("http://localhost:3082");
        expect(devServedSiteUrl({ declaresStaticApp: true, servedByBackend: [{ appName: "site", path: "/site/" }] }, 3001)).toBe("http://localhost:3001/site");
        expect(devServedSiteUrl({ declaresStaticApp: true }, 3001)).toBeUndefined();
    });

    it("prints exactly what it always did for the scaffolded project", () => {
        // One app, at the root, and the whole of it is the CMS: the Admin line
        // is the CMS line, so there is no second one.
        const shape = shapeOf({ admin: { type: "static", root: "frontend", output: "frontend/dist", path: "/", cms: "/" } });
        expect(appBannerLines(LOCAL, API, shape)).toEqual([
            ["", ""],
            ["✦ Corabase is ready!", ""],
            ["➜ Admin: ", LOCAL],
            ["➜ API:   ", API]
        ]);
    });

    it("still points at a CMS mounted as one route of the running app", () => {
        const shape = shapeOf({ web: { type: "static", root: "frontend", output: "frontend/dist", path: "/", cms: "/admin" } });
        expect(appBannerLines(LOCAL, API, shape)).toContainEqual(["➜ CMS:   ", `${LOCAL}/admin`]);
    });

    it("prints a hostname app's local address and its deployed one, never glued together", () => {
        const shape = shapeOf({
            admin: { type: "static", root: "frontend", output: "frontend/dist", path: "https://admin.example.com", cms: "/" }
        });
        const lines = appBannerLines(LOCAL, API, shape);

        expect(lines).toContainEqual(["➜ Admin: ", LOCAL]);
        expect(values(lines)).toContain("https://admin.example.com when deployed");
        expect(values(lines).join("\n")).not.toMatch(/localhost:\d+https?:/);
        // The CMS is the whole app, so it is the Admin line and is not repeated.
        expect(lines.filter(([label]) => label.startsWith("➜ CMS"))).toEqual([]);
    });

    it("gives a CMS route on a hostname app both its addresses", () => {
        const shape = shapeOf({
            admin: { type: "static", root: "frontend", output: "frontend/dist", path: "https://admin.example.com", cms: "/cms" }
        });
        const lines = appBannerLines(LOCAL, API, shape);

        expect(lines).toContainEqual(["➜ CMS:   ", `${LOCAL}/cms`]);
        expect(values(lines)).toContain("https://admin.example.com/cms when deployed");
    });

    it("sends a CMS in an app `cora dev` does not run to where it is deployed, and says so", () => {
        // The dadaki shape: the site is `frontend/`, the admin is its own app on
        // its own hostname. A localhost CMS URL here would be answered by the
        // site's SPA fallback — the wrong app, looking like a broken CMS.
        const shape = shapeOf({
            web: { type: "static", root: "frontend", output: "frontend/dist", path: "/", spa: true },
            admin: { type: "static", root: "admin", output: "admin/dist", path: "https://admin.dadaki.com", cms: "/" }
        });
        const lines = appBannerLines(LOCAL, API, shape);

        expect(lines).toContainEqual(["➜ CMS:   ", "https://admin.dadaki.com"]);
        expect(values(lines)).toContain('(app "admin" — cora dev only starts frontend/)');
        expect(values(lines).filter(v => v.startsWith("➜ CMS")).join()).not.toContain("localhost");
    });

    it("does not offer a localhost URL for a CMS in another app, hostname or not", () => {
        const shape = shapeOf({
            web: { type: "static", root: "frontend", output: "frontend/dist", path: "/" },
            staff: { type: "static", root: "staff", output: "staff/dist", path: "/staff", cms: "/staff" }
        });
        expect(appBannerLines(LOCAL, API, shape)).toContainEqual(["➜ CMS:   ", "/staff"]);
    });

    it("prints an admin app declared at /admin at Vite's root, where `cora dev` serves it", () => {
        // `cora apps add admin` beside a site at `/` declares this shape.
        // `cora dev` runs the app with base "/", so `<vite>/admin` was a
        // route the admin's own router does not have.
        const shape = shapeOf({
            site: { type: "static", root: "site", output: "site", path: "/", spa: false },
            admin: { type: "static", root: "frontend", output: "frontend/dist", path: "/admin", cms: "/admin" }
        });
        expect(shape.cms?.localPath).toBe("/");
        const lines = appBannerLines(LOCAL, API, shape);
        expect(lines).toContainEqual(["➜ Admin: ", LOCAL]);
        expect(values(lines).join("\n")).not.toContain(`${LOCAL}/admin`);
    });

    it("prints a CMS route beneath an app's path relative to the app", () => {
        const shape = shapeOf({ admin: { type: "static", root: "frontend", output: "frontend/dist", path: "/admin", cms: "/admin/cms" } });
        expect(appBannerLines(LOCAL, API, shape)).toContainEqual(["➜ CMS:   ", `${LOCAL}/cms`]);
    });

    it("maps a CMS path into its app's own paths", () => {
        expect(pathWithinApp("/", "/")).toBe("/");
        expect(pathWithinApp("/admin", "/")).toBe("/admin");
        expect(pathWithinApp("/admin", "/admin")).toBe("/");
        expect(pathWithinApp("/admin/", "/admin/")).toBe("/");
        expect(pathWithinApp("/admin/cms", "/admin")).toBe("/cms");
        expect(pathWithinApp("/administer", "/admin")).toBe("/administer");
    });

    it("reads the CMS as the running frontend's when no declared app is `frontend/`", () => {
        // Which app serves it cannot be told, and the frontend that does run is
        // what the banner has always assumed.
        const shape = shapeOf({ web: { type: "static", root: "apps/web", output: "apps/web/dist", path: "/", cms: "/admin" } });
        expect(shape.cms?.servedLocally).toBe(true);
        expect(appBannerLines(LOCAL, API, shape)).toContainEqual(["➜ CMS:   ", `${LOCAL}/admin`]);
    });
});

describe("devSwitchesMcpOn", () => {
    it("switches /mcp on when nobody has decided", () => {
        expect(devSwitchesMcpOn({}, undefined)).toBe(true);
        expect(devSwitchesMcpOn({}, "PORT=3001\n# CORABASE_MCP_ENABLED=false\n")).toBe(true);
        expect(devSwitchesMcpOn({}, "CORABASE_MCP_ENABLED=\n")).toBe(true);
    });

    it("leaves a decision in .env to answer, false included: a variable it set would outrank the file", () => {
        expect(devSwitchesMcpOn({}, "CORABASE_MCP_ENABLED=false\n")).toBe(false);
        expect(devSwitchesMcpOn({}, "CORABASE_MCP_ENABLED=true\n")).toBe(false);
    });

    it("leaves a decision in the shell to answer", () => {
        expect(devSwitchesMcpOn({ CORABASE_MCP_ENABLED: "false" }, undefined)).toBe(false);
    });

    it("counts a decision spelled REBASE_MCP_ENABLED, the name before the rename", () => {
        expect(devSwitchesMcpOn({}, "REBASE_MCP_ENABLED=false\n")).toBe(false);
        expect(devSwitchesMcpOn({ REBASE_MCP_ENABLED: "false" }, undefined)).toBe(false);
        expect(devSwitchesMcpOn({}, "REBASE_MCP_ENABLED=\n")).toBe(true);
    });
});

describe("mcpMountedUrl", () => {
    const api = "http://localhost:3914";

    it("fills in the API's address when the dev server could not name its own yet", () => {
        expect(mcpMountedUrl("ℹ️ [INFO] MCP endpoint mounted at /mcp on this dev server's own address (OAuth at /api/oauth)", api))
            .toBe("http://localhost:3914/mcp");
    });

    it("keeps a configured public URL", () => {
        expect(mcpMountedUrl("ℹ️ [INFO] MCP endpoint mounted at https://admin.shop.com/mcp (OAuth at /api/oauth)", api))
            .toBe("https://admin.shop.com/mcp");
    });

    it("is undefined for any other line, so the banner shows MCP only once it mounted", () => {
        expect(mcpMountedUrl("[mcp] Surface enabled but CORABASE_PUBLIC_URL is not set — not mounting.", api)).toBeUndefined();
        expect(mcpMountedUrl("Server running at http://localhost:3914", api)).toBeUndefined();
    });
});

describe("mcpBannerLines", () => {
    it("lines up with either banner's API label", () => {
        const app = appBannerLines("http://localhost:5173", "http://localhost:3914", { declaresStaticApp: true });
        const [mcp, hint] = mcpBannerLines("http://localhost:3914/mcp", app);
        const api = app.find(([label]) => label.startsWith("➜ API:"));
        expect(mcp[0].length).toBe(api?.[0].length);
        expect(mcp).toEqual([expect.stringMatching(/^➜ MCP:\s+$/), "http://localhost:3914/mcp"]);
        expect(hint[1]).toContain("cora mcp connect");

        const headless: Array<[string, string]> = [["➜ API:      ", "http://localhost:3914"]];
        expect(mcpBannerLines("http://localhost:3914/mcp", headless)[0][0]).toBe("➜ MCP:      ");
    });
});
