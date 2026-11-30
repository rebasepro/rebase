/**
 * `corabase cloud deploy` on the bundle path, with the control plane stood in.
 *
 * What these hold: the source travels beside a backend bundle and is named in
 * the trigger; a source that cannot travel costs a warning and never the
 * deploy; `--no-source` and a static app send none; and a bundle the control
 * plane refuses as a downgrade says how to get past it.
 *
 * The bundle is prebuilt (`--bundle-dir`), so nothing here compiles a project;
 * the packing is the real `tar`.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("./context", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./context")>();
    return {
        ...actual,
        requireClient: vi.fn(),
        resolveProjectRef: vi.fn(async () => "proj_1")
    };
});

// Telemetry stood in, so a test can see which events a deploy records.
vi.mock("../../telemetry", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../telemetry")>();
    return { ...actual, recordEvent: vi.fn(async () => undefined) };
});

// The real builder unless a test says otherwise, so a test can see what it was asked for.
vi.mock("../../bundle", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../bundle")>();
    return { ...actual, buildBundle: vi.fn(actual.buildBundle) };
});

// The real derivation unless a test says otherwise, so one can hand the deploy a problem.
vi.mock("../../resources/derive", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../resources/derive")>();
    return { ...actual, deriveResourceGraph: vi.fn(actual.deriveResourceGraph) };
});

// The real upload unless a test says otherwise, so a test can see which archive it sent.
vi.mock("./bundle-deploy", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./bundle-deploy")>();
    return { ...actual, uploadBundle: vi.fn(actual.uploadBundle) };
});

import { createRebaseClient } from "@corabase/client";
import * as context from "./context";
import { fakeCloudClient, type InvokeAnswer } from "../../../test/helpers/cloud-client";
import { deployCommand } from "./deploy";
import { uploadBundle } from "./bundle-deploy";
import { buildBundle, UNVENDORED_COST, type BuildBundleResult } from "../../bundle";
import { deriveResourceGraph } from "../../resources/derive";
import { recordEvent } from "../../telemetry";

class Exited extends Error {
    constructor(readonly code: number) {
        super(`process.exit(${code})`);
    }
}

const SOURCE_ID = "0123456789abcdef0123456789abcdef";

let project: string;
let bundleDir: string;
let cwd: string;
let said: string[];
let invoke: Mock<InvokeAnswer>;
let requests: string[];
let contextArchive: Buffer | undefined;
let bundleArchive: Buffer | undefined;

function write(root: string, relative: string, content: string): void {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

function bundle(kind: "backend" | "static", deps: Record<string, unknown> = { declared: {} }): void {
    write(bundleDir, "manifest.json", JSON.stringify({
        bundleFormat: 3,
        runtime: { range: "^1", builtAgainst: "0.21.0", contract: 1 },
        schemaVersion: "v1:abc",
        app: kind === "backend" ? "backend" : "web",
        kind,
        hooks: { native: false },
        deps,
        build: { cli: "0.21.0", node: "22", createdAt: "2026-09-15T00:00:00Z" }
    }));
    write(bundleDir, "backend/schema/index.js", "export default {};\n");
}

/** Route the uploads; `sourceStatus` decides how the source one answers. */
function controlPlane(sourceStatus = 200): void {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        requests.push(url);
        if (url.includes("/deploy/bundle/upload")) {
            // A Blob read from disk, so the archive is never held to send it.
            bundleArchive = Buffer.from(await (init?.body as Blob).arrayBuffer());
            return new Response(JSON.stringify({ bundleId: "b1" }));
        }
        if (url.includes("/deploy/upload")) {
            // `--source`: the build context. Kept, so a test can read what left.
            contextArchive = Buffer.from(init?.body as Uint8Array);
            return new Response(JSON.stringify({ source: "gs://contexts/build-contexts/proj_1/c.tar.gz" }));
        }
        if (url.includes("/deploy/source/upload")) {
            return sourceStatus === 200
                ? new Response(JSON.stringify({ sourceId: SOURCE_ID }))
                : new Response("the archive store is down", { status: sourceStatus });
        }
        return new Response("not found", { status: 404 });
    }));
}

beforeEach(() => {
    vi.clearAllMocks();
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rebase-deploy-src-")));
    bundleDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rebase-deploy-bundle-")));
    write(project, "corabase.json", JSON.stringify({
        corabase: "^1",
        apps: {
            backend: { type: "backend", runtime: "managed" },
            web: { type: "static", root: "frontend", output: "frontend/dist", path: "/" }
        }
    }));
    write(project, "backend/src/index.ts", "export {};\n");
    write(project, ".env", "SECRET=never\nVITE_API_URL=http://localhost:3001\n");
    write(project, "frontend/.env.production", "VITE_TITLE=Shop\n");
    cwd = process.cwd();
    process.chdir(project);

    said = [];
    requests = [];
    contextArchive = undefined;
    bundleArchive = undefined;
    const capture = (...args: unknown[]) => { said.push(args.map(String).join(" ")); };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    vi.spyOn(process, "exit").mockImplementation((code) => {
        throw new Exited(Number(code ?? 0));
    });
    context.setJsonModeForTest(false);

    invoke = vi.fn(async () => ({ success: true, deployment: { id: "d1" }, managed: true }));
    vi.mocked(context.requireClient).mockResolvedValue({
        client: fakeCloudClient({
            session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
            collection: () => ({ findById: async () => undefined, find: async () => ({ data: [] }) }),
            invoke
        }),
        url: "https://cp.example"
    });
});

afterEach(() => {
    process.chdir(cwd);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(bundleDir, { recursive: true, force: true });
});

function deploy(...flags: string[]): Promise<void> {
    return deployCommand(["node", "corabase", "cloud", "deploy", "--bundle", "--bundle-dir", bundleDir, "--no-follow", ...flags], "shop");
}

/** The body the deploy trigger was sent. */
function triggered(): Record<string, unknown> {
    // Only the trigger: the deploy also asks the control plane for its base
    // domain, to say where the app will answer.
    const deploys = invoke.mock.calls.filter(([name]) => name === "deploy");
    expect(deploys).toHaveLength(1);
    return deploys[0][1] as Record<string, unknown>;
}

