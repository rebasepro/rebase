/**
 * The runtime image's entrypoint (`infra/docker/entrypoint.mjs`), run for real
 * against a temporary image layout and bundle.
 *
 * Two things it must get right before it writes anything into a bundle:
 *
 * - A bundle built for another runtime contract is refused BEFORE the
 *   framework stitch. The stitch replaces the bundle's vendored
 *   `node_modules/@rebasepro/*` with symlinks into this image; done to a
 *   contract-2 bundle the image then refuses, rolling back to a contract-2
 *   image (what the refusal advises) meets links into an image that is gone.
 * - A symlink already in the bundle counts only when it resolves to the
 *   image's copy. A dangling link, or one into another tree, is relinked.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ENTRYPOINT = path.join(ROOT, "infra", "docker", "entrypoint.mjs");

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/**
 * An image layout: the entrypoint beside a `node_modules` holding stand-ins
 * for the framework packages. `@corabase/types` carries the contract constants
 * the entrypoint reads; `@corabase/server` records what `runFromBundle` got.
 */
function makeImage(dir, contract = 3) {
    const app = path.join(dir, "app");
    fs.mkdirSync(app, { recursive: true });
    fs.copyFileSync(ENTRYPOINT, path.join(app, "entrypoint.mjs"));
    const modules = path.join(app, "node_modules");

    writeJson(path.join(modules, "@corabase", "types", "package.json"), {
        name: "@corabase/types", type: "module", exports: { ".": "./index.js" }
    });
    fs.writeFileSync(path.join(modules, "@corabase", "types", "index.js"),
        `export const RUNTIME_CONTRACT_VERSION = ${contract};\n` +
        "export const BUNDLE_FORMAT_VERSION = 3;\n" +
        "export const LEGACY_LAYOUT_REMEDY = \"run the codemod and rebuild\";\n");

    writeJson(path.join(modules, "@corabase", "server", "package.json"), {
        name: "@corabase/server", type: "module",
        exports: { ".": "./index.js", "./esm-resolve-cache": "./cache.js" }
    });
    fs.writeFileSync(path.join(modules, "@corabase", "server", "cache.js"), "export function installEsmResolveCache() {}\n");
    fs.writeFileSync(path.join(modules, "@corabase", "server", "index.js"),
        "export async function runFromBundle(options) { console.log(\"RUN \" + JSON.stringify(options)); }\n");
    return { app, modules };
}

function makeBundle(dir, contract) {
    const bundle = path.join(dir, "bundle");
    writeJson(path.join(bundle, "manifest.json"), {
        bundleFormat: 3,
        runtime: { range: "^1", builtAgainst: contract === 2 ? "0.38.1" : "0.40.0", contract },
        app: "backend",
        kind: "backend",
        entry: {}
    });
    return bundle;
}

function runEntrypoint(app, bundle) {
    const env = { ...process.env, CORABASE_BUNDLE: bundle, NODE_ENV: "test" };
    for (const key of Object.keys(env)) {
        if ((key.startsWith("CORABASE_") || key.startsWith("REBASE_")) && key !== "CORABASE_BUNDLE") delete env[key];
    }
    return spawnSync(process.execPath, [path.join(app, "entrypoint.mjs")], { env, encoding: "utf8" });
}

function tmp() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "entrypoint-stitch-"));
}

test("a contract-2 bundle is refused before its vendored framework packages are touched", (t) => {
    const dir = tmp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { app } = makeImage(dir);
    const bundle = makeBundle(dir, 2);
    const vendored = path.join(bundle, "node_modules", "@rebasepro", "server");
    writeJson(path.join(vendored, "package.json"), { name: "@rebasepro/server", version: "0.38.1" });

    const result = runEntrypoint(app, bundle);

    assert.equal(result.status, 1, `expected a refusal, got exit ${result.status}\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /runtime contract v2/);
    assert.match(result.stderr, /implements v3/);
    assert.doesNotMatch(result.stdout, /^RUN /m);
    const stat = fs.lstatSync(vendored);
    assert.ok(!stat.isSymbolicLink() && stat.isDirectory(), "the bundle's @rebasepro/server is still its own directory");
    assert.equal(JSON.parse(fs.readFileSync(path.join(vendored, "package.json"), "utf8")).version, "0.38.1");
    assert.ok(!fs.existsSync(path.join(bundle, "node_modules", "@corabase")), "nothing was linked into the bundle");
});

test("a bundle that declares no runtime contract is refused before the stitch", (t) => {
    const dir = tmp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { app } = makeImage(dir);
    const bundle = makeBundle(dir, undefined);

    const result = runEntrypoint(app, bundle);

    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /declares no runtime contract/);
    assert.ok(!fs.existsSync(path.join(bundle, "node_modules")), "nothing was linked into the bundle");
});

test("a contract-3 bundle boots, and a dangling or foreign framework link is relinked to the image's copy", (t) => {
    const dir = tmp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { app, modules } = makeImage(dir);
    const bundle = makeBundle(dir, 3);
    const scope = path.join(bundle, "node_modules", "@rebasepro");
    fs.mkdirSync(scope, { recursive: true });
    // Left by an image whose /app is gone: dangling.
    fs.symlinkSync(path.join(dir, "gone", "@corabase", "server"), path.join(scope, "server"), "dir");
    // Into some other tree: resolves, but not to the image's copy.
    const elsewhere = path.join(dir, "elsewhere", "types");
    writeJson(path.join(elsewhere, "package.json"), { name: "@rebasepro/types" });
    fs.symlinkSync(elsewhere, path.join(scope, "types"), "dir");

    const result = runEntrypoint(app, bundle);

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /^RUN /m);
    for (const [pkg, provided] of [["@rebasepro/server", "@corabase/server"], ["@rebasepro/types", "@corabase/types"], ["@corabase/server", "@corabase/server"]]) {
        const link = path.join(bundle, "node_modules", pkg);
        assert.ok(fs.lstatSync(link).isSymbolicLink(), `${pkg} is a link`);
        assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(modules, provided)), `${pkg} resolves to the image's ${provided}`);
    }
});
