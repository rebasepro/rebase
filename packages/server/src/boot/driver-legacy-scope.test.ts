/**
 * A bundle built before the rename to Corabase (0.39) carries its driver as
 * `@rebasepro/server-postgres`; the runtime asks for `@corabase/server-postgres`.
 * Without the fallback every deployed bundle fails to boot on the first image
 * after the rename, with "Cannot find package '@corabase/server-postgres'".
 */
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { resolveBundlePackage } from "./driver";

let scratch: string;

beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "driver-legacy-"));
});

afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
});

function install(scope: string, name: string): string {
    const dir = path.join(scratch, "node_modules", scope, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: `${scope}/${name}`, main: "index.js" }));
    fs.writeFileSync(path.join(dir, "index.js"), "module.exports = {};");
    return dir;
}

describe("resolveBundlePackage across the 0.39 rename", () => {
    it("finds a driver the bundle installed under the old scope", () => {
        const dir = install("@rebasepro", "server-postgres");
        const resolved = resolveBundlePackage("@corabase/server-postgres", [scratch]);
        expect(resolved.specifier).toBe(pathToFileURL(path.join(dir, "index.js")).href);
    });

    it("finds a driver under the new scope when the manifest names the old one", () => {
        const dir = install("@corabase", "server-postgres");
        const resolved = resolveBundlePackage("@rebasepro/server-postgres", [scratch]);
        expect(resolved.specifier).toBe(pathToFileURL(path.join(dir, "index.js")).href);
    });

    it("prefers the name it was asked for when both are installed", () => {
        install("@rebasepro", "server-postgres");
        const dir = install("@corabase", "server-postgres");
        const resolved = resolveBundlePackage("@corabase/server-postgres", [scratch]);
        expect(resolved.specifier).toBe(pathToFileURL(path.join(dir, "index.js")).href);
    });

    it("falls back to the bare name when neither is in the bundle", () => {
        expect(resolveBundlePackage("@corabase/server-postgres", [scratch]).specifier).toBe("@corabase/server-postgres");
    });
});