describe("a backend bundle deploy", () => {
    it("uploads the source and names it in the trigger", async () => {
        bundle("backend");
        controlPlane();

        await deploy();

        expect(requests.some(url => url.includes("/deploy/source/upload?projectId=proj_1"))).toBe(true);
        expect(triggered().rebuildSource).toEqual({
            sourceId: SOURCE_ID,
            projectPath: "",
            // The static app's own production file, and never the root .env's
            // secret or its localhost API address.
            buildEnv: { VITE_TITLE: "Shop" }
        });
    });

    it("still deploys when the source upload fails, and says what that costs", async () => {
        bundle("backend");
        controlPlane(503);

        await deploy();

        const body = triggered();
        expect("rebuildSource" in body).toBe(false);
        expect(body.bundleId).toBe("b1");
        expect(said.join("\n")).toContain("Platform upgrades will not rebuild this project");
        expect(said.join("\n")).toContain("Managed deploy started");
    });

    it("sends no source with --no-source", async () => {
        bundle("backend");
        controlPlane();

        await deploy("--no-source");

        expect(requests.some(url => url.includes("/deploy/source/upload"))).toBe(false);
        expect("rebuildSource" in triggered()).toBe(false);
    });

    // The owner turned platform rebuilds off: the platform keeps no copy of
    // the source, so none is even packed, let alone sent.
    it("uploads no source for a project whose owner turned platform rebuilds off", async () => {
        bundle("backend");
        controlPlane();
        vi.mocked(context.requireClient).mockResolvedValue({
            client: fakeCloudClient({
                session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
                collection: () => ({ findById: async () => ({ id: "proj_1", platformRebuilds: false }) }),
                invoke
            }),
            url: "https://cp.example"
        });

        await deploy();

        expect(requests.some(url => url.includes("/deploy/source/upload"))).toBe(false);
        expect("rebuildSource" in triggered()).toBe(false);
        expect(said.join("\n")).toContain("Platform rebuilds are off for this project");
    });

    it("asks for a downgrade only with --allow-downgrade", async () => {
        bundle("backend");
        controlPlane();

        await deploy("--allow-downgrade", "--no-source");
        expect(triggered().allowFrameworkDowngrade).toBe(true);
    });

    it("reads the project from its root, not from where the command was run", async () => {
        bundle("backend");
        controlPlane();
        process.chdir(path.join(project, "backend"));

        await deploy("--no-source");

        // Read from corabase.json at the root: from backend/ a synthesized
        // manifest would have declared nothing.
        expect(triggered().declaredApps).toEqual([
            { name: "backend", type: "backend" },
            { name: "web", type: "static" }
        ]);
    });
});

/**
 * Two deploys started in the same millisecond — parallel CI jobs, or two vitest
 * workers — once packed into the same `rebase-bundle-<ms>.tar.gz`, and the
 * first to finish removed the archive the other was about to stat or send.
 */
describe("two bundle deploys started in the same millisecond", () => {
    it("pack a tarball each, and both survive until they are uploaded", async () => {
        bundle("backend");
        controlPlane();
        vi.spyOn(Date, "now").mockReturnValue(Date.now());

        // Each upload waits for the other, so both runs have packed and neither
        // has cleaned up when the archives are looked at.
        const sent: string[] = [];
        const survived: boolean[] = [];
        let bothPacked!: () => void;
        const packed = new Promise<void>(resolve => { bothPacked = resolve; });
        const upload = vi.mocked(uploadBundle);
        const realUpload = upload.getMockImplementation();
        if (!realUpload) throw new Error("uploadBundle is not stood in");
        upload.mockImplementation(async (url, token, projectId, tarPath) => {
            sent.push(tarPath);
            if (sent.length === 2) bothPacked();
            await packed;
            survived.push(fs.existsSync(tarPath));
            return realUpload(url, token, projectId, tarPath);
        });

        await Promise.all([deploy("--no-source"), deploy("--no-source")]);

        expect(sent).toHaveLength(2);
        expect(sent[0]).not.toBe(sent[1]);
        expect(survived).toEqual([true, true]);
        expect(invoke).toHaveBeenCalledTimes(2);
        // And each run removed what it made, directory and all.
        for (const tarPath of sent) expect(fs.existsSync(path.dirname(tarPath))).toBe(false);
    });

    it("removes its tarball's directory when the upload fails", async () => {
        bundle("backend");
        controlPlane();
        let sent = "";
        vi.mocked(uploadBundle).mockImplementationOnce(async (_url, _token, _projectId, tarPath) => {
            sent = tarPath;
            throw new Error("Bundle upload failed (500): boom");
        });

        await expect(deploy("--no-source")).rejects.toThrow(Exited);

        expect(said.join("\n")).toContain("Bundle upload failed (500)");
        expect(sent).not.toBe("");
        expect(fs.existsSync(path.dirname(sent))).toBe(false);
    });
});

describe("a static bundle deploy", () => {
    it("uploads no source: there is nothing to rebuild", async () => {
        bundle("static");
        controlPlane();

        await deploy();

        expect(requests.some(url => url.includes("/deploy/source/upload"))).toBe(false);
        expect("rebuildSource" in triggered()).toBe(false);
    });
});

describe("a bundle refused as a downgrade", () => {
    it("prints the control plane's hint and both ways past it", async () => {
        bundle("backend");
        controlPlane();
        invoke.mockRejectedValueOnce(Object.assign(new Error("This bundle was built on 0.19.1; the project runs 0.21.0."), {
            status: 400,
            details: { intakeCode: "FRAMEWORK_DOWNGRADE", hint: "Rebuild it on 0.21.0 or later." }
        }));

        await expect(deploy("--no-source")).rejects.toMatchObject({ code: 1 });

        const text = said.join("\n");
        expect(text).toContain("the project runs 0.21.0");
        expect(text).toContain("Rebuild it on 0.21.0 or later.");
        expect(text).toContain("corabase upgrade");
        expect(text).toContain("--allow-downgrade");
    });

    /**
     * The case above hands the deploy an error already shaped the way the CLI
     * reads it. This one sends the control plane's actual 400 envelope through
     * the real SDK transport, so a transport that stopped carrying `status` or
     * `details` — and the refusal fell through to a path that does not exit —
     * fails here. Reported from a migration (2026-11-20) as "refused, exit 0":
     * the CLI exits 1 on that refusal, and this pins it, in JSON mode too, where
     * a script reads the code rather than the prose.
     */
    it("exits 1 with a FRAMEWORK_DOWNGRADE error object when the real transport carries the refusal", async () => {
        bundle("backend");
        controlPlane();
        const message = "This project runs @corabase 0.34.2: a platform upgrade rebuilt it from your last deploy's source. "
            + "This bundle was built against 0.33.2, so deploying it would put the older admin panel and database driver back.";
        const hint = "Run `corabase upgrade --to 0.34.2` and deploy again — or pass `--allow-downgrade` if going back is what you want.";
        const wire = createRebaseClient({
            baseUrl: "https://cp.example",
            realtime: false,
            fetch: async () => new Response(JSON.stringify({
                error: { code: "invalid_param", message, details: { intakeCode: "FRAMEWORK_DOWNGRADE", hint } }
            }), { status: 400, headers: { "Content-Type": "application/json" } })
        });
        const client = fakeCloudClient({
            session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
            collection: () => ({ findById: async () => undefined, find: async () => ({ data: [] }) })
        });
        client.functions = wire.functions;
        vi.mocked(context.requireClient).mockResolvedValue({ client, url: "https://cp.example" });

        context.setJsonModeForTest(true);
        const stdout: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
            stdout.push(String(chunk));
            return true;
        }) as typeof process.stdout.write);
        try {
            await expect(deploy("--no-source")).rejects.toMatchObject({ code: 1 });
        } finally {
            context.setJsonModeForTest(false);
        }

        expect(JSON.parse(stdout.join(""))).toMatchObject({
            error: { code: "FRAMEWORK_DOWNGRADE", message, hint: expect.stringContaining("corabase upgrade --to 0.34.2") }
        });
    });
});

