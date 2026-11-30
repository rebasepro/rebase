import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
    BUNDLED_UI_CONFIG,
    buildBundle,
    bundleSqlFiles,
    bundleUiConfig,
    bundledNpmrc,
    buildStaticBundle,
    composeBundleManifest,
    collectDeclaredDependencies,
    detectDeclaredDepConflicts,
    detectFrameworkDepDrift,
    detectNativeDependencies,
    detectStorageAuthorize,
    findIgnoredConfigStorageAuthorize,
    findUnusedServerEntry,
    foldStaticIntoBundle,
    normalizeEsmSpecifiers,
    vendorDependencies,
    VENDOR_SIZE_MAX_BYTES
} from "./bundle";

let scratch: string;

beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-bundle-build-"));
});

afterEach(() => {
    fs.rmSync(scratch, { recursive: true,
force: true });
});

function write(relative: string, content: string): string {
    const full = path.join(scratch, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
}

/**
 * TypeScript emits import specifiers untouched, so a project written with
 * `moduleResolution: "bundler"` produces JavaScript that Node cannot load:
 * extensionless paths and directory imports are both rejected by the ESM
 * loader. Nothing bundles a Corabase bundle, so the build has to finish the job.
 */
describe("normalizeEsmSpecifiers", () => {
    it("adds the extension to a relative import", () => {
        write("posts.js", "export default {};");
        const file = write("authors.js", 'import posts from "./posts";\n');

        const result = normalizeEsmSpecifiers(scratch);

        expect(result.rewritten).toBe(1);
        expect(fs.readFileSync(file, "utf8")).toContain('"./posts.js"');
    });

    it("resolves a directory import to its index", () => {
        write("schema/index.js", "export const posts = {};");
        const file = write("index.js", 'export { posts } from "./schema";\n');

        normalizeEsmSpecifiers(scratch);

        expect(fs.readFileSync(file, "utf8")).toContain('"./schema/index.js"');
    });

    it("handles every import form the compiler emits", () => {
        write("dep.js", "export default {};");
        write("side.js", "");
        const file = write("all.js", [
            'import a from "./dep";',
            'import { b } from "./dep";',
            'export { c } from "./dep";',
            'export * from "./dep";',
            'import "./side";',
            'const d = await import("./dep");'
        ].join("\n"));

        normalizeEsmSpecifiers(scratch);
        const content = fs.readFileSync(file, "utf8");

        expect(content.match(/"\.\/dep\.js"/g)).toHaveLength(5);
        expect(content).toContain('"./side.js"');
    });

    it("leaves an already-complete specifier alone", () => {
        write("posts.js", "export default {};");
        const file = write("authors.js", 'import posts from "./posts.js";\n');

        const result = normalizeEsmSpecifiers(scratch);

        expect(result.rewritten).toBe(0);
        expect(fs.readFileSync(file, "utf8")).toContain('"./posts.js"');
    });

    it("never touches bare package specifiers", () => {
        const file = write("a.js", 'import { z } from "zod";\nimport x from "@scope/pkg";\n');

        normalizeEsmSpecifiers(scratch);

        expect(fs.readFileSync(file, "utf8")).toContain('"zod"');
        expect(fs.readFileSync(file, "utf8")).toContain('"@scope/pkg"');
    });

    it("reports a specifier it could not resolve rather than guessing", () => {
        write("a.js", 'import missing from "./nope";\n');

        const result = normalizeEsmSpecifiers(scratch);

        expect(result.rewritten).toBe(0);
        expect(result.unresolved).toHaveLength(1);
        expect(result.unresolved[0]).toContain("./nope");
    });

    /**
     * tsx imports JSON however it is written; Node refuses one that does not
     * say it is JSON. So a function that ran under `rebase dev` was skipped at
     * boot on the runtime, with the file sitting right there in the bundle.
     */
    it("says a relative JSON import is JSON, which Node requires and tsx does not", () => {
        write("lines.json", "{}");
        const file = write("a.js", 'import lines from "./lines.json";\nimport "./lines.json";\n');

        const result = normalizeEsmSpecifiers(scratch);

        expect(fs.readFileSync(file, "utf8")).toBe(
            'import lines from "./lines.json" with { type: "json" };\nimport "./lines.json" with { type: "json" };\n'
        );
        expect(result.rewritten).toBe(2);
        expect(result.unresolved).toEqual([]);
    });

    it("says a dynamic JSON import is JSON too", () => {
        write("lines.json", "{}");
        const file = write("a.js", 'const lines = await import("./lines.json");\n');

        normalizeEsmSpecifiers(scratch);

        expect(fs.readFileSync(file, "utf8")).toBe('const lines = await import("./lines.json", { with: { type: "json" } });\n');
    });

    it("leaves a JSON import alone that already says so", () => {
        write("lines.json", "{}");
        const source = 'import a from "./lines.json" with { type: "json" };\nconst b = await import("./lines.json", { with: { type: "json" } });\n';
        const file = write("a.js", source);

        const result = normalizeEsmSpecifiers(scratch);

        expect(fs.readFileSync(file, "utf8")).toBe(source);
        expect(result.rewritten).toBe(0);
    });

    /**
     * An extension on a specifier says nothing about the file being there, and
     * these imports were waved through as "already resolvable": a bundle missing
     * a file one of its modules imports built without a word.
     */
    it("reports an import with an extension whose file is not in the output", () => {
        write("a.js", 'import lines from "./lines.json" with { type: "json" };\nimport dep from "./dep.js";\n');

        const result = normalizeEsmSpecifiers(scratch);

        expect(result.unresolved).toEqual(["a.js → ./lines.json", "a.js → ./dep.js"]);
    });

    it("rewrites an explicit .ts specifier to the emitted .js", () => {
        write("dep.js", "export default {};");
        const file = write("a.js", 'import dep from "./dep.ts";\n');

        normalizeEsmSpecifiers(scratch);

        expect(fs.readFileSync(file, "utf8")).toContain('"./dep.js"');
    });

    it("skips node_modules", () => {
        const vendored = write("node_modules/pkg/index.js", 'import x from "./other";\n');

        normalizeEsmSpecifiers(scratch);

        expect(fs.readFileSync(vendored, "utf8")).toContain('"./other"');
    });

    /**
     * The stock template's own `config/resources.ts` documents
     * `import { media } from "../resources";` inside a docblock, so every
     * `rebase build` of an untouched scaffold warned about an import that is
     * prose. A warning that is wrong on the default project is a warning nobody
     * reads when it is right.
     */
    it("does not report a specifier written inside a comment", () => {
        const file = write("resources.js", [
            "/**",
            " * Point a property at it by handle:",
            " *",
            ' * import { media } from "../resources";',
            " */",
            'export const media = {};',
            '// import legacy from "./gone";'
        ].join("\n"));

        const result = normalizeEsmSpecifiers(scratch);

        expect(result.unresolved).toEqual([]);
        // And the comment is left exactly as written — a build must not edit
        // the prose it declines to act on.
        expect(fs.readFileSync(file, "utf8")).toContain('import { media } from "../resources";');
    });

    it("still rewrites a real import on a line that also carries a comment", () => {
        write("dep.js", "export default {};");
        const file = write("a.js", 'import dep from "./dep"; // was: import dep from "./old"\n');

        const result = normalizeEsmSpecifiers(scratch);

        expect(result.rewritten).toBe(1);
        expect(result.unresolved).toEqual([]);
        expect(fs.readFileSync(file, "utf8")).toContain('"./dep.js"');
        expect(fs.readFileSync(file, "utf8")).toContain('"./old"');
    });

    /**
     * A `//` inside a string is the common shape of this going wrong: every URL
     * in the tree has one, and treating it as a comment would hide the rest of
     * the line — including a real import.
     */
    it("does not mistake a URL in a string for a comment", () => {
        write("dep.js", "export default {};");
        const file = write("a.js", [
            'export const docs = "https://corabase.dev/docs";',
            'import dep from "./dep";'
        ].join("\n"));

        const result = normalizeEsmSpecifiers(scratch);

        expect(result.rewritten).toBe(1);
        expect(fs.readFileSync(file, "utf8")).toContain('"./dep.js"');
    });

    it("does not let an unterminated quote run past its line", () => {
        // A regex literal holding a quote (`/["']/`) reads as an opening string
        // to a scanner that does not parse regexes. Ending the span at the
        // newline bounds the mistake to the line it started on.
        write("dep.js", "export default {};");
        const file = write("a.js", [
            'export const quoted = /["]/;',
            'import dep from "./dep";'
        ].join("\n"));

        normalizeEsmSpecifiers(scratch);

        expect(fs.readFileSync(file, "utf8")).toContain('"./dep.js"');
    });
});

describe("collectDeclaredDependencies", () => {
    it("never declares a package of this project's own workspace, however it resolved", () => {
        // Resolved to the registry's package of the same name, which is what
        // pnpm did for a scaffold: the bundle would have installed it.
        write("frontend/package.json", JSON.stringify({ name: "my-app-frontend", version: "1.0.0" }));
        write("backend/package.json", JSON.stringify({
            name: "my-app-backend",
            dependencies: { "my-app-frontend": "*", pg: "^8.0.0" }
        }));
        write("backend/node_modules/my-app-frontend/package.json", JSON.stringify({ version: "1.1.2" }));

        expect(collectDeclaredDependencies(scratch)).toEqual({ pg: "^8.0.0" });
    });

    it("gathers dependencies from the project's packages", () => {
        // Not zod: the image supplies that one, and a bundle carrying a second
        // copy makes `loadEnv({ extend })` reject every defaulted field. See
        // RUNTIME_PROVIDED, and the test below.
        write("backend/package.json", JSON.stringify({ dependencies: { pg: "^8.0.0" } }));
        write("package.json", JSON.stringify({ dependencies: { dayjs: "^1.11.0" } }));

        expect(collectDeclaredDependencies(scratch)).toEqual({ dayjs: "^1.11.0",
pg: "^8.0.0" });
    });

    it("omits packages the runtime image already provides", () => {
        // Installing a second copy of the server beside the one running the
        // process is wasted space at best and a version conflict at worst.
        write("backend/package.json", JSON.stringify({
            dependencies: { "@rebasepro/server": "^0.11.0",
hono: "^4.0.0",
pg: "^8.0.0" }
        }));

        expect(collectDeclaredDependencies(scratch)).toEqual({ pg: "^8.0.0" });
    });

    it("omits workspace protocol versions, which mean nothing outside the repo", () => {
        write("backend/package.json", JSON.stringify({
            dependencies: { "my-config": "workspace:*",
pg: "^8.0.0" }
        }));

        expect(collectDeclaredDependencies(scratch)).toEqual({ pg: "^8.0.0" });
    });

    it("omits a plain-range dep that resolves to an in-repo workspace package", () => {
        // A shared package of the project's own, depended on by name with a
        // plain `"*"` (not `workspace:`) and symlinked to `../shared`. The
        // registry has never heard of it, so declaring it would make the
        // runtime try — and fail — to `npm install` it.
        write("shared/package.json", JSON.stringify({ name: "acme-shared" }));
        write("backend/package.json", JSON.stringify({
            dependencies: { "acme-shared": "*",
pg: "^8.0.0" }
        }));
        fs.mkdirSync(path.join(scratch, "backend/node_modules"), { recursive: true });
        fs.symlinkSync(
            path.join("..", "..", "shared"),
            path.join(scratch, "backend/node_modules/acme-shared")
        );

        expect(collectDeclaredDependencies(scratch)).toEqual({ pg: "^8.0.0" });
    });

    it("keeps a plain-range dep that resolves to a real registry install", () => {
        // A registry package's node_modules entry is a real directory, not a link
        // back into the repo — it must stay in the declared set.
        write("backend/package.json", JSON.stringify({ dependencies: { leftpad: "^1.0.0" } }));
        write("backend/node_modules/leftpad/package.json", JSON.stringify({ name: "leftpad" }));

        expect(collectDeclaredDependencies(scratch)).toEqual({ leftpad: "^1.0.0" });
    });

    it("ignores an unparseable package.json rather than failing the build", () => {
        write("backend/package.json", "{ broken");
        write("package.json", JSON.stringify({ dependencies: { dayjs: "^1.11.0" } }));

        expect(collectDeclaredDependencies(scratch)).toEqual({ dayjs: "^1.11.0" });
    });

    it("lets the backend's own range win over the project root's", () => {
        // The root is a workspace root: it holds the scripts every workspace
        // shares, and its ranges were never exercised by the code in the bundle.
        // The backend's were — it is the app being packaged. The stock scaffold
        // shipped `dotenv ^16` at the root and `^17.4.2` in `backend/`, and the
        // root used to win, so every default project's bundle told the managed
        // runtime to install a major the backend had never compiled against.
        write("package.json", JSON.stringify({ dependencies: { dotenv: "^17.0.0" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { dotenv: "^17.4.2" } }));

        expect(collectDeclaredDependencies(scratch)).toEqual({ dotenv: "^17.4.2" });
    });

    it("refuses two ranges no single version satisfies, naming both files", () => {
        write("package.json", JSON.stringify({ dependencies: { dotenv: "^16.0.0" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { dotenv: "^17.4.2" } }));

        expect(() => collectDeclaredDependencies(scratch))
            .toThrow(/dotenv: \^16\.0\.0 \(package\.json\) vs \^17\.4\.2 \(backend\/package\.json\)/);
    });

    it.each([
        ["file:", "file:../vendorlib"],
        ["link:", "link:../vendorlib"],
        ["portal:", "portal:../vendorlib"],
        ["git+", "git+https://example.com/a/b.git"],
        ["a bare relative path", "../vendorlib"]
    ])("refuses a %s specifier the runtime cannot install", (_label, specifier) => {
        // These resolve on the machine that built the bundle and nowhere else.
        // Left in `deps.declared` they fail at the deploy's install step —
        // minutes later, in a pod, with nobody watching.
        write("backend/package.json", JSON.stringify({
            dependencies: { "my-shared": specifier }
        }));

        expect(() => collectDeclaredDependencies(scratch))
            .toThrow(/backend\/package\.json declares "my-shared"/);
    });

    it("strips zod, which the image supplies", () => {
        // A project declaring zod is completely ordinary — it is how you extend
        // `loadEnv`. Carrying it into the bundle is what breaks: the schema is
        // then built by a different zod than the one parsing it, every
        // `.default()` is rejected, and the deploy reports success while running
        // no crons.
        write("backend/package.json", JSON.stringify({ dependencies: { zod: "^4.0.0", pg: "^8.0.0" } }));

        expect(collectDeclaredDependencies(scratch)).toEqual({ pg: "^8.0.0" });
    });
});

describe("detectNativeDependencies", () => {
    it("flags a known native package by name", () => {
        const found = detectNativeDependencies(scratch, { sharp: "^0.33.0" });

        expect(found).toHaveLength(1);
        expect(found[0].name).toBe("sharp");
    });

    it("flags a package that builds a native addon", () => {
        write("node_modules/thing/package.json", JSON.stringify({ name: "thing" }));
        write("node_modules/thing/binding.gyp", "{}");

        const found = detectNativeDependencies(scratch, { thing: "^1.0.0" });

        expect(found[0]).toMatchObject({ name: "thing" });
        expect(found[0].reason).toMatch(/binding\.gyp/);
    });

    it("flags an install script that compiles native code", () => {
        write("node_modules/thing/package.json", JSON.stringify({
            name: "thing",
            scripts: { install: "node-gyp rebuild" }
        }));

        expect(detectNativeDependencies(scratch, { thing: "^1.0.0" })[0].reason)
            .toMatch(/install script/);
    });

    it("flags a prebuilt binary", () => {
        write("node_modules/thing/package.json", JSON.stringify({ name: "thing" }));
        write("node_modules/thing/build/Release/thing.node", "");

        expect(detectNativeDependencies(scratch, { thing: "^1.0.0" })[0].reason)
            .toMatch(/prebuilt/);
    });

    it("follows transitive dependencies", () => {
        write("node_modules/top/package.json", JSON.stringify({
            name: "top",
            dependencies: { inner: "^1.0.0" }
        }));
        write("node_modules/inner/package.json", JSON.stringify({ name: "inner" }));
        write("node_modules/inner/binding.gyp", "{}");

        expect(detectNativeDependencies(scratch, { top: "^1.0.0" }).map(f => f.name))
            .toEqual(["inner"]);
    });

    it("passes a plain JavaScript dependency graph", () => {
        write("node_modules/pure/package.json", JSON.stringify({ name: "pure" }));
        write("node_modules/pure/index.js", "export default 1;");

        expect(detectNativeDependencies(scratch, { pure: "^1.0.0" })).toEqual([]);
    });

    it("terminates on a dependency cycle", () => {
        write("node_modules/a/package.json", JSON.stringify({ name: "a",
dependencies: { b: "1" } }));
        write("node_modules/b/package.json", JSON.stringify({ name: "b",
dependencies: { a: "1" } }));

        expect(detectNativeDependencies(scratch, { a: "^1.0.0" })).toEqual([]);
    });
});

/**
 * `rebase dev` runs `backend/src/index.ts` when a project has one; a bundle
 * never does. A project with routes in that file therefore worked locally,
 * built clean and 404'd in production, with nothing said anywhere.
 */
describe("detecting a server entrypoint the bundle ignores", () => {
    it("finds the conventional entrypoint", () => {
        write("backend/src/index.ts", "export default {};");
        expect(findUnusedServerEntry(scratch, "backend/functions")).toBe("backend/src/index.ts");
    });

    it("finds one beside relocated functions", () => {
        write("api/src/index.ts", "export default {};");
        expect(findUnusedServerEntry(scratch, "api/functions")).toBe("api/src/index.ts");
    });

    it("says nothing when the project has no entrypoint of its own", () => {
        write("backend/functions/hello.ts", "export default {};");
        expect(findUnusedServerEntry(scratch, "backend/functions")).toBeUndefined();
    });
});

describe("storage access-control detection", () => {
    /** A compiled `backend/storage.js`; returns the module the manifest records. */
    const write = (contents: string): string => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-storage-detect-"));
        fs.writeFileSync(path.join(dir, "storage.js"), contents);
        return path.join(dir, "storage");
    };

    it("finds a directly exported hook", () => {
        expect(detectStorageAuthorize(write("export const storageAuthorize = () => true;"))).toBe(true);
        expect(detectStorageAuthorize(write("export function storageAuthorize() {}"))).toBe(true);
        expect(detectStorageAuthorize(write("export async function storageAuthorize() {}"))).toBe(true);
    });

    it("finds it in an export clause, renamed or re-exported", () => {
        expect(detectStorageAuthorize(write("export { storageAuthorize };"))).toBe(true);
        expect(detectStorageAuthorize(write('export { authz as storageAuthorize } from "./storage.js";'))).toBe(true);
        expect(detectStorageAuthorize(write("export { buckets, storageAuthorize, hooks };"))).toBe(true);
    });

    it("does not claim a hook that is only mentioned", () => {
        // The failure that matters: reporting `true` for a bundle without a hook
        // hands back the crash loop this field exists to prevent.
        expect(detectStorageAuthorize(write("// TODO: add storageAuthorize\nexport const buckets = [];"))).toBe(false);
        expect(detectStorageAuthorize(write("const storageAuthorize = () => true;"))).toBe(false);
        expect(detectStorageAuthorize(write('export { storageAuthorizeHelper } from "./x.js";'))).toBe(false);
    });

    it("reports false when there is no storage module at all", () => {
        expect(detectStorageAuthorize(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rebase-empty-")), "storage"))).toBe(false);
    });
});

/**
 * 0.30 read `storageAuthorize` from `config/index.ts`; 0.31 reads
 * `backend/storage.ts` only. A hook left in the index was dropped with no
 * entry, no import and no word — and a project without `backend/storage.ts`
 * then deployed with no storage access control.
 */
describe("a storageAuthorize left in config/index.ts", () => {
    it("is found when the index defines it", () => {
        write("config/index.ts", "export const storageAuthorize = () => true;\n");
        expect(findIgnoredConfigStorageAuthorize(scratch)).toBe("config/index.ts");
    });

    it("is found when the index re-exports it, by name or through a wildcard", () => {
        write("config/index.ts", 'export { authz as storageAuthorize } from "./access.js";\n');
        expect(findIgnoredConfigStorageAuthorize(scratch)).toBe("config/index.ts");

        write("config/index.ts", 'export * from "./access.js";\n');
        write("config/access.ts", "export async function storageAuthorize() { return true; }\n");
        expect(findIgnoredConfigStorageAuthorize(scratch)).toBe("config/index.ts");
    });

    it("says nothing for an index that only keeps the project's own modules", () => {
        write("config/index.ts", 'export * from "./constants.js";\n// storageAuthorize moved to backend/storage.ts\n');
        write("config/constants.ts", "export const APP_NAME = \"x\";\n");
        expect(findIgnoredConfigStorageAuthorize(scratch)).toBeUndefined();
    });

    it("says nothing for a project with no config package", () => {
        write("backend/storage.ts", "export const storageAuthorize = () => true;\n");
        expect(findIgnoredConfigStorageAuthorize(scratch)).toBeUndefined();
    });
});

describe("folding a frontend into the backend bundle", () => {
    function bundleWith(manifest: Record<string, unknown>): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-fold-bundle-"));
        fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
        return dir;
    }

    function assets(files: Record<string, string>): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-fold-assets-"));
        for (const [name, contents] of Object.entries(files)) {
            const full = path.join(dir, name);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, contents);
        }
        return dir;
    }

    const fold = (bundleDir: string, assetsDir: string, over: Partial<{
        appName: string;
        path: string;
        spa: boolean;
    }> = {}) => foldStaticIntoBundle({
        bundleDir,
        assetsDir,
        appName: over.appName ?? "web",
        path: over.path ?? "/",
        spa: over.spa ?? true
    });

    it("copies the assets in and records them in the manifest", () => {
        // The runtime finds the site through `entry.static`, not by guessing a
        // directory name — so copying without recording serves nothing.
        const bundleDir = bundleWith({ bundleFormat: 1,
app: "backend",
entry: { tables: "backend/schema" } });
        const assetsDir = assets({ "index.html": "<html>",
"assets/app.js": "//",
"assets/logo.svg": "<svg>" });

        const { fileCount } = fold(bundleDir, assetsDir);

        expect(fileCount).toBe(3);
        expect(fs.existsSync(path.join(bundleDir, "static", "web", "index.html"))).toBe(true);
        expect(fs.existsSync(path.join(bundleDir, "static", "web", "assets", "app.js"))).toBe(true);
        const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8"));
        // `name` rides along so a control plane reconciling app ROWS against
        // this list can match them by name rather than re-deriving one from the
        // directory.
        expect(manifest.entry.static).toEqual([{ path: "/",
dir: "static/web",
spa: true,
name: "web" }]);
        // And it does not lose what was already there.
        expect(manifest.entry.tables).toBe("backend/schema");
    });

    it("appends a second app instead of replacing the first", () => {
        // `entry.static` used to be one string and folding overwrote it, so the
        // second app silently replaced the first — in the tree AND the manifest
        // — and the bundle deployed looking complete.
        const bundleDir = bundleWith({ bundleFormat: 1,
app: "backend",
entry: {} });
        fold(bundleDir, assets({ "index.html": "site" }), { appName: "site",
path: "/" });
        fold(bundleDir, assets({ "index.html": "admin" }), { appName: "admin",
path: "/admin" });

        expect(fs.readFileSync(path.join(bundleDir, "static", "site", "index.html"), "utf8")).toBe("site");
        expect(fs.readFileSync(path.join(bundleDir, "static", "admin", "index.html"), "utf8")).toBe("admin");

        const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8"));
        // Both, listed in mount order — the "/" app after the one beneath it,
        // whichever was folded first.
        expect(manifest.entry.static).toEqual([
            { path: "/admin",
dir: "static/admin",
spa: true,
name: "admin" },
            { path: "/",
dir: "static/site",
spa: true,
name: "site" }
        ]);
    });

    it("records an app's hostname beside its path, and lists the bundle in mount order", () => {
        // `host` is how the runtime tells two apps at "/" apart, so a fold
        // that dropped it would mount both on every hostname — and the first
        // mounted would answer for both. The order is the matching rule's:
        // longest path first, and at an equal path the app naming a hostname.
        const bundleDir = bundleWith({ bundleFormat: 1,
app: "backend",
entry: {} });
        foldStaticIntoBundle({ bundleDir, assetsDir: assets({ "index.html": "web" }), appName: "web", path: "/", spa: true });
        foldStaticIntoBundle({
            bundleDir,
            assetsDir: assets({ "index.html": "admin" }),
            appName: "admin",
            path: "/",
            host: "admin.example.com",
            spa: true,
            cms: "/"
        });
        foldStaticIntoBundle({ bundleDir, assetsDir: assets({ "index.html": "docs" }), appName: "docs", path: "/docs", spa: false });

        const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8"));
        expect(manifest.entry.static).toEqual([
            { path: "/docs", dir: "static/docs", spa: false, name: "docs" },
            { path: "/", host: "admin.example.com", dir: "static/admin", spa: true, name: "admin", cms: "/" },
            { path: "/", dir: "static/web", spa: true, name: "web" }
        ]);
    });

    it("replaces a previous fold of the SAME app rather than merging into it", () => {
        // A stale asset from the last build served alongside the new ones is a
        // cache bug that survives a deploy, which is the worst kind.
        const bundleDir = bundleWith({ bundleFormat: 1,
app: "backend",
entry: {} });
        fold(bundleDir, assets({ "old.html": "old" }));
        fold(bundleDir, assets({ "new.html": "new" }));

        expect(fs.existsSync(path.join(bundleDir, "static", "web", "new.html"))).toBe(true);
        expect(fs.existsSync(path.join(bundleDir, "static", "web", "old.html"))).toBe(false);

        const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8"));
        expect(manifest.entry.static).toHaveLength(1);
    });

    it("does not disturb a sibling app when one is rebuilt", () => {
        const bundleDir = bundleWith({ bundleFormat: 1,
app: "backend",
entry: {} });
        fold(bundleDir, assets({ "index.html": "admin" }), { appName: "admin",
path: "/admin" });
        fold(bundleDir, assets({ "index.html": "site v2" }), { appName: "site",
path: "/" });

        expect(fs.readFileSync(path.join(bundleDir, "static", "admin", "index.html"), "utf8")).toBe("admin");
    });

    it("records spa: false so a static site keeps its 404s", () => {
        const bundleDir = bundleWith({ bundleFormat: 1,
app: "backend",
entry: {} });
        fold(bundleDir, assets({ "index.html": "site" }), { appName: "docs",
path: "/docs",
spa: false });

        const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8"));
        expect(manifest.entry.static[0].spa).toBe(false);
    });

    it("refuses a bundle that has not been built", () => {
        const empty = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-fold-empty-"));
        expect(() => fold(empty, assets({ "a.html": "a" })))
            .toThrow(/build the backend bundle first/i);
    });

    it("refuses assets that do not exist, rather than shipping an empty site", () => {
        const bundleDir = bundleWith({ bundleFormat: 1,
app: "backend",
entry: {} });
        expect(() => fold(bundleDir, path.join(bundleDir, "nope")))
            .toThrow(/No built assets/i);
    });

    it("records an app's routes and frame ancestors, and nothing for an app without them", () => {
        // The runtime reads both from the bundle; a fold that dropped them
        // would serve `/sitemap.xml` from the build and refuse the CMS's frame.
        const bundleDir = bundleWith({
            bundleFormat: 2,
            app: "backend",
            entry: {},
            functions: [{ name: "sitemap", file: "functions/sitemap.js", portable: true }]
        });
        foldStaticIntoBundle({
            bundleDir,
            assetsDir: assets({ "index.html": "site" }),
            appName: "site",
            path: "/",
            host: "www.example.com",
            spa: true,
            routes: [{ path: "/sitemap.xml", function: "sitemap" }],
            frameAncestors: ["https://admin.example.com"]
        });
        foldStaticIntoBundle({ bundleDir, assetsDir: assets({ "index.html": "docs" }), appName: "docs", path: "/docs", spa: true, routes: [], frameAncestors: [] });

        const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8"));
        expect(manifest.entry.static).toEqual([
            { path: "/docs", dir: "static/docs", spa: true, name: "docs" },
            {
                path: "/",
                host: "www.example.com",
                dir: "static/site",
                spa: true,
                name: "site",
                routes: [{ path: "/sitemap.xml", function: "sitemap" }],
                frameAncestors: ["https://admin.example.com"]
            }
        ]);
    });

    it("records an app's redirects and cleanUrls, and nothing for an app without them", () => {
        // The runtime reads both from the bundle, so it never parses rebase.json.
        const bundleDir = bundleWith({ bundleFormat: 3, app: "backend", entry: {} });
        foldStaticIntoBundle({
            bundleDir,
            assetsDir: assets({ "index.html": "apex" }),
            appName: "apex",
            path: "/",
            host: "example.com",
            spa: false,
            redirects: [{ from: "/:path*", to: "https://www.example.com/:path*" }]
        });
        foldStaticIntoBundle({
            bundleDir,
            assetsDir: assets({ "index.html": "site", "privacidad.html": "p" }),
            appName: "site",
            path: "/",
            host: "www.example.com",
            spa: false,
            cleanUrls: true
        });
        foldStaticIntoBundle({ bundleDir, assetsDir: assets({ "index.html": "docs" }), appName: "docs", path: "/docs", spa: true, redirects: [], cleanUrls: false });

        const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8"));
        const byName = (name: string) => manifest.entry.static.find((app: { name: string }) => app.name === name);
        expect(byName("apex")).toEqual({
            path: "/", host: "example.com", dir: "static/apex", spa: false, name: "apex",
            redirects: [{ from: "/:path*", to: "https://www.example.com/:path*" }]
        });
        expect(byName("site")).toEqual({ path: "/", host: "www.example.com", dir: "static/site", spa: false, name: "site", cleanUrls: true });
        expect(byName("docs")).toEqual({ path: "/docs", dir: "static/docs", spa: true, name: "docs" });
    });

    it("records them on a static app built on its own, too", () => {
        const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-static-bundle-"));
        fs.writeFileSync(path.join(projectRoot, "package.json"), "{}");
        const { manifest } = buildStaticBundle({
            projectRoot,
            appName: "site",
            assetsDir: assets({ "index.html": "site" }),
            outDir: path.join(projectRoot, "dist-bundle-site"),
            runtimeRange: "*",
            redirects: [{ from: "/old", to: "/new", status: 301 }],
            cleanUrls: true
        });
        expect(manifest.entry?.static?.[0]).toMatchObject({ redirects: [{ from: "/old", to: "/new", status: 301 }], cleanUrls: true });
        fs.rmSync(projectRoot, { recursive: true, force: true });
    });

    it("refuses a route to a function the backend bundle does not contain, and lists what it has", () => {
        const bundleDir = bundleWith({
            bundleFormat: 2,
            app: "backend",
            entry: {},
            functions: [{ name: "feed", file: "functions/feed.js", portable: true }]
        });
        expect(() => foldStaticIntoBundle({
            bundleDir,
            assetsDir: assets({ "index.html": "site" }),
            appName: "site",
            path: "/",
            spa: true,
            routes: [{ path: "/sitemap.xml", function: "sitemapp" }]
        })).toThrow(/routes \/sitemap\.xml to "sitemapp".*Its functions are: feed/);
    });

    it("refuses a route when the backend has no functions at all", () => {
        // The bundle leaves `functions` out when the list is empty.
        const bundleDir = bundleWith({ bundleFormat: 2, app: "backend", entry: {} });
        expect(() => foldStaticIntoBundle({
            bundleDir,
            assetsDir: assets({ "index.html": "site" }),
            appName: "site",
            path: "/",
            spa: true,
            routes: [{ path: "/sitemap.xml", function: "sitemap" }]
        })).toThrow(/It has no functions/);
    });
});

/*
 * "What `rebase build` does with each runtime" used to live here, asserted by
 * reading `commands/build.ts` as text and matching regexes against it —
 * including an `indexOf` ordering check that a variable rename would break and
 * a genuine behavioural regression would not. It now runs the command:
 * see `commands/build.test.ts`.
 */

/**
 * The declared `@rebasepro/*` versions are the one thing a project can get badly
 * wrong and never find out locally.
 *
 * In development every one of them resolves through pnpm's workspace and `link:`
 * overrides to the checkout on disk, so the version STRINGS are never exercised.
 * They are first honoured when the runtime npm-installs them from a bundle in
 * the cloud — where the image supplies only `@rebasepro/server` and the database
 * driver comes from these declarations. A build warning is the only moment a
 * developer can be told.
 */
describe("carrying the frontend's ui-config.json to the server", () => {
    it("copies frontend/src/cms/ui-config.json into the bundle, for entry.uiConfig", () => {
        const text = JSON.stringify({ tables: { posts: { name: "Articles" } } });
        write("frontend/src/cms/ui-config.json", text);
        const outDir = path.join(scratch, "dist-bundle");
        fs.mkdirSync(outDir);
        const carried = bundleUiConfig(scratch, outDir);
        expect(carried?.entry).toBe(BUNDLED_UI_CONFIG);
        expect(fs.readFileSync(path.join(outDir, BUNDLED_UI_CONFIG), "utf8")).toBe(text);
    });

    it("carries nothing for a project without one", () => {
        const outDir = path.join(scratch, "dist-bundle");
        fs.mkdirSync(outDir);
        expect(bundleUiConfig(scratch, outDir)).toBeUndefined();
        expect(fs.existsSync(path.join(outDir, BUNDLED_UI_CONFIG))).toBe(false);
    });

    it("refuses one that is not a JSON object, naming the file", () => {
        write("frontend/src/cms/ui-config.json", "[1, 2]");
        const outDir = path.join(scratch, "dist-bundle");
        fs.mkdirSync(outDir);
        expect(() => bundleUiConfig(scratch, outDir)).toThrow(/frontend\/src\/cms\/ui-config\.json must be a JSON object/);
    });
});

describe("carrying backend/sql for the boot to apply", () => {
    it("copies the files a push applies, drafts left out, and returns each hash in apply order", async () => {
        write("backend/schema/index.ts", "export {};");
        write("backend/sql/020_trigger.sql", "CREATE TRIGGER t;");
        write("backend/sql/010_fn.sql", "CREATE FUNCTION f();");
        write("backend/sql/_introspected-left-behind.sql", "-- review me");
        write("backend/sql/notes.md", "not sql");
        const outDir = path.join(scratch, "dist-bundle");
        fs.mkdirSync(outDir);

        const carried = await bundleSqlFiles(scratch, "backend/schema", outDir);
        expect(carried?.entry).toBe("backend/sql");
        expect(carried?.files.map(file => file.name)).toEqual(["010_fn.sql", "020_trigger.sql"]);
        expect(carried?.files[0].hash).toMatch(/^[0-9a-f]{64}$/);
        expect(fs.readdirSync(path.join(outDir, "backend/sql")).sort()).toEqual(["010_fn.sql", "020_trigger.sql"]);
        expect(fs.readFileSync(path.join(outDir, "backend/sql/010_fn.sql"), "utf8")).toBe("CREATE FUNCTION f();");
    });

    it("follows a tables directory moved in rebase.json: sql sits beside it", async () => {
        write("server/tables/index.ts", "export {};");
        write("server/sql/010_fn.sql", "SELECT 1;");
        const outDir = path.join(scratch, "dist-bundle");
        fs.mkdirSync(outDir);
        expect((await bundleSqlFiles(scratch, "server/tables", outDir))?.entry).toBe("server/sql");
    });

    it("carries nothing for a project with no files, or only drafts", async () => {
        const outDir = path.join(scratch, "dist-bundle");
        fs.mkdirSync(outDir);
        expect(await bundleSqlFiles(scratch, "backend/schema", outDir)).toBeUndefined();
        write("backend/sql/_draft.sql", "-- later");
        expect(await bundleSqlFiles(scratch, "backend/schema", outDir)).toBeUndefined();
        expect(fs.existsSync(path.join(outDir, "backend/sql"))).toBe(false);
    });

    it("records the files in the manifest only when there are some", () => {
        const input = {
            runtimeRange: "^2", builtAgainst: "1.0.0", schemaVersion: "", appName: "backend",
            entry: { sql: "backend/sql" }, tableSlugs: [], functions: [], nativeModules: [],
            declaresStorageAuthorize: false, resources: undefined, declaredDeps: {},
            build: { cli: "0", node: "22", createdAt: "2026-01-01T00:00:00.000Z" }
        };
        const files = [{ name: "010_fn.sql", hash: "a".repeat(64) }];
        expect(composeBundleManifest({ ...input, sqlFiles: files }).sqlFiles).toEqual(files);
        expect("sqlFiles" in composeBundleManifest({ ...input, sqlFiles: [] })).toBe(false);
        expect("sqlFiles" in composeBundleManifest(input)).toBe(false);
    });
});

describe("detectFrameworkDepDrift", () => {
    it("flags a pin that can never reach the CLI's own version", () => {
        write("package.json", JSON.stringify({
            dependencies: { "@rebasepro/server-postgres": "^0.10.0" }
        }));

        const drift = detectFrameworkDepDrift(scratch, "0.12.0");
        expect(drift.behind.map(d => d.name)).toEqual(["@rebasepro/server-postgres"]);
        expect(drift.behind[0].file).toBe("package.json");
    });

    it("accepts a range that spans the CLI's version", () => {
        write("package.json", JSON.stringify({
            dependencies: { "@rebasepro/server-postgres": "^0.12.0" }
        }));
        expect(detectFrameworkDepDrift(scratch, "0.12.0").behind).toEqual([]);
    });

    it("reads every package.json, because the forgotten one is the problem", () => {
        // They have to be bumped together; the one nobody looks at is the one
        // that strands the deployment.
        write("package.json", JSON.stringify({
            dependencies: { "@rebasepro/server": "^0.12.0" }
        }));
        write("backend/package.json", JSON.stringify({
            dependencies: { "@rebasepro/server-postgres": "^0.10.0" }
        }));
        write("frontend/package.json", JSON.stringify({
            dependencies: { "@rebasepro/types": "^0.12.0" }
        }));

        const drift = detectFrameworkDepDrift(scratch, "0.12.0");
        expect(drift.behind.map(d => d.file)).toEqual(["backend/package.json"]);
    });

    it("looks in devDependencies too", () => {
        write("package.json", JSON.stringify({
            devDependencies: { "@rebasepro/cli": "0.10.0" }
        }));
        expect(detectFrameworkDepDrift(scratch, "0.12.0").behind).toHaveLength(1);
    });

    it("ignores packages that are not @rebasepro", () => {
        write("package.json", JSON.stringify({
            dependencies: { zod: "^3.0.0",
hono: "1.0.0" }
        }));
        expect(detectFrameworkDepDrift(scratch, "0.12.0").behind).toEqual([]);
    });

    it("says nothing about workspace and link specifiers", () => {
        // Normal inside the monorepo, and not a version range. Guessing at one
        // would produce a warning on every in-repo build, which is how a warning
        // stops being read.
        write("package.json", JSON.stringify({
            dependencies: {
                "@rebasepro/server": "workspace:*",
                "@rebasepro/server-postgres": "link:../server-postgres"
            }
        }));
        const drift = detectFrameworkDepDrift(scratch, "0.12.0");
        expect(drift.behind).toEqual([]);
        expect(drift.disagreeing).toEqual([]);
    });

    it("reports mixed-era pins even when none is behind", () => {
        write("package.json", JSON.stringify({
            dependencies: {
                "@rebasepro/server": "^0.12.0",
                "@rebasepro/cms": "^0.13.0"
            }
        }));
        const drift = detectFrameworkDepDrift(scratch, "0.12.0");
        expect(drift.behind).toEqual([]);
        expect(drift.disagreeing).toEqual(["0.12.0", "0.13.0"]);
    });

    it("does not call a caret and an exact pin of the same version a disagreement", () => {
        write("package.json", JSON.stringify({
            dependencies: {
                "@rebasepro/server": "^0.12.0",
                "@rebasepro/cms": "0.12.0"
            }
        }));
        expect(detectFrameworkDepDrift(scratch, "0.12.0").disagreeing).toEqual([]);
    });

    it("survives an unparseable package.json rather than failing the build", () => {
        write("package.json", "{ not json");
        expect(() => detectFrameworkDepDrift(scratch, "0.12.0")).not.toThrow();
    });

    it("carries the third-party conflicts the build refuses on", () => {
        write("package.json", JSON.stringify({ dependencies: { dotenv: "^16.0.0" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { dotenv: "^17.4.2" } }));

        const drift = detectFrameworkDepDrift(scratch, "0.12.0");
        expect(drift.conflicting).toHaveLength(1);
        expect(drift.conflicting[0].declarations.map(d => d.file))
            .toEqual(["package.json", "backend/package.json"]);
    });
});

/**
 * A name declared twice at ranges nothing satisfies.
 *
 * Only one of the two reaches `deps.declared`, so the other half of the project
 * was typechecked against a version the managed runtime will never install.
 */
describe("detectDeclaredDepConflicts", () => {
    it("finds a disjoint pair across two manifests", () => {
        write("package.json", JSON.stringify({ dependencies: { dotenv: "^16.0.0" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { dotenv: "^17.4.2" } }));

        const [conflict] = detectDeclaredDepConflicts(scratch);
        expect(conflict.name).toBe("dotenv");
        expect(conflict.declarations[0]).toEqual({ name: "dotenv",
range: "^16.0.0",
file: "package.json" });
        expect(conflict.declarations[1].file).toBe("backend/package.json");
    });

    it("says nothing about ranges that overlap", () => {
        // `^17.0.0` and `^17.4.2` are both satisfied by 17.4.2. A project with a
        // reason to widen one of them is not making a mistake.
        write("package.json", JSON.stringify({ dependencies: { dotenv: "^17.0.0" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { dotenv: "^17.4.2" } }));

        expect(detectDeclaredDepConflicts(scratch)).toEqual([]);
    });

    it("reads a partial caret as the wildcard it is", () => {
        // `^0` is >=0.0.0 <1.0.0 and `^0.0` is >=0.0.0 <0.1.0: 0.5.1 satisfies
        // the first and 0.0.9 the second, so neither pair is a conflict.
        write("package.json", JSON.stringify({ dependencies: { left: "^0", right: "^0.0" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { left: "^0.5.1", right: "~0.0.9" } }));

        expect(detectDeclaredDepConflicts(scratch)).toEqual([]);
    });

    it("ignores names the runtime image supplies", () => {
        // These are stripped from `deps.declared`, so a disagreement about them
        // never reaches a bundle; `disagreeing` reports the framework ones.
        write("package.json", JSON.stringify({ dependencies: { hono: "^3.0.0" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { hono: "^4.12.27" } }));

        expect(detectDeclaredDepConflicts(scratch)).toEqual([]);
    });

    /*
     * The refusal lived in `rebase build` alone, and `rebase cloud deploy` builds
     * its own bundle: the same project was refused by one and deployed by the
     * other, with half of it compiled against a version that will never be
     * installed. In the builder, every caller gets it.
     */
    it("is refused by the builder itself, before anything is built", async () => {
        write("package.json", JSON.stringify({ dependencies: { dotenv: "^16.0.0" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { dotenv: "^17.4.2" } }));
        write("backend/schema/index.ts", "export {};");

        await expect(buildBundle({ projectRoot: scratch, appName: "backend", app: { type: "backend", runtime: "managed" }, runtimeRange: "^1" }))
            .rejects.toThrow(/dotenv\n.*\^16\.0\.0 {2}\(package\.json\)\n.*\^17\.4\.2 {2}\(backend\/package\.json\)/);
        expect(fs.existsSync(path.join(scratch, "dist-bundle"))).toBe(false);
    });

    it("ignores a range it cannot parse rather than refusing the build", () => {
        write("package.json", JSON.stringify({ dependencies: { dotenv: "next" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { dotenv: "^17.4.2" } }));

        expect(detectDeclaredDepConflicts(scratch)).toEqual([]);
    });

    it("ignores workspace specifiers, which every template uses", () => {
        write("package.json", JSON.stringify({ dependencies: { "my-lib": "workspace:*" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { "my-lib": "^2.0.0" } }));

        expect(detectDeclaredDepConflicts(scratch)).toEqual([]);
    });
});

/**
 * Vendoring exists to take ~50 seconds off every managed pod start, and every
 * assertion here guards a way it could silently fail to — or silently produce a
 * tree that cannot run where it is going.
 */
describe("vendorDependencies", () => {
    function calls() {
        const ran: { cmd: string; args: string[]; cwd: string }[] = [];
        return {
            ran,
            run: (cmd: string, args: string[], cwd: string) => {
                ran.push({ cmd, args, cwd });
                fs.mkdirSync(path.join(cwd, "node_modules"), { recursive: true });
            }
        };
    }

    it("installs the declared tree into the bundle", () => {
        const { ran, run } = calls();
        const result = vendorDependencies({
            outDir: scratch,
            declared: { zod: "^3.0.0" },
            nativeModules: [],
            run
        });
        expect(result.vendored).toBe(true);
        expect(ran).toHaveLength(1);
        expect(ran[0].cwd).toBe(scratch);
        expect(ran[0].args).toContain("--omit=dev");
        expect(ran[0].args).toContain("--ignore-scripts");
    });

    it("resolves optional dependencies for the runtime image, not the build machine", () => {
        // The failure this prevents is invisible in a dependency list: esbuild is
        // pure JavaScript whose binary lives in a platform-specific optional
        // dependency, so a Mac build produces a tree that dies at import inside a
        // linux/amd64 pod.
        const { ran, run } = calls();
        vendorDependencies({ outDir: scratch, declared: { esbuild: "^0.28.0" }, nativeModules: [], run });
        expect(ran[0].args).toContain("--os=linux");
        expect(ran[0].args).toContain("--cpu=x64");
    });

    it("records the target it resolved for", () => {
        const { run } = calls();
        const result = vendorDependencies({ outDir: scratch, declared: { zod: "^3" }, nativeModules: [], run });
        expect(result.target).toMatchObject({ os: "linux", cpu: "x64" });
        expect(result.target?.node).toMatch(/^\d+$/);
    });

    it("refuses to vendor native code, and says which module", () => {
        const { ran, run } = calls();
        const result = vendorDependencies({
            outDir: scratch,
            declared: { sharp: "^0.33.0" },
            nativeModules: [{ name: "sharp", reason: "known native module" }],
            run
        });
        expect(result.vendored).toBe(false);
        expect(result.skipped).toContain("sharp");
        expect(ran).toHaveLength(0);
    });

    it("does nothing when the bundle declares no dependencies", () => {
        const { ran, run } = calls();
        const result = vendorDependencies({ outDir: scratch, declared: {}, nativeModules: [], run });
        expect(result.vendored).toBe(false);
        expect(ran).toHaveLength(0);
    });

    it("honours --no-vendor", () => {
        const { ran, run } = calls();
        const result = vendorDependencies({
            outDir: scratch, declared: { zod: "^3" }, nativeModules: [], requested: false, run
        });
        expect(result.vendored).toBe(false);
        expect(result.skipped).toContain("--no-vendor");
        expect(ran).toHaveLength(0);
    });

    it("never fails the build when npm fails", () => {
        // A bundle that could not be vendored is exactly what every project
        // shipped before this existed: slower to start, entirely functional.
        // Failing here would trade a working deploy for a faster one that does
        // not happen.
        const result = vendorDependencies({
            outDir: scratch,
            declared: { zod: "^3" },
            nativeModules: [],
            run: () => { throw new Error("ENOENT: npm not found"); }
        });
        expect(result.vendored).toBe(false);
        expect(result.skipped).toContain("npm install failed");
    });

    it("refuses a tree that installed without the driver, and removes it", () => {
        // The init container skips installing when node_modules is present, so
        // an incomplete vendored tree does not start slowly — it does not start.
        // The bundle must be left exactly as an unvendored one.
        const result = vendorDependencies({
            outDir: scratch,
            declared: { zod: "^3" },
            required: ["@rebasepro/server-postgres"],
            nativeModules: [],
            run: (_cmd, _args, cwd) => {
                fs.mkdirSync(path.join(cwd, "node_modules", "zod"), { recursive: true });
                fs.writeFileSync(path.join(cwd, "node_modules", "zod", "package.json"), "{}");
                fs.writeFileSync(path.join(cwd, "package-lock.json"), "{}");
            }
        });

        expect(result.vendored).toBe(false);
        expect(result.skipped).toContain("@rebasepro/server-postgres");
        expect(fs.existsSync(path.join(scratch, "node_modules"))).toBe(false);
        expect(fs.existsSync(path.join(scratch, "package-lock.json"))).toBe(false);
    });

    it("vendors when the driver is in the installed tree", () => {
        const result = vendorDependencies({
            outDir: scratch,
            declared: { "@rebasepro/server-postgres": "^0.16.0" },
            required: ["@rebasepro/server-postgres"],
            nativeModules: [],
            run: (_cmd, _args, cwd) => {
                const dir = path.join(cwd, "node_modules", "@rebasepro", "server-postgres");
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, "package.json"), "{}");
            }
        });

        expect(result.vendored).toBe(true);
        expect(fs.existsSync(path.join(scratch, "node_modules"))).toBe(true);
    });

    it("refuses a tree too large to upload, rather than shipping a 413", () => {
        // The control plane's limit is on the compressed upload and this
        // measures the tree on disk, so the ceiling assumes a pessimistic 2x
        // compression floor. Past it, an unvendored bundle deploys and a
        // vendored one does not.
        const result = vendorDependencies({
            outDir: scratch,
            declared: { huge: "^1" },
            nativeModules: [],
            run: (_cmd, _args, cwd) => {
                const dir = path.join(cwd, "node_modules", "huge");
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, "package.json"), "{}");
                // Sparse: the ceiling is on the size the tree reports, and 2 GB of
                // real zeros is not worth a unit test's disk.
                fs.writeFileSync(path.join(dir, "blob.bin"), "");
                fs.truncateSync(path.join(dir, "blob.bin"), VENDOR_SIZE_MAX_BYTES + 1024);
            }
        });

        expect(result.vendored).toBe(false);
        expect(result.skipped).toContain("1 GB");
        expect(fs.existsSync(path.join(scratch, "node_modules"))).toBe(false);
    });

    it("keeps an oversized tree when vendoring was asked for explicitly", () => {
        // `--vendor` is the deploy that builds from source: the tree is copied
        // into an image and the upload the ceiling protects never happens.
        const result = vendorDependencies({
            outDir: scratch,
            declared: { huge: "^1" },
            nativeModules: [],
            requested: true,
            run: (_cmd, _args, cwd) => {
                const dir = path.join(cwd, "node_modules", "huge");
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, "package.json"), "{}");
                // Sparse: the ceiling is on the size the tree reports, and 2 GB of
                // real zeros is not worth a unit test's disk.
                fs.writeFileSync(path.join(dir, "blob.bin"), "");
                fs.truncateSync(path.join(dir, "blob.bin"), VENDOR_SIZE_MAX_BYTES + 1024);
            }
        });

        expect(result.vendored).toBe(true);
        expect(fs.existsSync(path.join(scratch, "node_modules"))).toBe(true);
    });

    it("does not claim success when npm exits 0 but installs nothing", () => {
        const result = vendorDependencies({
            outDir: scratch,
            declared: { zod: "^3" },
            nativeModules: [],
            run: () => { /* exits cleanly, writes no node_modules */ }
        });
        expect(result.vendored).toBe(false);
        expect(result.skipped).toContain("no node_modules");
    });
});

describe("bundledNpmrc", () => {
    let root: string;
    beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-npmrc-")); });
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    it("returns null when the project has no .npmrc", () => {
        expect(bundledNpmrc(root)).toBeNull();
    });

    it("carries registry settings whose credentials are environment references, backend last", () => {
        fs.writeFileSync(path.join(root, ".npmrc"), "@acme:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=${NPM_TOKEN}\n");
        fs.mkdirSync(path.join(root, "backend"));
        fs.writeFileSync(path.join(root, "backend", ".npmrc"), "# a comment\nsave-exact=true\n");
        const text = bundledNpmrc(root)!;
        expect(text).toContain("//npm.pkg.github.com/:_authToken=${NPM_TOKEN}");
        expect(text.indexOf("@acme:registry")).toBeLessThan(text.indexOf("save-exact=true"));
    });

    it("refuses a literal credential, so a token never travels with the code", () => {
        fs.writeFileSync(path.join(root, ".npmrc"), "//registry.npmjs.org/:_authToken=npm_abc123\n");
        expect(() => bundledNpmrc(root)).toThrow(/\.npmrc:1 sets \/\/registry\.npmjs\.org\/:_authToken to a literal value/);
    });

    it("refuses a bare _auth that is not a reference", () => {
        fs.writeFileSync(path.join(root, ".npmrc"), "_auth = dXNlcjpwYXNz\n");
        expect(() => bundledNpmrc(root)).toThrow(/literal value/);
    });
});
