/**
 * The bundle boot reads `CORABASE_BUNDLE`, `CORABASE_BUNDLE_URL` and others
 * before it validates the environment or builds a backend, so a `REBASE_*`
 * name set after `@corabase/server` was imported has to be copied there too —
 * not only by `loadEnv` and `createCorabaseBackend`, which run later.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { BUNDLE_FORMAT_VERSION, RUNTIME_CONTRACT_VERSION } from "@corabase/types";
import { bootFromBundle } from "./boot";
import type { BootedRuntime } from "./boot";

let scratch: string;
let booted: BootedRuntime | undefined;

function writeStaticBundle(): string {
    const dir = path.join(scratch, "dist-bundle");
    fs.mkdirSync(path.join(dir, "static/site"), { recursive: true });
    fs.writeFileSync(path.join(dir, "static/site/index.html"), "LEGACY_BUNDLE_INDEX");
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
        bundleFormat: BUNDLE_FORMAT_VERSION,
        runtime: { range: "^1",
builtAgainst: "1.0.0",
contract: RUNTIME_CONTRACT_VERSION },
        schemaVersion: "",
        app: "web",
        kind: "static",
        entry: { static: [{ path: "/",
dir: "static/site",
spa: true }] },
        hooks: { native: false },
        deps: { declared: {} },
        build: { cli: "test",
node: "22",
createdAt: "2026-12-01T00:00:00Z" }
    }));
    return dir;
}

const touched = ["REBASE_BUNDLE", "CORABASE_BUNDLE", "CORABASE_BUNDLE_URL", "REBASE_BUNDLE_URL"];
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-boot-legacy-env-"));
    for (const name of touched) {
        saved[name] = process.env[name];
        delete process.env[name];
    }
});

afterAll(async () => {
    await booted?.shutdown().catch(() => {});
    for (const name of touched) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
    }
    fs.rmSync(scratch, { recursive: true,
force: true });
});

test("a REBASE_BUNDLE set after import locates the bundle", async () => {
    process.env.REBASE_BUNDLE = writeStaticBundle();
    booted = await bootFromBundle({ listen: false,
handleSignals: false });
    const res = await booted.app.fetch(new Request("http://localhost/"));
    expect(await res.text()).toContain("LEGACY_BUNDLE_INDEX");
});