/**
 * A platform upgrade rebuilt the live app on a newer release than this
 * checkout. Intake refuses the older bundle; the preflight says so before
 * anything is built or uploaded, with the command that fixes it.
 */
describe("a deploy from a checkout the platform has moved past", () => {
    function rebuiltOn(version: string | null): void {
        vi.mocked(context.requireClient).mockResolvedValue({
            client: fakeCloudClient({
                session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
                collection: () => ({ findById: async () => ({ id: "proj_1", platformRebuiltVersion: version }), find: async () => ({ data: [] }) }),
                invoke
            }),
            url: "https://cp.example"
        });
    }

    it("is refused before the upload, naming the live version and `corabase upgrade --to` it", async () => {
        bundle("backend"); // built against 0.21.0
        controlPlane();
        rebuiltOn("0.34.2");

        await expect(deploy("--no-source")).rejects.toMatchObject({ code: 1 });

        expect(requests).toEqual([]);
        expect(invoke.mock.calls.filter(([name]) => name === "deploy")).toEqual([]);
        const text = said.join("\n");
        expect(text).toContain("rebuilt this app on @corabase 0.34.2; this checkout is on 0.21.0");
        expect(text).toContain("corabase upgrade --to 0.34.2");
    });

    it("refuses with the intake's own code in --json", async () => {
        bundle("backend");
        controlPlane();
        rebuiltOn("0.34.2");
        const out: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write);
        context.setJsonModeForTest(true);
        try {
            await expect(deploy("--no-source")).rejects.toMatchObject({ code: 1 });
        } finally {
            context.setJsonModeForTest(false);
        }
        expect(JSON.parse(out.join("")).error).toMatchObject({ code: "FRAMEWORK_DOWNGRADE" });
    });

    it("warns and deploys with --allow-downgrade", async () => {
        bundle("backend");
        controlPlane();
        rebuiltOn("0.34.2");

        await deploy("--no-source", "--allow-downgrade");

        expect(triggered().allowFrameworkDowngrade).toBe(true);
        expect(said.join("\n")).toContain("Deploying 0.21.0 anyway (--allow-downgrade)");
    });

    it("says nothing when the live app is not a newer rebuild", async () => {
        bundle("backend");
        controlPlane();
        rebuiltOn("0.20.0");

        await deploy("--no-source");

        expect(triggered().bundleId).toBe("b1");
        expect(said.join("\n")).not.toContain("rebuilt this app");
    });
});

describe("a bundle deploy blocked by another deploy", () => {
    it("names the blocking deployment and how to stop it, as a source deploy does", async () => {
        bundle("backend");
        controlPlane();
        invoke.mockRejectedValueOnce(Object.assign(new Error("A deployment is already in progress"), {
            status: 409,
            code: "deploy_in_progress",
            details: { deployment: { id: 77, mine: true, triggerSource: "cli" } }
        }));

        await expect(deploy("--no-source")).rejects.toMatchObject({ code: 1 });

        const text = said.join("\n");
        expect(text).toContain("Deployment 77 is already in progress");
        expect(text).toContain("corabase cloud cancel 77");
    });

    it("sends a payment refusal to billing setup", async () => {
        bundle("backend");
        controlPlane();
        invoke.mockRejectedValueOnce(Object.assign(new Error("Add a payment method to deploy."), { status: 402 }));

        await expect(deploy("--no-source")).rejects.toMatchObject({ code: 1 });

        expect(said.join("\n")).toContain("corabase cloud billing setup");
    });

    it("surfaces 409 project_paused (pending billing) without misreporting deploy_in_progress", async () => {
        bundle("backend");
        controlPlane();
        invoke.mockRejectedValueOnce(Object.assign(
            new Error("This project is paused pending billing. Start it, then deploy."),
            { status: 409, code: "project_paused" }
        ));

        await expect(deploy("--no-source")).rejects.toMatchObject({ code: 1 });

        const text = said.join("\n");
        expect(text).toContain("pending billing");
        expect(text).toContain("corabase cloud billing checkout");
        expect(text).not.toContain("already in progress");
    });

    it("surfaces 409 project_paused (stopped) with start guidance", async () => {
        bundle("backend");
        controlPlane();
        invoke.mockRejectedValueOnce(Object.assign(
            new Error("This project is stopped. Start it, then deploy."),
            { status: 409, code: "project_paused" }
        ));

        await expect(deploy("--no-source")).rejects.toMatchObject({ code: 1 });

        const text = said.join("\n");
        expect(text).toContain("corabase cloud start");
        expect(text).not.toContain("already in progress");
    });

    it("surfaces 402 payment_action_required with the payAt 3DS verification URL", async () => {
        bundle("backend");
        controlPlane();
        invoke.mockRejectedValueOnce(Object.assign(
            new Error("Your first payment did not go through: the card needs authentication."),
            {
                status: 402,
                code: "payment_action_required",
                details: { payAt: "https://invoice.stripe.com/i/acct_1/test_3ds" }
            }
        ));

        await expect(deploy("--no-source")).rejects.toMatchObject({ code: 1 });

        const text = said.join("\n");
        expect(text).toContain("https://invoice.stripe.com/i/acct_1/test_3ds");
        expect(text).not.toContain("corabase cloud billing setup");
    });
});

