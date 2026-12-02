/**
 * The static read of a frontend's Vite config that `cora build` (refuses),
 * `cora dev` (warns) and `cora verify` (`cms-backend-guard-missing`) share:
 * does the frontend build with `corabaseBackendGuard()`?
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, describe, expect, it } from "vitest";
import * as tsm from "ts-morph";

import { assertBackendGuarded, backendGuardStates, readViteConfigGuard } from "./backend-guard";

const TEMPLATE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "templates", "template");

const read = (text: string) => readViteConfigGuard(tsm, "vite.config.ts", text).state;

describe("readViteConfigGuard", () => {
    it("is guarded when the guard is imported from @corabase/app/vitePlugin and called — by name, aliased, or through a namespace", () => {
        expect(read("import { corabaseBackendGuard } from \"@corabase/app/vitePlugin\";\nexport default { plugins: [corabaseBackendGuard()] };")).toBe("guarded");
        expect(read("import { corabaseBackendGuard as guard } from \"@corabase/app/vitePlugin\";\nexport default { plugins: [guard({ backendDir: \"../api\" })] };")).toBe("guarded");
        expect(read("import * as rebase from \"@corabase/app/vitePlugin\";\nexport default { plugins: [rebase.corabaseBackendGuard()] };")).toBe("guarded");
    });

    it("is guarded under the pre-0.39 names, before and after `cora upgrade` rewrites the import path", () => {
        expect(read("import { corabaseBackendGuard } from \"@rebasepro/app/vitePlugin\";\nexport default { plugins: [corabaseBackendGuard()] };")).toBe("guarded");
        expect(read("import { corabaseBackendGuard } from \"@corabase/app/vitePlugin\";\nexport default { plugins: [corabaseBackendGuard()] };")).toBe("guarded");
        expect(read("import * as guards from \"@rebasepro/app/vitePlugin\";\nexport default { plugins: [guards.corabaseBackendGuard()] };")).toBe("guarded");
    });

    it("is missing when the guard is only imported, only mentioned, or imported from elsewhere", () => {
        expect(read("import { corabaseBackendGuard } from \"@corabase/app/vitePlugin\";\nexport default { plugins: [] };")).toBe("missing");
        expect(read("// corabaseBackendGuard()\nexport default { plugins: [] };")).toBe("missing");
        expect(read("import { corabaseBackendGuard } from \"some-fork\";\nexport default { plugins: [corabaseBackendGuard()] };")).toBe("missing");
    });

    it("cannot tell when the config imports a local module, which may add the guard", () => {
        const result = readViteConfigGuard(tsm, "vite.config.ts", "import { preset } from \"../vite.shared\";\nexport default preset();");
        expect(result.state).toBe("unknown");
        expect(result.reason).toContain("../vite.shared");
    });

    it("points at the config's `plugins`", () => {
        expect(readViteConfigGuard(tsm, "vite.config.ts", "export default {\n    base: \"/\",\n    plugins: []\n};").line).toBe(3);
    });

    it("finds the guard in the scaffold's own template", () => {
        expect(read(fs.readFileSync(path.join(TEMPLATE, "frontend", "vite.config.ts"), "utf-8"))).toBe("guarded");
    });
});

describe("backendGuardStates / assertBackendGuarded", () => {
    let root: string;
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    function project(files: Record<string, string>): string {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-backend-guard-"));
        for (const [rel, text] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), text);
        }
        return root;
    }

    it("reads frontend/ and every static app's root, and refuses a build when one lacks the guard", async () => {
        project({
            "corabase.json": JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend", runtime: "managed" }, site: { type: "static", root: "site", output: "site/dist" } } }),
            "backend/schema/index.ts": "",
            "frontend/vite.config.ts": "import { corabaseBackendGuard } from \"@corabase/app/vitePlugin\";\nexport default { plugins: [corabaseBackendGuard()] };",
            "site/vite.config.ts": "export default { plugins: [] };"
        });
        const states = await backendGuardStates(root);
        expect(states.map(s => `${s.viteConfig} ${s.state}`).sort()).toEqual(["frontend/vite.config.ts guarded", "site/vite.config.ts missing"]);
        await expect(assertBackendGuarded(root)).rejects.toThrow(/site\/vite\.config\.ts does not use corabaseBackendGuard\(\)/);
    });

    it("has nothing to check without backend/, or without a Vite config", async () => {
        project({ "frontend/vite.config.ts": "export default {};" });
        expect(await backendGuardStates(root)).toEqual([]);
        fs.rmSync(root, { recursive: true, force: true });
        project({ "backend/index.ts": "", "frontend/src/main.ts": "" });
        expect(await backendGuardStates(root)).toEqual([]);
        await expect(assertBackendGuarded(root)).resolves.toBeUndefined();
    });
});