/** The entries of an uploaded archive, without directories or the `./` prefix. */
function archiveEntries(archive: Buffer | undefined): string[] {
    expect(archive).toBeDefined();
    const tar = path.join(bundleDir, "..", `${path.basename(bundleDir)}-read.tar.gz`);
    fs.writeFileSync(tar, archive!);
    try {
        return execFileSync("tar", ["-tzf", tar], { encoding: "utf8" })
            .split("\n")
            .filter(entry => entry !== "" && !entry.endsWith("/"))
            .map(entry => entry.replace(/^\.\//, ""))
            .sort();
    } finally {
        fs.rmSync(tar, { force: true });
    }
}

/**
 * A managed upload carries the tree the build vendored, because that install is
 * what a new instance would otherwise spend most of its start on. Nothing else
 * goes in: a `node_modules` installed by hand was installed for whatever machine
 * ran it.
 */
describe("a vendored bundle", () => {
    it("is uploaded with its dependency tree, so a new instance installs nothing", async () => {
        bundle("backend", { declared: { pg: "^8.22.0" }, vendored: true, vendorTarget: { os: "linux", cpu: "x64", node: "22" } });
        write(bundleDir, "node_modules/pg/package.json", "{\"name\":\"pg\"}");
        write(bundleDir, "node_modules/pg/node_modules/pg-types/index.js", "module.exports = {};");
        controlPlane();

        await deploy("--no-source");

        expect(archiveEntries(bundleArchive)).toEqual(expect.arrayContaining([
            "backend/schema/index.js",
            "manifest.json",
            "node_modules/pg/package.json",
            "node_modules/pg/node_modules/pg-types/index.js"
        ]));
        expect(said.join("\n")).not.toContain("left out");
    });

    it("uploads no node_modules the build did not vendor", async () => {
        bundle("backend", { declared: { pg: "^8.22.0" } });
        write(bundleDir, "node_modules/pg/package.json", "{\"name\":\"pg\"}");
        controlPlane();

        await deploy("--no-source");

        expect(archiveEntries(bundleArchive)).toEqual(["backend/schema/index.js", "manifest.json"]);
    });
});

/**
 * `corabase build` refused a project whose manifests declare ranges of one
 * dependency that no single version satisfies; `corabase cloud deploy` builds its
 * own bundle and shipped it, half the project compiled against a version the
 * runtime will never install.
 */
describe("a deploy that builds its own bundle", () => {
    it("refuses dependency ranges no single version satisfies, before anything is uploaded", async () => {
        write(project, "corabase.json", JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend", runtime: "managed" } } }));
        write(project, "package.json", JSON.stringify({ dependencies: { dotenv: "^16.0.0" } }));
        write(project, "backend/package.json", JSON.stringify({ dependencies: { dotenv: "^17.4.2" } }));
        write(project, "backend/schema/index.ts", "export {};\n");
        controlPlane();

        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "--no-follow"], "shop"))
            .rejects.toMatchObject({ code: 1 });

        expect(said.join("\n")).toMatch(/no single version satisfies[\s\S]*dotenv/);
        expect(requests).toEqual([]);
        expect(invoke).not.toHaveBeenCalled();
    });

    /**
     * A bundle that was not vendored deploys as cleanly as one that was, and
     * only `corabase build` said so: a deploy went live, healthy, with every later
     * pod start a minute slower and nothing anywhere saying why.
     */
    describe("says when its dependencies were not bundled", () => {
        function built(deps: Record<string, unknown>, vendor: BuildBundleResult["vendor"]): void {
            bundle("backend", deps);
            vi.mocked(buildBundle).mockImplementationOnce(async () => ({
                outDir: bundleDir,
                manifest: JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8")),
                tableCount: 0,
                vendor,
                release: () => {}
            }));
            controlPlane();
        }

        const buildingDeploy = () => deployCommand(["node", "corabase", "cloud", "deploy", "--no-static", "--no-source", "--no-follow"], "shop");

        it("naming the reason and the cost, and still deploys", async () => {
            built({ declared: { pg: "^8.22.0" } }, { vendored: false, skipped: "npm install failed: ECONNRESET" });

            await buildingDeploy();

            expect(said.join("\n")).toContain("Dependencies not bundled: npm install failed: ECONNRESET");
            expect(said.join("\n")).toContain(UNVENDORED_COST);
            expect(triggered().bundleId).toBe("b1");
        });

        it("before the upload it applies to, not after", async () => {
            built({ declared: { pg: "^8.22.0" } }, { vendored: false, skipped: "npm install failed: ECONNRESET" });

            await buildingDeploy();

            const warned = said.findIndex((line) => line.includes("Dependencies not bundled"));
            const uploading = said.findIndex((line) => line.includes("Uploading bundle"));
            expect(warned).toBeGreaterThanOrEqual(0);
            expect(warned).toBeLessThan(uploading);
        });

        it("and not when there was nothing to install", async () => {
            built({ declared: {} }, { vendored: false, skipped: "the bundle declares no dependencies" });

            await buildingDeploy();

            expect(said.join("\n")).not.toContain("not bundled");
        });

        it("and not when they were", async () => {
            built({ declared: { pg: "^8.22.0" }, vendored: true }, { vendored: true, target: { os: "linux", cpu: "x64", node: "22" } });

            await buildingDeploy();

            expect(said.join("\n")).not.toContain("not bundled");
        });

        it("on stderr in JSON mode, so stdout stays the result", async () => {
            built({ declared: { pg: "^8.22.0" } }, { vendored: false, skipped: "npm install failed: ECONNRESET" });
            const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
            context.setJsonModeForTest(true);

            await buildingDeploy();

            const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
            expect(written).toContain("warning: Dependencies not bundled: npm install failed: ECONNRESET");
            expect(said.join("\n")).not.toContain("not bundled");
        });
    });
});

/**
 * Two of the deploy's own remedies named flags it refused: a frontend that
 * failed to fold said "pass --no-static", and a schema that failed to
 * generate said "pass --skip-schema", and each answered "unknown or
 * unexpected option". They are `corabase build`'s flags, and a deploy builds
 * its own bundle.
 */
describe("the build flags a deploy's remedies name", () => {
    function projectWithFailingFrontend(): void {
        write(project, "corabase.json", JSON.stringify({
            corabase: "^1",
            apps: {
                backend: { type: "backend", runtime: "managed" },
                web: { type: "static", root: "frontend", build: "exit 7", output: "frontend/dist", path: "/" }
            }
        }));
    }

    it("deploys the API alone with --no-static, and skips the schema with --skip-schema", async () => {
        projectWithFailingFrontend();
        bundle("backend");
        vi.mocked(buildBundle).mockImplementationOnce(async () => ({
            outDir: bundleDir,
            manifest: JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8")),
            tableCount: 0,
            vendor: { vendored: false, skipped: "the bundle declares no dependencies" },
            release: () => {}
        }));
        controlPlane();

        await deployCommand(["node", "corabase", "cloud", "deploy", "--no-static", "--skip-schema", "--no-source", "--no-follow"], "shop");

        expect(vi.mocked(buildBundle).mock.calls[0][0]).toMatchObject({ skipSchema: true });
        // Left to the build's own default, which vendors: `false` here is the
        // 35-55s every new instance would pay.
        expect(vi.mocked(buildBundle).mock.calls[0][0].vendor).toBeUndefined();
        // The frontend's build fails, so the deploy only got here without it.
        expect(triggered().bundleId).toBe("b1");
    });

    it("refuses --no-static for a static app, which is nothing but its frontend", async () => {
        projectWithFailingFrontend();
        controlPlane();

        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "web", "--no-static", "--no-follow"], "shop"))
            .rejects.toMatchObject({ code: 1 });
        expect(said.join("\n")).toContain("\"web\" is a static app");
        expect(requests).toEqual([]);
    });
});

/**
 * `cli.deploy` is the event that says whether anyone ever ships, and it was
 * recorded on the source-build path alone. A bundle deploy (the default for
 * every scaffold, which declares `runtime: managed`) never recorded one, and a
 * followed deploy that failed exited before recording anything on either path,
 * so the event could not say how often a deploy fails.
 */
describe("the cli.deploy event", () => {
    /** A client whose deployment row reads back as `status`. */
    function deploymentEnds(status: string): void {
        vi.mocked(context.requireClient).mockResolvedValue({
            client: fakeCloudClient({
                session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
                collection: (name: string) => ({
                        findById: async () => (name === "deployments" ? { id: "d1", status, logs: "built\n" } : undefined),
                        find: async () => ({ data: [] })
                    }),
                invoke
            }),
            url: "https://cp.example"
        });
    }

    function recorded(): Array<Record<string, unknown>> {
        return vi.mocked(recordEvent).mock.calls
            .filter(([event]) => event === "cli.deploy")
            .map(([, properties]) => properties as Record<string, unknown>);
    }

    it("is recorded for a bundle deploy", async () => {
        bundle("backend");
        controlPlane();

        await deploy("--no-source");

        expect(recorded()).toEqual([expect.objectContaining({
            followed: false,
            status: "not_followed",
            deduplicated: false,
            framework_version: "0.21.0"
        })]);
    });

    it("records a followed bundle deploy that failed, before exiting non-zero", async () => {
        bundle("backend");
        controlPlane();
        deploymentEnds("failed");

        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "--bundle", "--bundle-dir", bundleDir, "--no-source"], "shop"))
            .rejects.toMatchObject({ code: 1 });

        expect(recorded()).toEqual([expect.objectContaining({ followed: true, status: "failed" })]);
    });

    it("records a followed source deploy that failed", async () => {
        write(project, "corabase.json", JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend" } } }));
        controlPlane();
        deploymentEnds("failed");

        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "--source", "."], "shop"))
            .rejects.toMatchObject({ code: 1 });

        expect(recorded()).toEqual([expect.objectContaining({ followed: true, status: "failed" })]);
    });
});

/**
 * `--source <dir>` uploads a build context, and the control plane keeps it as
 * the project's source archive. It used to be `tar .` with the root
 * `.gitignore` read as tar globs: `.env.production` went up under the stock
 * `.gitignore`, and in a monorepo subfolder — whose `.gitignore` is at the
 * repository root — `.env` itself did.
 */
describe("a --source deploy", () => {
    /** The entries of the build context the control plane was sent. */
    const uploadedContext = (): string[] => archiveEntries(contextArchive);

    function sourceDeploy(dir: string): Promise<void> {
        return deployCommand(["node", "corabase", "cloud", "deploy", "--source", dir, "--no-follow"], "shop");
    }

    it("carries no env file and nothing the ignore files name", async () => {
        write(project, ".gitignore", ".env\n.env.local\n!.env.example\nuploads/\nbackups/\n");
        write(project, "backend/.gitignore", "fixtures/\n");
        write(project, ".rebaseignore", "docs/private/\n");
        write(project, ".env.production", "DATABASE_URL=postgres://prod\n");
        write(project, "backend/.env.production", "STRIPE_KEY=sk_live_x\n");
        write(project, ".env.example", "DATABASE_URL=\n");
        write(project, "Dockerfile", "FROM node:22\n");
        write(project, "backups/prod.dump", "PGDMP");
        write(project, "uploads/avatar.png", "png");
        write(project, "backend/fixtures/customers.csv", "a,b");
        write(project, "backend/.rebase-dev-secrets.json", "{}");
        write(project, "docs/private/notes.md", "# private");
        write(project, "docs/public.md", "# public");
        write(project, "node_modules/hono/index.js", "x");
        controlPlane();

        await sourceDeploy(".");

        expect(uploadedContext()).toEqual([

            ".env.example",

            ".gitignore",

            ".rebaseignore",

            "Dockerfile",

            "backend/.gitignore",

            "backend/src/index.ts",

            "corabase.json",

            "docs/public.md"
        ]);
        expect(triggered().source).toBe("gs://contexts/build-contexts/proj_1/c.tar.gz");
    });

    it("reads the repository's .gitignore for a subfolder, and roots the context at the subfolder", async () => {
        execFileSync("git", ["init", "-q"], { cwd: project, stdio: "ignore" });
        write(project, ".gitignore", "uploads/\n");
        write(project, "backend/.env", "SECRET=1\n");
        write(project, "backend/uploads/avatar.png", "png");
        write(project, "backend/Dockerfile", "FROM node:22\n");
        controlPlane();

        await sourceDeploy("backend");

        expect(uploadedContext()).toEqual(["Dockerfile", "src/index.ts"]);
    });
});

/**
 * In JSON mode stdout carries one value, and a deploy that fails still owes it:
 * a static app whose build command failed exited 1 with a red line on stderr
 * and nothing at all on stdout, so a CI step had no error object to read.
 */
describe("a static app deploy in JSON mode", () => {
    it("answers a failed build with the JSON error, and nothing else on stdout", async () => {
        write(project, "corabase.json", JSON.stringify({
            corabase: "^1",
            apps: { web: { type: "static", root: "frontend", build: "exit 3", output: "frontend/dist", path: "/" } }
        }));
        controlPlane();
        context.setJsonModeForTest(true);
        const stdout: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
            stdout.push(String(chunk));
            return true;
        }) as typeof process.stdout.write);

        try {
            await expect(deployCommand(["node", "corabase", "cloud", "deploy", "web", "--no-follow"], "shop"))
                .rejects.toMatchObject({ code: 1 });
        } finally {
            context.setJsonModeForTest(false);
        }

        expect(JSON.parse(stdout.join(""))).toMatchObject({
            error: { message: expect.stringContaining("build command failed for \"web\"") }
        });
        expect(said.join("\n")).not.toContain("build command failed");
        expect(requests).toEqual([]);
    });
});

/**
 * The uploads are raw `fetch` calls, which never refresh a token, and the token
 * was read once — after a build that can outlive it. A deploy started with a
 * few minutes left on the session sent its bundle with an expired token, got a
 * 401, and threw the build away; the source beside it was lost the same way,
 * as a warning.
 */
describe("a deploy whose session lapses before its uploads", () => {
    let sentWith: Map<string, string | null>;
    let refreshSession: Mock<() => Promise<unknown>>;

    beforeEach(() => {
        sentWith = new Map();
        let session = { accessToken: "token-at-start", expiresAt: Date.now() + 60_000 };
        refreshSession = vi.fn(async () => {
            session = { accessToken: "token-refreshed", expiresAt: Date.now() + 60 * 60_000 };
            return session;
        });
        vi.mocked(context.requireClient).mockResolvedValue({
            client: fakeCloudClient({
                session: () => session,
                refreshSession,
                collection: () => ({ findById: async () => undefined, find: async () => ({ data: [] }) }),
                invoke
            }),
            url: "https://cp.example"
        });
        vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
            const auth = new Headers(init?.headers).get("Authorization");
            sentWith.set(new URL(url).pathname, auth);
            if (auth !== "Bearer token-refreshed") {
                return new Response(JSON.stringify({ error: { message: "Invalid or expired token" } }), { status: 401 });
            }
            if (url.includes("/deploy/bundle/upload")) return new Response(JSON.stringify({ bundleId: "b1" }));
            if (url.includes("/deploy/source/upload")) return new Response(JSON.stringify({ sourceId: SOURCE_ID }));
            if (url.includes("/deploy/upload")) return new Response(JSON.stringify({ source: "gs://contexts/c.tar.gz" }));
            return new Response("not found", { status: 404 });
        }));
    });

    it("sends the bundle and its source with a refreshed token", async () => {
        bundle("backend");

        await deploy();

        expect(sentWith.get("/api/functions/deploy/bundle/upload")).toBe("Bearer token-refreshed");
        expect(sentWith.get("/api/functions/deploy/source/upload")).toBe("Bearer token-refreshed");
        expect(triggered()).toMatchObject({ bundleId: "b1", rebuildSource: { sourceId: SOURCE_ID } });
        expect(refreshSession).toHaveBeenCalledTimes(1);
    });

    it("sends a --source build context with a refreshed token", async () => {
        write(project, "corabase.json", JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend" } } }));

        await deployCommand(["node", "corabase", "cloud", "deploy", "--source", ".", "--no-follow"], "shop");

        expect(sentWith.get("/api/functions/deploy/upload")).toBe("Bearer token-refreshed");
        expect(triggered().source).toBe("gs://contexts/c.tar.gz");
    });
});

/**
 * A 409 names the deployment holding the lock, and `mine` says only that the
 * same user started it. The control plane answers a genuine replay of this
 * trigger (same user, same uploaded archive) with 200 `deduplicated`, so a 409
 * is always an EARLIER deploy — and following it reported "✓ Deployment
 * succeeded" for code that was never built.
 */
describe("a trigger refused because another deploy is running", () => {
    function refusedBy(mine: boolean) {
        const findById = vi.fn(async (_id: string) => ({ id: "d-earlier", status: "success", logs: "built OLD source\n" }));
        invoke.mockRejectedValueOnce(Object.assign(
            new Error("A deployment is already in progress for this project (deployment d-earlier, triggered by you)."),
            {
                status: 409,
                code: "deploy_in_progress",
                details: {
                    deployment: {
                        id: "d-earlier",
                        createdAt: "2026-09-27T01:00:00.000Z",
                        status: "deploying",
                        triggeredByUserId: "u1",
                        triggerSource: "cli",
                        mine
                    }
                }
            }
        ));
        vi.mocked(context.requireClient).mockResolvedValue({
            client: fakeCloudClient({
                session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
                collection: () => ({ findById, find: async () => ({ data: [] }) }),
                invoke
            }),
            url: "https://cp.example"
        });
        return findById;
    }

    it("refuses when the running deploy is the caller's own earlier one, and never follows it", async () => {
        write(project, "corabase.json", JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend" } } }));
        controlPlane();
        const findById = refusedBy(true);

        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "--source", "."], "shop"))
            .rejects.toMatchObject({ code: 1 });

        const text = said.join("\n");
        expect(text).toContain("Deployment d-earlier is already in progress for this project, triggered by you");
        expect(text).toContain("corabase cloud cancel d-earlier");
        expect(text).not.toContain("following it");
        expect(findById.mock.calls.map(([id]) => id)).not.toContain("d-earlier");
    });

    it("answers with the deploy_in_progress code in JSON mode", async () => {
        write(project, "corabase.json", JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend" } } }));
        controlPlane();
        refusedBy(true);
        context.setJsonModeForTest(true);
        const stdout: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
            stdout.push(String(chunk));
            return true;
        }) as typeof process.stdout.write);

        try {
            await expect(deployCommand(["node", "corabase", "cloud", "deploy", "--source", "."], "shop"))
                .rejects.toMatchObject({ code: 1 });
        } finally {
            context.setJsonModeForTest(false);
        }

        expect(JSON.parse(stdout.join(""))).toMatchObject({ error: { code: "deploy_in_progress" } });
    });
});

/**
 * The refusal to eject a managed project rides on reading the project, and a
 * read that failed used to be read as "not managed": a transient error on the
 * one request that could tell sent a live managed project's `--source` deploy
 * through as a container build, and the control plane does not refuse one.
 */
describe("a source deploy whose preflight cannot read the project", () => {
    function projectUnreadable(): void {
        vi.mocked(context.requireClient).mockResolvedValue({
            client: fakeCloudClient({
                session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
                collection: (name: string) => ({
                        findById: async () => {
                            if (name === "projects") throw Object.assign(new Error("Bad gateway"), { status: 502 });
                            return undefined;
                        },
                        find: async () => ({ data: [] })
                    }),
                invoke
            }),
            url: "https://cp.example"
        });
    }

    it("refuses before anything is uploaded, rather than risk ejecting a managed project", async () => {
        write(project, "corabase.json", JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend" } } }));
        controlPlane();
        projectUnreadable();

        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "--source", ".", "--no-follow"], "shop"))
            .rejects.toMatchObject({ code: 1 });

        expect(said.join("\n")).toContain("--eject");
        expect(requests).toEqual([]);
        expect(invoke).not.toHaveBeenCalled();
    });

    it("goes ahead with --eject, which says leaving the managed runtime is meant", async () => {
        write(project, "corabase.json", JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend" } } }));
        controlPlane();
        projectUnreadable();

        await deployCommand(["node", "corabase", "cloud", "deploy", "--source", ".", "--eject", "--no-follow"], "shop");

        expect(triggered().source).toBe("gs://contexts/build-contexts/proj_1/c.tar.gz");
    });
});

/**
 * In JSON mode stdout carries one value, and three of the managed deploy's own
 * refusals were thrown past `fail`: a `corabase.json` that does not parse, a
 * problem in the declared resources, and a `--bundle-dir` with no manifest.
 * Each exited 1 with a line on stderr and nothing on stdout for a caller to read.
 */
describe("a managed deploy refused before anything is built, in JSON mode", () => {
    let stdout: string[];

    beforeEach(() => {
        controlPlane();
        context.setJsonModeForTest(true);
        stdout = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
            stdout.push(String(chunk));
            return true;
        }) as typeof process.stdout.write);
    });

    afterEach(() => context.setJsonModeForTest(false));

    async function refusal(...args: string[]): Promise<{ message: string; code: string }> {
        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "--no-follow", ...args], "shop"))
            .rejects.toMatchObject({ code: 1 });
        expect(requests).toEqual([]);
        return JSON.parse(stdout[0]).error;
    }

    it("answers a --bundle-dir with no manifest", async () => {
        const error = await refusal("--bundle", "--bundle-dir", bundleDir);
        expect(error).toMatchObject({ code: "invalid_bundle", message: expect.stringContaining("No manifest.json") });
    });

    it("answers a corabase.json that does not parse", async () => {
        write(project, "corabase.json", "{ not json");
        const error = await refusal("--bundle");
        expect(error.code).toBe("invalid_manifest");
    });

    it("answers a problem in the declared resources", async () => {
        vi.mocked(deriveResourceGraph).mockImplementationOnce(async (options) => {
            const actual = await vi.importActual<typeof import("../../resources/derive")>("../../resources/derive");
            return {
                ...(await actual.deriveResourceGraph(options)),
                issues: [{ path: "storage.ts", message: "bucket name is not valid" }]
            };
        });
        const error = await refusal("--bundle");
        expect(error).toMatchObject({ code: "build_failed", message: expect.stringContaining("bucket name is not valid") });
    });
});

describe("contradictory flags", () => {
    it("refuses --source with --no-source before anything is uploaded", async () => {
        controlPlane();
        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "--source", ".", "--no-source"], "shop"))
            .rejects.toMatchObject({ code: 1 });
        expect(requests).toEqual([]);
    });
});

/**
 * A deploy whose apps are declared on hostnames of their own.
 *
 * The control plane registers each hostname on the project as it deploys, and
 * a new one is pending until its DNS is published and verified — so the app
 * deploys and nobody can reach it. The deploy is the moment to say so, with the
 * records to create; otherwise a green deploy of an admin on
 * `admin.dadaki.com` reads as a deploy that ships nothing.
 */
describe("a deploy that declares a hostname", () => {
    const HOSTS = [
        {
            host: "admin.dadaki.com",
            status: "pending",
            records: [
                { type: "CNAME", name: "admin.dadaki.com", values: ["shop.rebase.app"] },
                { type: "TXT", name: "_rebase.admin.dadaki.com", values: ["rebase-verify=abc123"] }
            ]
        },
        { host: "docs.dadaki.com", status: "verified" }
    ];

    beforeEach(() => {
        bundle("static");
        controlPlane();
    });

    it("says which hostname is waiting, what to publish, and what to run after", async () => {
        invoke.mockResolvedValueOnce({ success: true, deployment: { id: "d1" }, managed: true, hosts: HOSTS });

        await deploy();

        const out = said.join("\n");
        expect(out).toContain("admin.dadaki.com is registered on this project, but not served until its DNS is verified.");
        expect(out).toContain("CNAME  admin.dadaki.com  →  shop.rebase.app");
        expect(out).toContain("TXT  _rebase.admin.dadaki.com  →  rebase-verify=abc123");
        expect(out).toContain("corabase cloud domains verify admin.dadaki.com");
        // A verified hostname is live; it is not a problem to report.
        expect(out).not.toContain("docs.dadaki.com is registered");
    });

    it("points at `domains list` when the control plane sent no records", async () => {
        invoke.mockResolvedValueOnce({
            success: true, deployment: { id: "d1" }, managed: true, hosts: [{ host: "admin.dadaki.com", status: "pending" }]
        });

        await deploy();

        expect(said.join("\n")).toContain("corabase cloud domains list");
        expect(said.join("\n")).toContain("corabase cloud domains verify admin.dadaki.com");
    });

    it("passes the hostnames through in JSON mode", async () => {
        invoke.mockResolvedValueOnce({ success: true, deployment: { id: "d1" }, managed: true, hosts: HOSTS });
        context.setJsonModeForTest(true);
        const stdout: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
            stdout.push(String(chunk));
            return true;
        }) as typeof process.stdout.write);

        try {
            await deploy();
        } finally {
            context.setJsonModeForTest(false);
        }

        expect(JSON.parse(stdout.join("")).hosts).toEqual(HOSTS);
    });

    /**
     * The control plane's `hosts` names only hostnames an app declares, so a
     * project served on its own `<slug>.rebase.website` came back `hosts: []` —
     * a deploy served nowhere, by its own account.
     */
    it("lists the project's own host, and where each app answers", async () => {
        vi.mocked(context.requireClient).mockResolvedValue({
            client: fakeCloudClient({
                session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
                collection: () => ({ findById: async () => ({ subdomain: "shop" }), find: async () => ({ data: [] }) }),
                invoke: vi.fn(async (name: string) => name === "platform-config"
                        ? { tenantBaseDomain: "rebase.website" }
                        : { success: true, deployment: { id: "d1" }, managed: true, hosts: [] })
            }),
            // Its own URL: the platform config is cached per control plane.
            url: "https://cp-own-host.example"
        });
        context.setJsonModeForTest(true);
        const stdout: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
            stdout.push(String(chunk));
            return true;
        }) as typeof process.stdout.write);

        try {
            await deploy();
        } finally {
            context.setJsonModeForTest(false);
        }

        const result = JSON.parse(stdout.join(""));
        expect(result.hosts).toEqual([{ host: "shop.rebase.website", status: "verified" }]);
        expect(result.apps).toEqual([
            { name: "web", type: "static", host: "shop.rebase.website", url: "https://shop.rebase.website" }
        ]);
    });

    it("says nothing, and adds no field, when the control plane predates hostnames", async () => {
        // The default stand-in answers without `hosts`, as every control plane
        // before this change does. An empty `hosts: []` would claim the deploy
        // looked and found none.
        context.setJsonModeForTest(true);
        const stdout: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
            stdout.push(String(chunk));
            return true;
        }) as typeof process.stdout.write);

        try {
            await deploy();
        } finally {
            context.setJsonModeForTest(false);
        }

        expect("hosts" in JSON.parse(stdout.join(""))).toBe(false);
        expect(said.join("\n")).not.toContain("not served until");
    });
});

/**
 * A static app's files are served as they are. A site whose "build" only
 * copied hand-written `.js` into its output deployed a file that did not parse;
 * the deploy succeeded and the live page died on load. So the output is parsed
 * before anything is uploaded, and a deploy that just went live says how to go
 * back.
 */
describe("the syntax check before a static deploy", () => {
    const BROKEN = "export function connect() {\n    return fetch(\"/api\";\n}\n";

    function staticProject(withBackend = false): void {
        write(project, "corabase.json", JSON.stringify({
            corabase: "^1",
            apps: {
                ...(withBackend ? { backend: { type: "backend", runtime: "managed" } } : {}),
                web: { type: "static", root: "web", build: "exit 0", output: "web", path: "/" }
            }
        }));
        write(project, "web/index.html", "<!doctype html>\n<script type=\"module\" src=\"/cloud.js\"></script>\n");
    }

    it("stops a static app with a syntax error before anything is uploaded", async () => {
        staticProject();
        write(project, "web/cloud.js", BROKEN);
        controlPlane();

        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "web", "--no-follow"], "shop"))
            .rejects.toMatchObject({ code: 1 });

        const out = said.join("\n");
        expect(out).toContain("A syntax error in the static output, so nothing was deployed");
        expect(out).toContain("web/cloud.js:2:24  Unexpected token");
        expect(out).toContain("--no-verify");
        expect(requests).toEqual([]);
        expect(invoke).not.toHaveBeenCalled();
    });

    it("deploys it anyway with --no-verify", async () => {
        staticProject();
        write(project, "web/cloud.js", BROKEN);
        controlPlane();

        await deployCommand(["node", "corabase", "cloud", "deploy", "web", "--no-verify", "--no-follow"], "shop");

        expect(triggered().bundleId).toBe("b1");
    });

    it("deploys a static app whose scripts parse, and says it checked them", async () => {
        staticProject();
        write(project, "web/cloud.js", "export function connect() {\n    return fetch(\"/api\");\n}\n");
        controlPlane();

        await deployCommand(["node", "corabase", "cloud", "deploy", "web", "--no-follow"], "shop");

        expect(triggered().bundleId).toBe("b1");
        expect(said.join("\n")).toContain("Syntax-checked 1 script(s) in the static output.");
    });

    it("answers with code syntax_error in JSON mode", async () => {
        staticProject();
        write(project, "web/cloud.js", BROKEN);
        controlPlane();
        context.setJsonModeForTest(true);
        const stdout: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
            stdout.push(String(chunk));
            return true;
        }) as typeof process.stdout.write);

        try {
            await expect(deployCommand(["node", "corabase", "cloud", "deploy", "web", "--no-follow"], "shop"))
                .rejects.toMatchObject({ code: 1 });
        } finally {
            context.setJsonModeForTest(false);
        }

        expect(JSON.parse(stdout.join(""))).toMatchObject({
            error: { code: "syntax_error", message: expect.stringContaining("web/cloud.js:2:24") }
        });
    });

    it("checks a static app folded into the backend's bundle too", async () => {
        staticProject(true);
        write(project, "web/cloud.js", BROKEN);
        bundle("backend");
        vi.mocked(buildBundle).mockImplementationOnce(async () => ({
            outDir: bundleDir,
            manifest: JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8")),
            tableCount: 0,
            vendor: { vendored: false, skipped: "the bundle declares no dependencies" },
            release: () => {}
        }));
        controlPlane();

        await expect(deployCommand(["node", "corabase", "cloud", "deploy", "--skip-schema", "--no-source", "--no-follow"], "shop"))
            .rejects.toMatchObject({ code: 1 });

        expect(said.join("\n")).toContain("web/cloud.js:2:24");
        expect(requests).toEqual([]);
    });

    function followedClient(): void {
        vi.mocked(context.requireClient).mockResolvedValue({
            client: fakeCloudClient({
                session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
                collection: (name: string) => ({
                        findById: async () => (name === "deployments" ? { status: "success", logs: "" } : undefined),
                        find: async () => ({ data: [] })
                    }),
                invoke
            }),
            url: "https://cp.example"
        });
    }

    it("says how to roll back once a backend deploy is live", async () => {
        bundle("backend");
        controlPlane();
        followedClient();

        await deployCommand(["node", "corabase", "cloud", "deploy", "--bundle", "--bundle-dir", bundleDir, "--no-source"], "shop");

        expect(said.join("\n")).toContain("`corabase cloud rollback` puts the previous deployment back");
    });

    it("does not point a static app deployed on its own at a rollback it does not have", async () => {
        staticProject();
        write(project, "web/cloud.js", "export {};\n");
        controlPlane();
        followedClient();

        await deployCommand(["node", "corabase", "cloud", "deploy", "web"], "shop");

        const out = said.join("\n");
        expect(out).toContain("cannot be rolled back yet");
        expect(out).not.toContain("corabase cloud rollback");
    });
});

/**
 * A directory `corabase cloud init --claim` linked without a deploy, or whose
 * first deploy failed, has no `CORABASE_API_TOKEN`: the app was not built yet
 * when `init` would have asked. The next deploy that succeeds asks for it.
 */
describe("a successful deploy to an unclaimed project", () => {
    const APP_KEY = "rk_live_app_key";
    const PROJECT_TOKEN = "rk_live_project_token";
    let home: string;
    let savedHome: string | undefined;
    let appKeyAsks: { authorization: string | null; body: unknown }[];
    let appKeyAnswer: () => Response;
    let stdout: string[];

    beforeEach(() => {
        home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rebase-deploy-home-")));
        savedHome = process.env.HOME;
        process.env.HOME = home;
        context.writeLink({ url: "https://cp.example", projectId: "proj_1", slug: "shop" }, project);
        context.saveEphemeralGrant("https://cp.example", "proj_1", {
            token: PROJECT_TOKEN,
            claimUrl: `https://cp.example/claim/rcl_${"a".repeat(48)}`,
            expiresAt: new Date(Date.now() + 3600_000).toISOString()
        });

        bundle("backend");
        controlPlane();
        appKeyAsks = [];
        appKeyAnswer = () => new Response(JSON.stringify({
            apiKey: APP_KEY, keyId: "key_app", scopes: ["data:read", "data:write"], expiresAt: "2026-10-23T12:00:00.000Z"
        }), { status: 201 });
        const routes = globalThis.fetch;
        vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
            if (!url.endsWith("/api/functions/ephemeral/app-key")) return routes(url, init);
            appKeyAsks.push({
                authorization: new Headers(init?.headers).get("Authorization"),
                body: JSON.parse(String(init?.body))
            });
            return appKeyAnswer();
        }));

        vi.mocked(context.requireClient).mockResolvedValue({
            client: fakeCloudClient({
                session: () => ({ accessToken: "tok", expiresAt: Date.now() + 60 * 60_000 }),
                collection: (name: string) => ({
                        findById: async () => (name === "deployments" ? { id: "d1", status: "success", logs: "built\n" } : undefined),
                        find: async () => ({ data: [] })
                    }),
                invoke
            }),
            url: "https://cp.example"
        });
        context.setJsonModeForTest(true);
        stdout = [];
        vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
            stdout.push(String(chunk));
            return true;
        }) as typeof process.stdout.write);
        vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
            said.push(String(chunk));
            return true;
        }) as typeof process.stderr.write);
    });

    afterEach(() => {
        context.setJsonModeForTest(false);
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        fs.rmSync(home, { recursive: true, force: true });
    });

    const followed = () => deployCommand(["node", "corabase", "cloud", "deploy", "--bundle", "--bundle-dir", bundleDir, "--no-source"], "shop");
    const dotenv = () => fs.readFileSync(path.join(project, ".env"), "utf-8");

    it("asks for the app's key with the project's token, writes it into .env, and prints it nowhere", async () => {
        await followed();

        expect(appKeyAsks).toEqual([{ authorization: `Bearer ${PROJECT_TOKEN}`, body: { projectId: "proj_1" } }]);
        expect(dotenv()).toBe(`SECRET=never\nVITE_API_URL=http://localhost:3001\nCORABASE_API_TOKEN=${APP_KEY}\n`);
        const result = JSON.parse(stdout.join(""));
        expect(result).toMatchObject({
            success: true,
            status: "success",
            appKey: { ok: true, env: "CORABASE_API_TOKEN", scopes: ["data:read", "data:write"], expiresAt: "2026-10-23T12:00:00.000Z" }
        });
        expect([...stdout, ...said].join("\n")).not.toContain(APP_KEY);
    });

    it("asks nothing when .env already has a key", async () => {
        fs.appendFileSync(path.join(project, ".env"), "CORABASE_API_TOKEN=rk_live_made_by_hand\n");
        await followed();
        expect(appKeyAsks).toEqual([]);
        expect("appKey" in JSON.parse(stdout.join(""))).toBe(false);
    });

    it("asks nothing when the deploy is not followed: it has not built the app yet", async () => {
        await deploy("--no-source");
        expect(appKeyAsks).toEqual([]);
    });

    it("still succeeds when the key is refused, and says why", async () => {
        appKeyAnswer = () => new Response(JSON.stringify({
            error: { code: "upstream_error", message: "The project's app refused the platform's credential." }
        }), { status: 502 });

        // A 502 is asked again (the app's gateway may be answering for an app
        // still rolling out), 5 s apart: the clock is faked so the four asks
        // do not take 15 s of real time.
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        try {
            let settled = false;
            const run = followed().finally(() => { settled = true; });
            while (!settled) {
                await vi.advanceTimersByTimeAsync(1_000);
                await new Promise((resolve) => setImmediate(resolve));
            }
            await run;
        } finally {
            vi.useRealTimers();
        }

        expect(appKeyAsks).toHaveLength(4);
        expect(process.exitCode ?? 0).toBe(0);
        expect(JSON.parse(stdout.join(""))).toMatchObject({
            success: true,
            appKey: { ok: false, error: { code: "upstream_error", message: "The project's app refused the platform's credential." } }
        });
        expect(said.join("\n")).toContain("CORABASE_API_TOKEN was not written");
        expect(dotenv()).not.toContain("CORABASE_API_TOKEN");
    });
});
