/**
 * Building a project bundle.
 *
 * A bundle is the deployable form of a project: its compiled tables, backend
 * modules, functions, crons and schema, plus a generated manifest describing exactly what it needs
 * to run. It contains no Dockerfile and no repository — the runtime is supplied
 * separately, which is what allows a project to be moved onto a patched runtime
 * without being rebuilt.
 *
 * Compilation runs through a generated tsconfig rooted at the project directory,
 * so the output mirrors the source layout (`backend/schema/…`, `backend/functions/…`)
 * and every path in the manifest is predictable. Letting each workspace package
 * emit into its own `dist/` would have meant guessing at three different
 * layouts, since `rootDir` differs between the template flavours.
 */
import fs from "fs";
import path from "path";
import { projectStateWritePath } from "./utils/project-files";
import { createRequire } from "module";
import { spawnSync } from "child_process";
import chalk from "chalk";
import {
    BUNDLE_FORMAT_VERSION,
    RUNTIME_CONTRACT_VERSION,
    findStorageSuffixCollision,
    parseEnvBoolean,
    computeSchemaVersion,
    type ResourceGraph,
    type NativeDependency,
    type CorabaseBundleManifest,
    type CorabaseBundleFunction,
    type CorabaseBackendAppConfig,
    type CorabaseStaticRedirect,
    type CorabaseStaticRoute
} from "@corabase/types";
import { compareMountOrder, resolveBackendPaths } from "./manifest";
import { cmsDirectories } from "./utils/cms-directories";
import { schemaDirArgs } from "./utils/schema-dir";
import { loadProjectSchema, type ModuleAliases } from "./utils/project-schema";
import { cliVersion } from "./utils/version";
import { toolStdio } from "./utils/tool-stdio";
import { analyseFunctionsDirectory, summarisePortability } from "./function-portability";
import { precompressStaticAssets } from "./precompress";
import { lockBundleBuild } from "./utils/bundle-lock";
import {
    getActiveBackendPlugin,
    resolveLocalBin,
    resolvePluginCliScript,
    resolveTsx
} from "./utils/project";

export const DEFAULT_BUNDLE_DIR = "dist-bundle";

export interface BuildBundleOptions {
    projectRoot: string;
    appName: string;
    app: CorabaseBackendAppConfig;
    /** Output directory, absolute or relative to the project root. */
    outDir?: string;
    /** Runtime range from the manifest, recorded for compatibility checks. */
    runtimeRange: string;
    /**
     * The `storage` block of `corabase.json` — which buckets this project uses.
     *
     * Passed in rather than re-read here so `corabase.json` is parsed and validated
     * once, by the command that owns it.
     */
    /**
     * The project's resource graph, derived from its config.
     *
     * Recorded in the bundle manifest so a host can read what the project needs
     * without running it — which is what lets a console show "wants a `media`
     * bucket, has none" before a first deploy has produced anything.
     */
    resources?: ResourceGraph;
    /**
     * Install the declared dependencies into the bundle at build time.
     *
     * Omitted means "when it is safe to" — which is every bundle whose closure
     * has no native code. `false` is the escape hatch for a build that must not
     * shell out to npm at all (an air-gapped CI, a offline reproducibility
     * check); the bundle still works, it simply installs at boot as before.
     */
    vendor?: boolean;
    /** Skip type checking. Faster, and strictly worse — for iteration only. */
    skipTypeCheck?: boolean;
    /** Skip regenerating the Drizzle schema from the tables. */
    skipSchema?: boolean;
    /** Emit progress. */
    log?: (message: string) => void;
    /**
     * Keep stdout for the caller's result: the compiler's output, and every
     * warning the build prints, go to stderr. See `toolStdio`.
     */
    quietStdout?: boolean;
    /** Module specifiers mapped to files when importing the schema (in-repo runs and tests). */
    moduleAliases?: ModuleAliases;
}

export interface BuildBundleResult {
    outDir: string;
    manifest: CorabaseBundleManifest;
    /** How many tables (and views) the bundle declares. */
    tableCount: number;
    /**
     * Whether the dependency tree was installed into the bundle, and why not
     * when it was not. Reported rather than silent: "your pods will take a
     * minute to start" is a consequence a developer should hear at build time,
     * not discover during an incident.
     */
    vendor: VendorResult;
    /**
     * Lets another build of this project start. Until then this run holds
     * `outDir`, and only a caller still reading it needs to call this: the lock
     * goes with the process. See `lockBundleBuild`.
     */
    release: () => void;
}

/** Packages whose presence means the bundle cannot run on a stock runtime image. */
const KNOWN_NATIVE_PACKAGES = new Set([
    "sharp",
    "canvas",
    "bcrypt",
    "argon2",
    "node-sass",
    "sqlite3",
    "better-sqlite3",
    "grpc",
    "@grpc/grpc-js-native",
    "re2",
    "sodium-native",
    "libpq",
    "pg-native"
]);

/** Dependencies supplied by the runtime image itself, not by the bundle. */
const RUNTIME_PROVIDED = new Set([
    "@corabase/server",
    "@corabase/types",
    "@corabase/client",
    "@corabase/common",
    "@corabase/utils",
    "hono",
    "@hono/node-server",
    "typescript",
    "tsx",
    // See entrypoint.mjs: a second zod makes `loadEnv({ extend })` reject every
    // value carrying a `.default()`, and the deploy reports success with no
    // crons running.
    "zod"
]);

function log(options: BuildBundleOptions, message: string): void {
    (options.log ?? ((m: string) => console.log(m)))(message);
}

/**
 * A line the build says to the person running it — a warning, or what it left
 * out — which progress callbacks may drop and this does not: stdout, or stderr
 * when stdout carries the caller's result.
 */
function say(options: BuildBundleOptions, line: string): void {
    if (options.quietStdout) console.error(line);
    else console.log(line);
}

/**
 * Every `node_modules/@types` directory the project can see.
 *
 * Type roots normally resolve by walking up from the tsconfig's own directory,
 * which breaks here for two reasons: the generated config lives in `.corabase/`,
 * and a pnpm workspace puts `@types/node` inside the *package* that depends on
 * it (`backend/node_modules/@types`) rather than at the project root. Listing them
 * explicitly, as absolute paths, sidesteps both.
 */
function discoverTypeRoots(projectRoot: string): string[] {
    const candidates: string[] = [];

    for (const relative of [".", "backend", "frontend"]) {
        candidates.push(path.join(projectRoot, relative, "node_modules", "@types"));
    }

    // Walk up as well, for a project nested inside a larger workspace.
    let dir = projectRoot;
    for (let i = 0; i < 4; i++) {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        candidates.push(path.join(parent, "node_modules", "@types"));
        dir = parent;
    }

    return candidates.filter(candidate => fs.existsSync(candidate));
}

/**
 * Read a tsconfig's own `compilerOptions`.
 *
 * Parsed with the project's own TypeScript, because a tsconfig is not JSON: it
 * permits comments and trailing commas. Hand-rolled comment stripping gets this
 * wrong in a way that is easy to miss — a `paths` entry like
 * `"@acme/types/*": ["src/*"]` contains the character sequence that opens a
 * block comment, so a regex happily eats the rest of the file and the result
 * parses as *something*, just not the config the developer wrote.
 *
 * One level only, and only `paths` is used from it.
 */
async function readCompilerOptions(
    projectRoot: string,
    file: string
): Promise<Record<string, unknown> | undefined> {
    if (!fs.existsSync(file)) return undefined;

    const text = fs.readFileSync(file, "utf8");

    try {
        const require = createRequire(path.join(projectRoot, "package.json"));
        const ts = require("typescript") as {
            parseConfigFileTextToJson(fileName: string, text: string): {
                config?: { compilerOptions?: Record<string, unknown> };
                error?: unknown;
            };
        };
        const { config } = ts.parseConfigFileTextToJson(file, text);
        return config?.compilerOptions;
    } catch {
        // TypeScript is not resolvable from the project root. Fall back to
        // stripping whole-line comments only — never block comments, for the
        // reason above — and give up quietly if that still is not valid JSON.
        try {
            const parsed = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as {
                compilerOptions?: Record<string, unknown>;
            };
            return parsed.compilerOptions;
        } catch {
            return undefined;
        }
    }
}

/**
 * Drop path aliases that resolve outside the project.
 *
 * A monorepo commonly aliases its workspace packages to their **source**
 * (`"@acme/types": ["packages/types/src/index.ts"]`) so editors jump to real
 * files. That is right for developing the monorepo and wrong for building a
 * bundle: it drags foreign `.ts` files into the program, none of which are under
 * the project's `rootDir`, and the compile fails on files the developer never
 * asked to build.
 *
 * A bundle is built against *installed packages*. Aliases pointing inside the
 * project are kept, because those are the project's own code.
 */
function filterProjectPaths(
    baseDir: string,
    projectRoot: string,
    paths: Record<string, string[]>,
    baseUrl: string
): { kept: Record<string, string[]>; dropped: string[] } {
    const kept: Record<string, string[]> = {};
    const dropped: string[] = [];

    for (const [alias, targets] of Object.entries(paths)) {
        if (!Array.isArray(targets)) continue;
        const resolved = targets.map(target => path.resolve(baseUrl, target));
        const allInside = resolved.every(target => {
            const relative = path.relative(projectRoot, target);
            return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
        });
        if (allInside) {
            kept[alias] = resolved.map(target => {
                const relative = path.relative(baseDir, target);
                return relative.split(path.sep).join("/");
            });
        } else {
            dropped.push(alias);
        }
    }

    return { kept,
dropped };
}

/**
 * Compose the tsconfig used to compile the bundle.
 *
 * Extends the backend's own tsconfig when there is one, so the project's
 * choices about target, JSX and strictness are respected. It has to be `extends`
 * rather than a copy of `compilerOptions`: TypeScript resolves relative paths
 * against the file they were written in, so copying a value like
 * `baseUrl: "../../"` into a config in a different directory silently repoints
 * it at the wrong place.
 */
async function writeBundleTsconfig(
    projectRoot: string,
    outDir: string,
    includes: string[],
    options: BuildBundleOptions
): Promise<string> {
    const skipTypeCheck = options.skipTypeCheck === true;
    // Paths written *here* resolve against this file's directory. Posix
    // separators, because tsconfig wants them on every platform.
    const tsconfigDir = projectStateWritePath(projectRoot);
    const fromTsconfig = (target: string): string => {
        const relative = path.relative(tsconfigDir, path.resolve(projectRoot, target));
        return relative.split(path.sep).join("/");
    };

    // Every source the bundle compiles is under `backend/`, so its tsconfig is
    // the one whose choices apply.
    const backendTsconfigPath = path.join(projectRoot, "backend", "tsconfig.json");
    const extendsFrom = fs.existsSync(backendTsconfigPath)
        ? fromTsconfig(path.join("backend", "tsconfig.json"))
        : undefined;

    // Neutralize aliases that escape the project (see `filterProjectPaths`).
    let pathOverrides: Record<string, unknown> = {};
    const baseOptions = await readCompilerOptions(projectRoot, backendTsconfigPath);
    if (baseOptions?.paths && typeof baseOptions.paths === "object") {
        const baseDir = path.dirname(backendTsconfigPath);
        const baseUrl = path.resolve(
            baseDir,
            typeof baseOptions.baseUrl === "string" ? baseOptions.baseUrl : "."
        );
        const { kept, dropped } = filterProjectPaths(
            tsconfigDir,
            projectRoot,
            baseOptions.paths as Record<string, string[]>,
            baseUrl
        );
        pathOverrides = { baseUrl: fromTsconfig("."),
paths: kept };
        if (dropped.length > 0) {
            say(options, chalk.dim(
                `    ignoring ${dropped.length} path alias(es) pointing outside the project ` +
                `(${dropped.join(", ")}) — resolving those from node_modules instead`
            ));
        }
    }

    const compilerOptions: Record<string, unknown> = {
        // Defaults, used when there is no project tsconfig to extend. When there
        // is one, its values win over these and are overridden only by the block
        // below.
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        lib: ["ES2022"],
        jsx: "react-jsx",
        allowSyntheticDefaultImports: true,
        esModuleInterop: true,
        resolveJsonModule: true,
        forceConsistentCasingInFileNames: true,

        // Everything below is the bundle's contract and is not negotiable.
        rootDir: fromTsconfig("."),
        outDir: fromTsconfig(path.relative(projectRoot, outDir) || "."),
        typeRoots: discoverTypeRoots(projectRoot),
        ...pathOverrides,
        declaration: false,
        declarationMap: false,
        sourceMap: true,
        noEmit: false,
        skipLibCheck: true,
        // The runtime imports the emitted files directly with Node's ESM loader,
        // so they stay ES modules regardless of what the project targets for its
        // own builds.
        allowJs: true,
        ...(skipTypeCheck ? { noCheck: true } : {})
    };

    const tsconfig = {
        ...(extendsFrom ? { extends: extendsFrom } : {}),
        compilerOptions,
        include: includes.map(fromTsconfig),
        exclude: [
            "node_modules",
            "**/*.test.ts",
            "**/*.spec.ts",
            "**/dist/**",
            DEFAULT_BUNDLE_DIR
        ].map(pattern => (pattern.startsWith("**") ? pattern : fromTsconfig(pattern)))
    };

    fs.mkdirSync(tsconfigDir, { recursive: true });
    const tsconfigPath = path.join(tsconfigDir, "tsconfig.bundle.json");
    fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2), "utf8");
    return tsconfigPath;
}

/**
 * Whether the compiled `backend/storage` module exports a `storageAuthorize`
 * hook.
 *
 * Recorded in the manifest so a host can refuse a deploy that would enable file
 * storage with no access model, rather than let the runtime's boot guard turn it
 * into a crash loop the developer cannot read.
 *
 * Read from the *compiled* module, deliberately: that is the exact module the
 * runtime imports and reads the export off, so this cannot disagree with what
 * actually happens at boot. It is a textual check rather than an import because
 * a freshly built bundle cannot resolve its own dependencies until it is
 * deployed — the same reason schema hashing reads source.
 *
 * Errs toward `false`: a missed detection costs a deploy rejection whose message
 * says exactly how to proceed, while a false positive would hand back the crash
 * loop this exists to prevent.
 *
 * @param compiledStorageModule the module without its extension
 *   (`<bundle>/backend/storage`), or a file; `.js`, `.mjs` and `.ts` are tried.
 */
export function detectStorageAuthorize(compiledStorageModule: string, depth = 0): boolean {
    const modulePath = [compiledStorageModule, ...[".js", ".mjs", ".ts"].map(ext => `${compiledStorageModule}${ext}`)]
        .find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
    if (!modulePath) return false;
    return moduleExportsStorageAuthorize(modulePath, depth);
}

/**
 * Whether one compiled module re-exports or defines `storageAuthorize`.
 *
 * Split out from {@link detectStorageAuthorize} so a wildcard re-export can be
 * followed. `export * from "./access.js"` is an ordinary way to write a module
 * that re-exports, and treating it as "no hook" rejected deploys that were correct — with
 * a message telling the developer to add a hook they had already written.
 */
function moduleExportsStorageAuthorize(modulePath: string, depth: number): boolean {
    let source: string;
    try {
        source = fs.readFileSync(modulePath, "utf8");
    } catch {
        return false;
    }

    // `export const/let/var/function/async function storageAuthorize`
    if (/\bexport\s+(?:async\s+)?(?:const|let|var|function)\s+storageAuthorize\b/.test(source)) {
        return true;
    }
    // `export { storageAuthorize }` / `export { x as storageAuthorize }`,
    // including re-export forms (`export { storageAuthorize } from "./storage"`).
    for (const clause of source.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
        const names = clause[1].split(",").map(entry => {
            const parts = entry.split(/\bas\b/);
            return parts[parts.length - 1].trim();
        });
        if (names.includes("storageAuthorize")) return true;
    }

    // `export * from "./storage.js"` — follow it. Bounded to a few levels: a
    // barrel of barrels is realistic, an infinite chain is not, and the cost of
    // giving up is a rejection message rather than a wrong answer.
    if (depth < 3) {
        for (const clause of source.matchAll(/\bexport\s*\*\s*from\s*["']([^"']+)["']/g)) {
            const specifier = clause[1];
            if (!specifier.startsWith(".")) continue;
            const resolved = resolveRelativeModule(path.dirname(modulePath), specifier);
            if (resolved && moduleExportsStorageAuthorize(resolved, depth + 1)) return true;
        }
    }
    return false;
}

/**
 * Resolve a relative ESM specifier to a file on disk.
 *
 * Compiled output carries explicit `.js` extensions, but the same function reads
 * TypeScript sources during a source boot, where the specifier may be
 * extensionless or point at a directory index.
 */
function resolveRelativeModule(fromDir: string, specifier: string): string | null {
    const base = path.resolve(fromDir, specifier);
    const candidates = [
        base,
        // TypeScript source names its siblings by their compiled spelling
        // (`./access.js` for `access.ts`), and the legacy-hook check below reads
        // source, not a build.
        ...(/\.m?js$/.test(base) ? [base.replace(/\.(m?)js$/, ".$1ts")] : []),
        `${base}.js`,
        `${base}.mjs`,
        `${base}.ts`,
        path.join(base, "index.js"),
        path.join(base, "index.mjs"),
        path.join(base, "index.ts")
    ];
    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch {
            continue;
        }
    }
    // A `.js` specifier that only exists as `.ts` — the shape every compiled-from-
    // TypeScript barrel has when this runs against sources rather than output.
    if (/\.js$/.test(base)) {
        const asTs = base.replace(/\.js$/, ".ts");
        try {
            if (fs.existsSync(asTs) && fs.statSync(asTs).isFile()) return asTs;
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Detect native code in the dependency closure.
 *
 * Walks declared runtime dependencies breadth-first through `node_modules`,
 * flagging anything with a `binding.gyp`, a prebuilt `.node` binary, or an
 * install script that builds one. The managed runtime cannot run these: a
 * binary compiled for one image will not load in another, and finding that out
 * at deploy time is far better than in a crash loop.
 *
 * The walk is bounded. A dependency graph can be enormous, and this is a
 * heuristic gate whose false negatives are caught at deploy time anyway.
 */
export function detectNativeDependencies(
    projectRoot: string,
    declared: Record<string, string>,
    limit = 2000
): NativeDependency[] {
    const found: NativeDependency[] = [];
    const seen = new Set<string>();
    const queue = Object.keys(declared);
    let visited = 0;

    const searchRoots = [
        path.join(projectRoot, "node_modules"),
        path.join(projectRoot, "backend", "node_modules")
    ].filter(dir => fs.existsSync(dir));

    while (queue.length > 0 && visited < limit) {
        const name = queue.shift()!;
        if (seen.has(name)) continue;
        seen.add(name);
        visited++;

        if (KNOWN_NATIVE_PACKAGES.has(name)) {
            found.push({ name,
reason: "known native module" });
            continue;
        }

        const packageDir = searchRoots
            .map(root => path.join(root, ...name.split("/")))
            .find(dir => fs.existsSync(path.join(dir, "package.json")));

        if (!packageDir) continue;

        let pkg: {
            dependencies?: Record<string, string>;
            scripts?: Record<string, string>;
            gypfile?: boolean;
        };
        try {
            pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
        } catch {
            continue;
        }

        if (pkg.gypfile || fs.existsSync(path.join(packageDir, "binding.gyp"))) {
            found.push({ name,
reason: "builds a native addon (binding.gyp)" });
            continue;
        }

        const install = `${pkg.scripts?.install ?? ""} ${pkg.scripts?.preinstall ?? ""} ${pkg.scripts?.postinstall ?? ""}`;
        if (/node-gyp|prebuild|node-pre-gyp|cmake-js/.test(install)) {
            found.push({ name,
reason: "install script compiles native code" });
            continue;
        }

        if (hasNodeBinary(packageDir)) {
            found.push({ name,
reason: "ships a prebuilt .node binary" });
            continue;
        }

        for (const dep of Object.keys(pkg.dependencies ?? {})) {
            if (!seen.has(dep)) queue.push(dep);
        }
    }

    return found;
}

/** Shallow scan for `.node` binaries — deep enough for the usual `build/Release`. */
function hasNodeBinary(dir: string, depth = 0): boolean {
    if (depth > 3) return false;
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return false;
    }
    for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".node")) return true;
        if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".bin") {
            if (hasNodeBinary(path.join(dir, entry.name), depth + 1)) return true;
        }
    }
    return false;
}

/**
 * Whether a dependency name resolves to a package *inside this repository* — a
 * workspace package rather than a registry one.
 *
 * The bundle's declared deps are installed with `npm install` from the public
 * registry beside the bundle at boot. A workspace package is not there, so
 * declaring it guarantees a boot-time install failure — a shared package of the
 * project's own, for one, which the backend depends on by name. Projects often
 * express this as a `workspace:` range — caught
 * separately — but a plain `"*"` against a workspace symlink is just as common
 * and looks like a registry range, so the symlink is what actually settles it.
 *
 * Detection: the installed `node_modules/<name>` is a symlink whose real path is
 * inside the project and not within a pnpm virtual store (`.pnpm`). That is
 * exactly a workspace link and nothing else.
 */
function resolvesToWorkspacePackage(projectRoot: string, name: string): boolean {
    // Resolve the root's own symlinks too: on macOS a temp/checkout path under
    // `/var/...` realpaths to `/private/var/...`, so comparing a realpath'd link
    // target against a non-realpath'd root would never match.
    let realRoot: string;
    try {
        realRoot = fs.realpathSync(projectRoot);
    } catch {
        realRoot = projectRoot;
    }

    for (const base of [projectRoot, path.join(projectRoot, "backend")]) {
        const link = path.join(base, "node_modules", name);
        try {
            // A workspace link is a *symlink*; a normal (non-pnpm) registry
            // install is a real directory inside node_modules, which would also
            // sit "inside the repo" — so the symlink is what separates the two.
            if (!fs.lstatSync(link).isSymbolicLink()) continue;
            const real = fs.realpathSync(link);
            const insideRepo = real.startsWith(realRoot + path.sep);
            // pnpm links registry packages into its virtual store; those live
            // under node_modules/.pnpm and are not workspace packages.
            const inStore = real.includes(`${path.sep}.pnpm${path.sep}`)
                || real.includes(`${path.sep}node_modules${path.sep}`);
            if (insideRepo && !inStore) return true;
        } catch {
            // No such entry, broken link, or race: let it be declared.
        }
    }
    return false;
}

/**
 * The manifests a bundle's declared dependencies come from, least specific first.
 *
 * Order is the whole point. `collectDeclaredDependencies` lets a later manifest
 * win, and the app — `backend/` — is the one whose code was written and
 * typechecked against the range it names. The project root is a workspace root:
 * it exists to hold scripts and the tooling every workspace shares, and its
 * ranges were never exercised by the code that ends up in the bundle. It used to
 * be read last, so a scaffold declaring `dotenv ^16` at the root and `^17.4.2`
 * in the backend shipped a manifest telling the managed runtime to install 16.
 */
const BUNDLE_DEP_MANIFESTS = ["package.json", "backend/package.json"];

/**
 * Where a project's npm configuration may live, in the order they are joined.
 * npm reads the last value of a repeated key, so the backend's own file wins.
 */
const BUNDLE_NPMRC_FILES = [".npmrc", "backend/.npmrc"];

/** npm keys whose value is a credential, bare or scoped to a registry (`//host/:_authToken`). */
const NPMRC_CREDENTIAL_KEY = /(^|:)(_authToken|_auth|_password|password|username|email|certfile|keyfile)$/;

/** A value npm expands from the environment at install time: `${NPM_TOKEN}`. */
const NPMRC_ENV_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/**
 * The npm configuration a bundle carries, so the runtime's `npm ci` can reach a
 * private registry — or `null` when the project has none.
 *
 * A pod installs the bundle's dependencies when it starts, from the public
 * registry unless told otherwise, so a dependency published to a private
 * registry or under a private scope could not install. This hands npm the
 * project's own `.npmrc`. Credentials stay out of the bundle: every credential
 * must be a `${VAR}` reference, which npm expands from the pod's environment —
 * `cora cloud env set NPM_TOKEN=… --secret`. A literal token would be
 * uploaded with the code and stored beside every deployment, so it fails the
 * build instead.
 */
export function bundledNpmrc(projectRoot: string): string | null {
    const parts: string[] = [];
    for (const relative of BUNDLE_NPMRC_FILES) {
        const file = path.join(projectRoot, relative);
        if (!fs.existsSync(file)) continue;
        const text = fs.readFileSync(file, "utf8");
        text.split(/\r?\n/).forEach((line, index) => {
            const trimmed = line.trim();
            if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) return;
            const eq = trimmed.indexOf("=");
            if (eq === -1) return;
            const key = trimmed.slice(0, eq).trim();
            const value = trimmed.slice(eq + 1).trim();
            if (NPMRC_CREDENTIAL_KEY.test(key) && !NPMRC_ENV_REFERENCE.test(value)) {
                throw new Error(
                    `${relative}:${index + 1} sets ${key} to a literal value. The bundle would carry it to `
                    + "the platform with your code. Write it as a reference instead — "
                    + `${key}=\${NPM_TOKEN} — and set the value with \`cora cloud env set NPM_TOKEN=… --secret\`.`
                );
            }
        });
        parts.push(`# from ${relative}\n${text.trimEnd()}\n`);
    }
    return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * Specifiers the registry the managed runtime installs from cannot resolve.
 *
 * `workspace:` is handled separately (it is normal and expected inside this
 * repo's own projects); everything here is a specifier that works on the
 * developer's disk and nowhere else. The runtime installs `deps.declared` from
 * npm with no access to the machine the bundle was built on, so a `file:` or a
 * `git+` range is a deploy-time install failure — the worst place to find out.
 */
const NON_REGISTRY_PROTOCOLS = ["file:", "link:", "portal:", "git+", "git:", "github:"];

/** Whether a range names something npm could not install from the registry. */
function nonRegistrySpecifier(version: string): string | null {
    const trimmed = version.trim();
    for (const protocol of NON_REGISTRY_PROTOCOLS) {
        if (trimmed.startsWith(protocol)) return protocol;
    }
    // A bare path — `../shared`, `./vendor/lib`, `/opt/lib` — which npm accepts
    // as a local directory and the registry has never heard of.
    if (/^\.{0,2}\//.test(trimmed)) return "a filesystem path";
    return null;
}

/** The names this project's own `backend` and `frontend` packages go by. */
function localPackageNames(projectRoot: string): Set<string> {
    const names = new Set<string>();
    for (const dir of ["backend", "frontend"]) {
        try {
            const { name } = JSON.parse(fs.readFileSync(path.join(projectRoot, dir, "package.json"), "utf8")) as { name?: string };
            if (name) names.add(name);
        } catch {
            // No such package here, or unparseable: it names nothing.
        }
    }
    return names;
}

/**
 * Collect the runtime dependencies a bundle needs installed beside it.
 *
 * Packages the runtime image already provides are excluded — reinstalling a
 * second copy of the server next to the one running the process is at best
 * wasted space and at worst a version conflict. Workspace packages are excluded
 * too: they are not on the registry the runtime installs from.
 *
 * Throws when a declared range is not something the registry can resolve, or
 * when two manifests declare a name at ranges nothing satisfies. The
 * alternative is a bundle that builds green and fails at the deploy's install
 * step, minutes later and on a machine the developer cannot see. `cora build`
 * reports both in its own words first; this is the backstop for every other
 * caller, `cora cloud deploy` included.
 */
export function collectDeclaredDependencies(projectRoot: string): Record<string, string> {
    const declared: Record<string, string> = {};

    const conflicts = detectDeclaredDepConflicts(projectRoot);
    if (conflicts.length > 0) {
        const described = conflicts
            .map(c => {
                const [a, b] = c.declarations;
                return `${c.name}: ${a.range} (${a.file}) vs ${b.range} (${b.file})`;
            })
            .join("; ");
        throw new Error(
            `No single version satisfies every range this project declares — ${described}. `
            + "The bundle installs one of them and the rest of the project was built against "
            + "the other. Declare one range, in the app that uses it."
        );
    }

    const localPackages = localPackageNames(projectRoot);

    for (const relative of BUNDLE_DEP_MANIFESTS) {
        const file = path.join(projectRoot, relative);
        if (!fs.existsSync(file)) continue;
        let pkg: { dependencies?: Record<string, string> };
        try {
            pkg = JSON.parse(fs.readFileSync(file, "utf8")) as typeof pkg;
        } catch {
            // Unparseable package.json: nothing to declare from it.
            continue;
        }
        for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
            if (RUNTIME_PROVIDED.has(name)) continue;
            // A workspace protocol means nothing outside this repository.
            if (typeof version === "string" && version.startsWith("workspace:")) continue;
            // A plain range that nonetheless resolves to an in-repo workspace
            // package (e.g. `"shared": "*"` symlinked to `../shared`) —
            // the runtime cannot install it from the registry.
            if (resolvesToWorkspacePackage(projectRoot, name)) continue;
            // Named like one of this project's own packages but resolved
            // elsewhere: a registry package with the same name, which must not
            // reach production however the local install picked it.
            if (localPackages.has(name)) continue;
            const protocol = typeof version === "string" ? nonRegistrySpecifier(version) : null;
            // The registry-install e2e stands packed tarballs in for versions
            // that were never published, as `file:` ranges the scaffold and its
            // Dockerfile both carry, and then builds and boots the result. The
            // flag is the same one `init` reads to skip its release probe; it
            // is set by that harness and by nothing a user runs.
            if (protocol && parseEnvBoolean(process.env.CORABASE_E2E) === true && protocol === "file:") {
                declared[name] = version;
                continue;
            }
            if (protocol) {
                throw new Error(
                    `${relative} declares "${name}": "${version}", which the managed runtime `
                    + `cannot install — ${protocol} resolves only on this machine. Publish the `
                    + "package to a registry and depend on it by version, or vendor its source "
                    + "into the backend."
                );
            }
            declared[name] = version;
        }
    }

    return declared;
}

/** One dependency as some package.json in the project declares it. */
export interface DeclaredFrameworkDep {
    name: string;
    range: string;
    /** Project-relative package.json it was declared in. */
    file: string;
}

/** One name two of the bundle's manifests declare at ranges nothing satisfies. */
export interface DeclaredDepConflict {
    name: string;
    /** The two declarations, in manifest order. */
    declarations: [DeclaredFrameworkDep, DeclaredFrameworkDep];
}

export interface FrameworkDepDrift {
    /** Declared at a version that can never reach the CLI's own. */
    behind: DeclaredFrameworkDep[];
    /**
     * The distinct lower bounds found across all declared `@corabase/*`, when
     * there is more than one — the project is pinning mixed-era framework
     * packages against each other.
     */
    disagreeing: string[];
    /**
     * Third-party names two bundle manifests declare at ranges no single version
     * satisfies. One of the two wins in `deps.declared` and the loser's code was
     * typechecked against a version the runtime will never install.
     */
    conflicting: DeclaredDepConflict[];
}

/**
 * Lowest version a range could resolve to, or null if it is not a range.
 *
 * Kept deliberately tiny and local. The published range grammar here is a caret,
 * a tilde, an exact version or a `>=` floor, and the alternative — a semver
 * dependency in the CLI — buys breadth this does not need.
 */
function lowerBoundOf(range: string): [number, number, number] | null {
    const raw = range.trim().replace(/^[\^~]/, "").replace(/^>=\s*/, "").replace(/^v/, "");
    if (!/^\d+(\.\d+){0,2}$/.test(raw)) return null;
    const [major, minor = 0, patch = 0] = raw.split(".").map(Number);
    return [major, minor, patch];
}

/** Highest version a range could resolve to (exclusive), or null. */
function upperBoundOf(range: string): [number, number, number] | null {
    const trimmed = range.trim();
    const min = lowerBoundOf(trimmed);
    if (!min) return null;
    if (trimmed.startsWith(">=")) return null; // open — reaches anything
    const [major, minor, patch] = min;
    if (trimmed.startsWith("^")) {
        // A caret pins the first part it was given that is not zero, and a
        // part left out is a wildcard: `^0` is <1.0.0 and `^0.0` is <0.1.0.
        const given = trimmed.replace(/^\^v?/, "").split(".").length;
        if (major > 0 || given === 1) return [major + 1, 0, 0];
        if (minor > 0 || given === 2) return [0, minor + 1, 0];
        return [0, 0, patch + 1];
    }
    if (trimmed.startsWith("~")) {
        return trimmed.replace(/^~v?/, "").split(".").length >= 2
            ? [major, minor + 1, 0]
            : [major + 1, 0, 0];
    }
    const parts = trimmed.replace(/^v/, "").split(".").length;
    if (parts === 1) return [major + 1, 0, 0];
    if (parts === 2) return [major, minor + 1, 0];
    return [major, minor, patch + 1];
}

function compareTriples(a: [number, number, number], b: [number, number, number]): number {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return 0;
}

/**
 * Whether a declared range could EVER resolve at or above `target`.
 *
 * The same question the control plane asks at intake, asked here first. Only a
 * range whose entire span sits below the target is reported — `^0.10.0` can
 * never cross to 0.12 whatever npm publishes — because a false alarm on a build
 * that would have worked trains people to ignore the warning that matters.
 */
function canReach(range: string, target: string): boolean | null {
    const ceiling = upperBoundOf(range);
    const floor = lowerBoundOf(target);
    if (!floor || !lowerBoundOf(range)) return null;
    if (!ceiling) return true;
    return compareTriples(ceiling, floor) > 0;
}

/**
 * Whether no single published version can satisfy both ranges.
 *
 * Only a provable disagreement counts. Anything this tiny grammar cannot read —
 * a tag, an `||`, a `*` — returns false, because a build refused over a range
 * the CLI merely failed to parse is worse than the drift it was looking for.
 */
function rangesDisjoint(a: string, b: string): boolean {
    const loA = lowerBoundOf(a);
    const loB = lowerBoundOf(b);
    if (!loA || !loB) return false;
    const hiA = upperBoundOf(a);
    const hiB = upperBoundOf(b);
    if (hiA && compareTriples(hiA, loB) <= 0) return true;
    if (hiB && compareTriples(hiB, loA) <= 0) return true;
    return false;
}

/**
 * Names two of the bundle's manifests declare at ranges nothing satisfies.
 *
 * `collectDeclaredDependencies` has to pick one — the app's — and the loser is
 * silent: the bundle tells the managed runtime to install a version the other
 * half of the project was never compiled against. The stock scaffold shipped
 * exactly that (`dotenv ^16` at the root, `^17.4.2` in `backend/`), so every
 * bundle built from a default project asked for dotenv 16.
 *
 * Scoped to the three manifests that feed `deps.declared`, and to their
 * `dependencies`: a `frontend/` that wants a different major of a build tool is
 * not this problem, and `devDependencies` never reach the bundle.
 */
export function detectDeclaredDepConflicts(projectRoot: string): DeclaredDepConflict[] {
    const seen = new Map<string, DeclaredFrameworkDep>();
    const conflicts: DeclaredDepConflict[] = [];

    for (const relative of BUNDLE_DEP_MANIFESTS) {
        const file = path.join(projectRoot, relative);
        if (!fs.existsSync(file)) continue;
        let pkg: { dependencies?: Record<string, string> };
        try {
            pkg = JSON.parse(fs.readFileSync(file, "utf8")) as typeof pkg;
        } catch {
            continue;
        }
        for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
            if (typeof range !== "string") continue;
            // The image supplies these; a disagreement about them never reaches
            // the manifest, and `disagreeing` already reports the framework ones.
            if (RUNTIME_PROVIDED.has(name)) continue;
            if (range.startsWith("workspace:")) continue;
            const first = seen.get(name);
            if (!first) {
                seen.set(name, { name,
range,
file: relative });
                continue;
            }
            if (first.range === range) continue;
            if (!rangesDisjoint(first.range, range)) continue;
            conflicts.push({ name,
declarations: [first, { name,
range,
file: relative }] });
        }
    }

    return conflicts;
}

/**
 * Find `@corabase/*` dependencies pinned to a version older than this CLI.
 *
 * This is the only place a developer can be told. In development, every
 * `@corabase/*` resolves through pnpm's `link:`/`workspace:` overrides to the
 * checkout, so the version STRINGS in package.json are never exercised — the
 * project runs fine locally on whatever is on disk, and the declared numbers are
 * first honoured when the runtime npm-installs them from a bundle in the cloud.
 * A project scaffolded at 0.10.0 therefore keeps working on a developer's
 * machine indefinitely while being, in the cloud, a 0.10.0 driver.
 *
 * That matters because the image supplies only `@corabase/server`; the database
 * driver comes from these declarations and a newer runtime never updates it.
 * Every package.json is scanned, `dependencies` and `devDependencies` both,
 * because they have to be bumped together and the one that gets forgotten is the
 * one nobody looks at.
 */
export function detectFrameworkDepDrift(projectRoot: string, cliVersion: string): FrameworkDepDrift {
    const found: DeclaredFrameworkDep[] = [];

    for (const relative of [
        "package.json",
        "backend/package.json",
        "frontend/package.json"
    ]) {
        const file = path.join(projectRoot, relative);
        if (!fs.existsSync(file)) continue;
        try {
            const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as {
                dependencies?: Record<string, string>;
                devDependencies?: Record<string, string>;
            };
            for (const block of [pkg.dependencies, pkg.devDependencies]) {
                for (const [name, range] of Object.entries(block ?? {})) {
                    if (!(name.startsWith("@corabase/") || name.startsWith("@rebasepro/"))) continue;
                    if (typeof range !== "string") continue;
                    found.push({ name,
range,
file: relative });
                }
            }
        } catch {
            // Unparseable package.json: nothing to judge from it.
        }
    }

    const behind = found.filter(d => canReach(d.range, cliVersion) === false);

    // Mixed-era pins. Compared by lower bound rather than by string so `^0.12.0`
    // and `0.12.0` are not reported as a disagreement — they are not one.
    const bounds = new Set(
        found
            .map(d => lowerBoundOf(d.range))
            .filter((b): b is [number, number, number] => b != null)
            .map(b => b.join("."))
    );

    return { behind,
disagreeing: bounds.size > 1 ? [...bounds].sort() : [],
conflicting: detectDeclaredDepConflicts(projectRoot) };
}

/**
 * The `[start, end)` ranges of `//` and block comments in JavaScript source.
 *
 * `normalizeEsmSpecifiers` scans emitted output with a regular expression, and a
 * regular expression cannot tell a specifier from a specifier somebody wrote
 * about. The stock template ships one: `backend/resources.ts` documents
 * `import { media } from "../resources";` inside a docblock, tsc preserves the
 * comment, and every `cora build` of an untouched scaffold printed
 * `⚠ 1 import(s) could not be resolved`. A warning that is wrong on the default
 * project teaches people to ignore the warning that predicts a boot failure.
 *
 * Strings are tracked only so a `//` inside one — every `http://` in the tree —
 * does not open a comment that swallows the rest of the line. A `'` or `"` span
 * ends at the newline as well as at its closing quote: a JavaScript string
 * cannot contain a raw newline, so a quote that reaches one was never a string
 * (a regex literal's, most likely) and the mistake must not run on.
 */
export function commentSpans(source: string): Array<[number, number]> {
    const spans: Array<[number, number]> = [];
    let quote: string | null = null;
    let i = 0;

    while (i < source.length) {
        const c = source[i];

        if (quote) {
            if (c === "\\") { i += 2; continue; }
            if (c === quote || (c === "\n" && quote !== "`")) quote = null;
            i++;
            continue;
        }
        if (c === "\"" || c === "'" || c === "`") { quote = c; i++; continue; }

        if (c === "/" && source[i + 1] === "/") {
            const newline = source.indexOf("\n", i);
            const end = newline === -1 ? source.length : newline;
            spans.push([i, end]);
            i = end;
            continue;
        }
        if (c === "/" && source[i + 1] === "*") {
            const close = source.indexOf("*/", i + 2);
            const end = close === -1 ? source.length : close + 2;
            spans.push([i, end]);
            i = end;
            continue;
        }
        i++;
    }
    return spans;
}

/**
 * Rewrite relative import specifiers in emitted JavaScript so Node can resolve them.
 *
 * TypeScript deliberately does not touch specifiers: `moduleResolution: "bundler"`
 * lets a project write `from "./posts"` or `from "./schema"`, and TypeScript
 * emits them unchanged on the assumption that a bundler will finish the job.
 * Nothing bundles a Corabase bundle — the runtime imports these files directly with
 * Node's ESM loader, which requires a full path with an extension and refuses
 * directory imports outright.
 *
 * Without this, adopting the bundle would mean asking every project written in
 * the (extremely common) extensionless style to rewrite all of its imports. The
 * rewrite is mechanical and verifiable: only relative specifiers are touched, and
 * only when the target file actually exists on disk.
 *
 * `write: false` computes the same answer and leaves every file as it was —
 * `cora normalize-imports --check`, which reports and must not repair.
 */
export function normalizeEsmSpecifiers(
    outDir: string,
    options: { write?: boolean } = {}
): { rewritten: number; unresolved: string[] } {
    const write = options.write !== false;
    const unresolved: string[] = [];
    let rewritten = 0;

    // The specifier of a static import/export, a bare side-effect import, or a
    // dynamic import. Emitted output is not minified, so these forms are stable.
    const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.[^"']*)\2/g;

    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === "node_modules") continue;
                walk(full);
            } else if (entry.isFile() && entry.name.endsWith(".js")) {
                rewriteFile(full);
            }
        }
    };

    const rewriteFile = (file: string): void => {
        const original = fs.readFileSync(file, "utf8");
        const dir = path.dirname(file);
        const comments = commentSpans(original);
        const inComment = (at: number) => comments.some(([start, end]) => at >= start && at < end);

        const updated = original.replace(SPECIFIER, (match, prefix, quote, specifier, offset: number) => {
            // Prose, not code. Neither rewritten nor reported — see commentSpans.
            if (inComment(offset)) return match;

            const target = path.resolve(dir, specifier);

            // Complete already. Whether it is there is a separate question: tsc
            // emits what the program reached, and a file that did not reach the
            // output fails on this import at boot, on the runtime.
            if (/\.(js|mjs|cjs|json|node)$/.test(specifier)) {
                if (!fs.existsSync(target)) {
                    unresolved.push(`${path.basename(file)} → ${specifier}`);
                    return match;
                }
                if (!specifier.endsWith(".json")) return match;

                // Node refuses a JSON module that does not say it is one
                // (ERR_IMPORT_ATTRIBUTE_MISSING), while tsx and every bundler
                // accept it, so this form runs under `cora dev` and dies on
                // the runtime. Static or dynamic, the attribute goes where the
                // form puts it.
                const after = original.slice(offset + match.length);
                const dynamic = prefix.includes("(");
                if (dynamic ? /^\s*,/.test(after) : /^\s*(with|assert)\b/.test(after)) return match;
                rewritten++;
                return dynamic ? `${match}, { with: { type: "json" } }` : `${match} with { type: "json" }`;
            }

            if (fs.existsSync(`${target}.js`)) {
                rewritten++;
                return `${prefix}${quote}${specifier}.js${quote}`;
            }
            if (fs.existsSync(path.join(target, "index.js"))) {
                rewritten++;
                const suffix = specifier.endsWith("/") ? "index.js" : "/index.js";
                return `${prefix}${quote}${specifier}${suffix}${quote}`;
            }

            // A `.ts` extension written explicitly in source becomes `.js` on disk.
            if (specifier.endsWith(".ts") && fs.existsSync(`${target.slice(0, -3)}.js`)) {
                rewritten++;
                return `${prefix}${quote}${specifier.slice(0, -3)}.js${quote}`;
            }

            unresolved.push(`${path.basename(file)} → ${specifier}`);
            return match;
        });

        if (write && updated !== original) {
            fs.writeFileSync(file, updated, "utf8");
        }
    };

    if (fs.existsSync(outDir)) walk(outDir);
    return { rewritten,
unresolved };
}

/**
 * Remove a previous build so stale output cannot masquerade as current.
 *
 * The containment check matters because this is a recursive force-delete of a
 * path that came from a command-line flag: `cora build --out ../..` would
 * otherwise erase the parent of the project. The manifest's own paths are
 * checked the same way; a flag deserves no less.
 */
function cleanOutDir(projectRoot: string, outDir: string): void {
    const relative = path.relative(projectRoot, outDir);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(
            `Refusing to build into "${outDir}": the output directory must be inside the project.`
        );
    }

    if (fs.existsSync(outDir)) {
        fs.rmSync(outDir, { recursive: true,
force: true });
    }
    fs.mkdirSync(outDir, { recursive: true });
}

/**
 * Regenerate the Drizzle schema from the tables.
 *
 * Delegated to the database driver's own CLI — the same code `cora schema
 * generate` runs — so there is one implementation of what a schema is. When no
 * driver is resolvable the build continues with a warning rather than failing:
 * a `baas` project has no schema to generate, and a project mid-install should
 * get a clear message rather than a hard stop.
 */
async function regenerateSchema(
    projectRoot: string,
    options: BuildBundleOptions
): Promise<void> {
    const backendDir = path.join(projectRoot, "backend");
    if (!fs.existsSync(backendDir)) return;

    const plugin = getActiveBackendPlugin(backendDir);
    const script = plugin ? resolvePluginCliScript(backendDir, plugin) : null;
    if (!script) {
        log(options, chalk.dim("  (no database driver found — skipping schema generation)"));
        return;
    }

    const runner = script.endsWith(".ts") ? resolveTsx(projectRoot) : "node";
    if (!runner) {
        log(options, chalk.dim("  (tsx not installed — skipping schema generation)"));
        return;
    }

    // The driver reads `backend/schema` by default; a project that moved its
    // tables names them, as every other driver command line does.
    const driverArgs = ["schema", "generate"];
    // Imported here, not at the top: this module is part of the package's
    // entry, which every `cora` invocation loads, and execa is ~100 modules.
    const { execa } = await import("execa");
    try {
        await execa(
            runner,
            [script, ...driverArgs, ...schemaDirArgs(projectRoot, driverArgs)],
            { cwd: backendDir,
stdio: "pipe" }
        );
        log(options, chalk.dim("  regenerated database schema from the tables"));
    } catch (err) {
        // A schema that cannot be generated means the bundle would carry a stale
        // one, and a stale schema is how a deploy quietly writes to the wrong
        // columns. Fail rather than ship it.
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
            `Schema generation failed, so the bundle was not written.\n${detail}\n` +
            "Run `cora schema generate` to see the full output, or pass --skip-schema " +
            "if the committed schema is deliberately hand-maintained."
        );
    }
}

/** Where the 0.30 layout kept `storageAuthorize`: the config package's index. */
const LEGACY_CONFIG_INDEX_FILES = ["index.ts", "index.mts", "index.js", "index.mjs"].map(file => path.join("config", file));

/**
 * A `config/index.ts` that still exports `storageAuthorize`, which no bundle reads.
 *
 * Up to 0.30 the runtime read the hook from the config package's index. From
 * 0.31 it reads `backend/storage.ts` (`entry.storage`) and nothing else: the
 * index is not compiled into the bundle, has no manifest entry, and is never
 * imported. The codemod moves the hook, but a project migrated by hand — or one
 * that kept the old export beside the new module — built clean, and deployed
 * with whatever `backend/storage.ts` said, which for a project without that file
 * is no access control at all. Nothing said so.
 *
 * Read from SOURCE with the same textual check {@link detectStorageAuthorize}
 * applies to the compiled storage module: the index is not part of the build,
 * so there is no compiled copy to read.
 *
 * @returns the index, relative to the project root, or undefined
 */
export function findIgnoredConfigStorageAuthorize(projectRoot: string): string | undefined {
    for (const candidate of LEGACY_CONFIG_INDEX_FILES) {
        const file = path.join(projectRoot, candidate);
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
        if (moduleExportsStorageAuthorize(file, 0)) return candidate.split(path.sep).join("/");
    }
    return undefined;
}

/**
 * A hand-written server entrypoint that a bundle does not use.
 *
 * `cora dev` runs `backend/src/index.ts` whenever a project has one, so for
 * the whole of local development that file *is* the server and every route
 * written in it works. A bundle has no entrypoint of its own: the runtime boots
 * the bundle and mounts what the manifest points at — the tables, the backend
 * modules, functions, crons and the schema. The file is not compiled, not shipped, and
 * never imported.
 *
 * Nothing said so. A project with custom routes in its entrypoint built clean,
 * deployed green, and answered 404 on every one of them, with the file still
 * sitting in the repository looking exactly like the server.
 *
 * A project that means to own its server process runs `cora eject`, which
 * writes an entrypoint, a Dockerfile and a compose file together and flips the
 * backend to `runtime: "custom"`. The warning names that route rather than
 * implying the file is a mistake — but eject writes *its* entrypoint, so the
 * warning must not read as "eject will keep what you wrote here".
 */
export function findUnusedServerEntry(projectRoot: string, functionsDir: string): string | undefined {
    // A project that relocated its functions keeps the entrypoint beside them,
    // so the second candidate is derived rather than only the default known.
    const candidates = [
        path.join("backend", "src", "index.ts"),
        path.join(path.dirname(functionsDir), "src", "index.ts")
    ];

    const found = candidates.find(candidate => fs.existsSync(path.join(projectRoot, candidate)));
    return found ? found.split(path.sep).join("/") : undefined;
}

/**
 * Compile and assemble a bundle.
 */
/** Where a bundle carries the frontend's `ui-config.json` (`entry.uiConfig`). */
export const BUNDLED_UI_CONFIG = "ui-config.json";

/**
 * Copy the frontend's `src/cms/ui-config.json` into the bundle, for
 * `entry.uiConfig`: the reviewed presentation the frontend ships as
 * `<CorabaseCMS uiConfig>`, which a deployed server cannot read from the
 * project's tree. Looked for in each `cmsDirectories` (the static apps'
 * `src/cms`, and `frontend/src/cms`); the first found is carried. Nothing
 * when there is none. A file that is not a JSON object is refused: the
 * frontend's own build would fail on it too.
 */
export function bundleUiConfig(projectRoot: string, outDir: string): { source: string; entry: string } | undefined {
    const source = cmsDirectories(projectRoot)
        .map(dir => path.join(dir, "ui-config.json"))
        .find(file => fs.existsSync(file) && fs.statSync(file).isFile());
    if (!source) return undefined;
    const text = fs.readFileSync(source, "utf8");
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(`${path.relative(projectRoot, source)} is not valid JSON. Fix it, or delete it to start the presentation over.`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${path.relative(projectRoot, source)} must be a JSON object (\`{ "tables": { … } }\`).`);
    }
    fs.writeFileSync(path.join(outDir, BUNDLED_UI_CONFIG), text, "utf8");
    return { source, entry: BUNDLED_UI_CONFIG };
}

/**
 * Copy the project's `backend/sql/*.sql` — beside the tables directory, where
 * `cora db push` reads it — into the bundle at the same relative path, for
 * `entry.sql`: the runtime applies these at boot, after auth and before the
 * policies, as a push does. Drafts (`_`-prefixed) are left out, because
 * nothing applies them. Returns the entry and each file's hash, in the order
 * they apply; nothing when there are none.
 */
export async function bundleSqlFiles(
    projectRoot: string,
    tablesDir: string,
    outDir: string
): Promise<{ entry: string; files: { name: string; hash: string }[] } | undefined> {
    const sourceDir = path.join(path.dirname(path.resolve(projectRoot, tablesDir)), "sql");
    if (!fs.existsSync(sourceDir)) return undefined;
    // The driver's reader, so the build carries exactly what a push applies.
    const { readSqlFiles } = await import("@corabase/server-postgres");
    const files = readSqlFiles(sourceDir);
    if (files.length === 0) return undefined;
    const entry = path.relative(projectRoot, sourceDir).split(path.sep).join("/");
    const target = path.join(outDir, entry);
    fs.mkdirSync(target, { recursive: true });
    for (const file of files) fs.writeFileSync(path.join(target, file.name), file.sql, "utf8");
    return { entry, files: files.map(file => ({ name: file.name, hash: file.hash })) };
}

/** What `composeBundleManifest` needs: every input, already resolved. */
export interface ComposeManifestInput {
    runtimeRange: string;
    builtAgainst: string;
    schemaVersion: string;
    appName: string;
    entry: CorabaseBundleManifest["entry"];
    /** The slugs of the tables the bundle declares. */
    tableSlugs: string[];
    functions: CorabaseBundleFunction[];
    nativeModules: NativeDependency[];
    declaresStorageAuthorize: boolean;
    resources: ResourceGraph | undefined;
    declaredDeps: Record<string, string>;
    build: CorabaseBundleManifest["build"];
    /** `backend/sql`'s files and hashes, when the bundle carries any. */
    sqlFiles?: { name: string; hash: string }[];
}

/**
 * The bundle manifest, as a pure function of its inputs.
 *
 * Separated from `buildBundle` so the SHAPE a host reads can be pinned by a
 * test without compiling a project: `tooling/contracts/bundle-manifest.json`
 * is written from this with fixed inputs, and the control plane's own tests
 * read that file to prove they consume what the CLI emits. That contract is
 * what was missing when buckets moved from `storage.sources` into `resources`
 * and the control plane went on reading the old field for two weeks — every
 * declared bucket arriving as nothing, with both suites green.
 */
export function composeBundleManifest(input: ComposeManifestInput): CorabaseBundleManifest {
    return {
        bundleFormat: BUNDLE_FORMAT_VERSION,
        runtime: {
            range: input.runtimeRange,
            builtAgainst: input.builtAgainst,
            contract: RUNTIME_CONTRACT_VERSION
        },
        schemaVersion: input.schemaVersion,
        app: input.appName,
        kind: "backend",
        entry: input.entry,
        tables: [...input.tableSlugs].sort(),
        ...(input.functions.length > 0 ? { functions: input.functions } : {}),
        ...(input.sqlFiles && input.sqlFiles.length > 0 ? { sqlFiles: input.sqlFiles } : {}),
        hooks: {
            native: input.nativeModules.length > 0,
            nativeModules: input.nativeModules.length > 0 ? input.nativeModules : undefined
        },
        storage: {
            // The hook, not the buckets. Those live in `resources` now, with
            // every other kind, so a host reads one list instead of one per
            // kind — which is what let databases and buckets drift apart.
            authorize: input.declaresStorageAuthorize
        },
        resources: input.resources,
        deps: { declared: input.declaredDeps },
        build: input.build
    };
}

/**
 * What a build refusing on {@link detectDeclaredDepConflicts} says: every name,
 * both ranges and where each is declared.
 */
export function describeDepConflicts(conflicts: DeclaredDepConflict[]): string {
    const lines = [`${conflicts.length} dependency range(s) no single version satisfies:`];
    for (const { name, declarations: [first, second] } of conflicts) {
        lines.push(`    ${name}`, `      ${first.range}  (${first.file})`, `      ${second.range}  (${second.file})`);
    }
    lines.push(
        "  The bundle installs one range; the other half of the project was built against the other.",
        "  Declare one range, in the app that uses it."
    );
    return lines.join("\n");
}

export async function buildBundle(options: BuildBundleOptions): Promise<BuildBundleResult> {
    const { projectRoot, app, appName } = options;

    /* Two of this project's manifests want versions of one package that no
       single release satisfies.

       Fatal, and fatal before anything is built, because the bundle can only
       carry one of them: whichever manifest is read last wins, and the other
       half of the project was compiled against something the runtime will
       never install. There is no correct bundle to produce. Here rather than
       in a command, because every command that builds a bundle has to refuse
       it: `cora cloud deploy` builds its own, and shipped what `rebase
       build` refused. */
    const conflicts = detectDeclaredDepConflicts(projectRoot);
    if (conflicts.length > 0) throw new Error(describeDepConflicts(conflicts));

    // Before the first thing this writes, and in here rather than in a command
    // for the same reason as the refusal above.
    const release = lockBundleBuild(projectRoot);

    const paths = resolveBackendPaths(app, projectRoot);
    const outDir = path.resolve(projectRoot, options.outDir ?? DEFAULT_BUNDLE_DIR);
    const schemaDir = path.join(projectRoot, paths.tables);

    // The tables, read by the loader the runtime boots from — before anything
    // is compiled or written. A definition the runtime would refuse is refused
    // here, by the same code and in the same words, and so is a project still
    // on the collections layout: the loader names the codemod. A
    // format-3 runtime refuses such a bundle at boot, so building one would
    // only move the failure to the deploy.
    const schema = await loadProjectSchema(projectRoot, schemaDir, options.moduleAliases);
    const tables = schema.compiled.descriptors;
    if (paths.hasTables && tables.length === 0) {
        throw new Error(
            `${path.join(paths.tables, path.basename(schema.loaded.indexFile))} exports no tables. ` +
            "Export at least one defineTable / defineAuthTable / defineView from it, or delete the " +
            `${paths.tables} directory to have the runtime introspect the live database instead.`
        );
    }

    // The backend modules beside the schema, each one when it is there.
    const backendModules = (["resources", "storage", "hooks"] as const)
        .filter(part => fs.existsSync(path.join(projectRoot, paths[part])));

    const includes: string[] = [];
    const addIfExists = (relative: string, pattern: string): void => {
        if (fs.existsSync(path.join(projectRoot, relative))) includes.push(pattern);
    };

    // The whole schema directory, not just what its index reaches: the loader
    // imports every module under it to hold the index to what they define.
    // Every module spelling the loader reads, JavaScript too.
    if (paths.hasTables) {
        includes.push(`${paths.tables}/**/*`);
    }
    for (const part of backendModules) includes.push(paths[part]);
    addIfExists(paths.functions, `${paths.functions}/**/*.ts`);
    addIfExists(paths.crons, `${paths.crons}/**/*.ts`);
    if (fs.existsSync(path.join(projectRoot, paths.schema))) {
        includes.push(paths.schema);
    }

    if (includes.length === 0) {
        throw new Error(
            `Nothing to build for app "${appName}". Expected tables in "${paths.tables}" ` +
            `(an index.ts exporting them), backend modules (${paths.resources}, ${paths.storage}, ` +
            `${paths.hooks}) or functions at "${paths.functions}".`
        );
    }

    // Regenerate the Drizzle schema from the tables first.
    //
    // The template's backend build did this, so a project moving to the bundle
    // flow would otherwise silently ship whatever `schema.generated.ts` happened
    // to be on disk — stale by exactly the edits just made.
    if (paths.hasTables && options.skipSchema !== true) {
        await regenerateSchema(projectRoot, options);
    }

    // The server-side `Database` registration, before anything compiles
    // against it. It is gitignored, so on a fresh clone only this writes it:
    // without it the hooks compile against untyped `context.data`, and a
    // project that builds locally fails to build in CI.
    if (paths.hasTables) {
        const { writeRegistrationForBuild } = await import("./commands/generate_sdk");
        const registered = await writeRegistrationForBuild(projectRoot, tables, app.registerDatabase === true);
        if (registered) {
            log(options, chalk.dim(`  registered the Database for server-side code in ${path.relative(projectRoot, registered)}/`));
        }
    }
    // The registration is an ambient declaration the hooks compile against,
    // so it is part of the program whenever it is there.
    addIfExists(paths.generated, `${paths.generated}/**/*.ts`);

    // Say out loud what this build is NOT going to include. See
    // `findUnusedServerEntry` for why silence here was expensive.
    const unusedEntry = findUnusedServerEntry(projectRoot, paths.functions);
    if (unusedEntry) {
        const parts = [
            ...(paths.hasTables ? [`${paths.tables}/`] : []),
            ...backendModules.map(part => paths[part]),
            `${paths.functions}/`,
            "the schema"
        ];
        const compiled = `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
        say(options, chalk.yellow(`  ⚠ ${unusedEntry} is not the bundle's entry point — it is not compiled or shipped.`));
        say(options, chalk.dim(`      The runtime boots the bundle itself and mounts ${compiled}.`));
        say(options, chalk.dim(`      Routes defined there will not exist once deployed: move them to ${paths.functions}/,`));
        say(options, chalk.dim("      or run `cora eject`, which writes an entrypoint of its own and owns"));
        say(options, chalk.dim("      the image — it does not adopt this file, and will not replace it"));
        say(options, chalk.dim("      without --force."));
    }

    log(options, chalk.dim(`  compiling ${includes.length} source group(s) → ${path.relative(projectRoot, outDir)}/`));

    cleanOutDir(projectRoot, outDir);
    const tsconfigPath = await writeBundleTsconfig(projectRoot, outDir, includes, options);

    const tsc = resolveLocalBin(projectRoot, "tsc");
    if (!tsc) {
        throw new Error(
            "TypeScript is not installed in this project. Run your package manager's install first."
        );
    }

    const { execa } = await import("execa");
    try {
        await execa(tsc, ["-p", tsconfigPath], { cwd: projectRoot,
stdio: toolStdio(options.quietStdout) });
    } catch {
        throw new Error("TypeScript compilation failed — the bundle was not written.");
    }

    // Node resolves these files directly, so their specifiers must be complete.
    const normalized = normalizeEsmSpecifiers(outDir);
    if (normalized.rewritten > 0) {
        log(options, chalk.dim(`  resolved ${normalized.rewritten} relative import(s) for Node ESM`));
    }
    if (normalized.unresolved.length > 0) {
        say(options, chalk.yellow(
            `  ⚠ ${normalized.unresolved.length} import(s) could not be resolved to a file:`
        ));
        for (const item of normalized.unresolved.slice(0, 5)) {
            say(options, chalk.dim(`      ${item}`));
        }
        if (normalized.unresolved.length > 5) {
            say(options, chalk.dim(`      … and ${normalized.unresolved.length - 5} more`));
        }
    }

    // ── Inspect what was produced ────────────────────────────────────────────
    const compiledTablesDir = path.join(outDir, paths.tables);
    if (paths.hasTables && !fs.existsSync(compiledTablesDir)) {
        throw new Error(
            "Compilation produced no schema directory at " +
            `${path.relative(projectRoot, compiledTablesDir)}.`
        );
    }

    const declared = collectDeclaredDependencies(projectRoot);
    const nativeModules = detectNativeDependencies(projectRoot, declared);
    const compiledModule = (source: string): string => source.replace(/\.[mc]?ts$/, ".js");
    const declaresStorageAuthorize = detectStorageAuthorize(path.join(outDir, compiledModule(paths.storage)));

    // A hook left where 0.30 read it. See `findIgnoredConfigStorageAuthorize`.
    const ignoredHook = findIgnoredConfigStorageAuthorize(projectRoot);
    if (ignoredHook) {
        say(options, chalk.yellow(
            `  ⚠ ${ignoredHook} exports \`storageAuthorize\`, and this bundle does not read it — ` +
            `the runtime takes the hook from ${paths.storage} only.`
        ));
        if (declaresStorageAuthorize) {
            say(options, chalk.dim(`      ${paths.storage} exports one too, and that is the one deployed. Delete the`));
            say(options, chalk.dim(`      ${ignoredHook} export so the two cannot drift apart.`));
        } else {
            say(options, chalk.dim("      This bundle ships no storage access control: with file storage on, the deploy is"));
            say(options, chalk.dim("      refused, or the runtime refuses to boot. Move the hook:"));
            say(options, chalk.dim(`      export const storageAuthorize = … from ${paths.storage}.`));
        }
    }

    // Resolve the declared buckets now, and refuse the build if two of them would
    // read the same environment variables. Catching it here means a rename, not a
    // tenant that silently served one bucket's files from another's credentials.
    const resourceGraph: ResourceGraph = options.resources ?? { version: 1, resources: [] };
    const storageSources = resourceGraph.resources
        .filter(r => r.kind === "bucket")
        .map(r => ({
            key: r.key,
            engine: r.engine,
            transport: r.transport,
            ...(r.label !== undefined ? { label: r.label } : {})
        }));
    const collision = findStorageSuffixCollision(storageSources.map(s => s.key));
    if (collision) {
        throw new Error(
            `Buckets "${collision.a}" and "${collision.b}" both map to the environment variable ` +
            `suffix "${collision.suffix || "(none)"}", so they would read each other's ` +
            "configuration. Rename one of them."
        );
    }

    const schemaOut = paths.schema.replace(/\.ts$/, ".js");
    const relative = (target: string): string | undefined =>
        fs.existsSync(path.join(outDir, target)) ? target : undefined;

    // The presentation the frontend ships, for the server too: its MCP views
    // and `GET /api/admin/ui-config` fold it as the panel folds `uiConfig`.
    const uiConfig = bundleUiConfig(projectRoot, outDir);
    if (uiConfig) log(options, chalk.dim(`  carried ${path.relative(projectRoot, uiConfig.source)} for the server's views`));

    // The SQL a table declaration cannot say, for the boot to apply.
    const sql = await bundleSqlFiles(projectRoot, paths.tables, outDir);
    if (sql) log(options, chalk.dim(`  carried ${sql.files.length} SQL file(s) from ${sql.entry}, applied at boot`));

    // What is in the functions directory, and what each one needs from its
    // host. Read from the *source*, not the compiled output, because the answer
    // is about imports and `tsc` has already resolved some of them away.
    const functionReports = analyseFunctionsDirectory(
        path.join(projectRoot, paths.functions),
        projectRoot
    );
    const bundledFunctions: CorabaseBundleFunction[] = functionReports.map(report => {
        const requires = [...new Set(
            report.issues
                .filter(issue => issue.kind === "node-builtin" || issue.kind === "node-only-package")
                .map(issue => issue.message)
        )];
        return {
            name: report.name,
            // The path as it exists *in the bundle*: sources are compiled 1:1,
            // so this is the same relative path with a `.js` extension.
            file: report.file.replace(/\.ts$/, ".js"),
            portable: report.portable,
            ...(requires.length > 0 ? { requires } : {})
        };
    });

    for (const line of summarisePortability(functionReports)) {
        say(options, line.trimStart().startsWith("⚠") ? chalk.yellow(line) : chalk.dim(line));
    }

    const manifest = composeBundleManifest({
        runtimeRange: options.runtimeRange,
        builtAgainst: resolveServerVersion(projectRoot),
        // The tables' identity, hashed from their descriptors exactly as the
        // runtime and every generated SDK hash them, so a client can tell
        // whether it was generated against this deployment.
        schemaVersion: paths.hasTables ? computeSchemaVersion(tables) : "",
        appName,
        entry: {
            tables: paths.hasTables ? relative(paths.tables) : undefined,
            resources: relative(compiledModule(paths.resources)),
            storage: relative(compiledModule(paths.storage)),
            hooks: relative(compiledModule(paths.hooks)),
            functions: relative(paths.functions),
            crons: relative(paths.crons),
            schema: relative(schemaOut),
            ...(uiConfig && { uiConfig: uiConfig.entry }),
            ...(sql && { sql: sql.entry })
        },
        tableSlugs: tables.map(table => table.slug),
        functions: bundledFunctions,
        nativeModules,
        declaresStorageAuthorize,
        resources: resourceGraph,
        declaredDeps: declared,
        sqlFiles: sql?.files,
        build: {
            cli: cliVersion(),
            node: process.versions.node.split(".")[0],
            createdAt: new Date().toISOString()
        }
    });

    fs.writeFileSync(
        path.join(outDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8"
    );

    // The project's registry settings, credentials as `${VAR}` references only,
    // so a private package installs on the pod as it does on this machine.
    const npmrc = bundledNpmrc(projectRoot);
    if (npmrc) fs.writeFileSync(path.join(outDir, ".npmrc"), npmrc, "utf8");

    // A package.json beside the bundle lets a deployment install exactly the
    // dependencies the project declared, with no access to the repository.
    fs.writeFileSync(
        path.join(outDir, "package.json"),
        `${JSON.stringify({
            name: "corabase-bundle",
            private: true,
            type: "module",
            dependencies: declared
        }, null, 2)}\n`,
        "utf8"
    );

    const vendor = vendorDependencies({
        outDir,
        declared,
        nativeModules,
        // The driver is the one package the image does not supply, so it is the
        // one a vendored tree must actually contain.
        required: [getActiveBackendPlugin(path.join(projectRoot, "backend"))].filter(
            (name): name is string => Boolean(name)),
        requested: options.vendor
    });
    if (vendor.vendored) {
        manifest.deps.vendored = true;
        manifest.deps.vendorTarget = vendor.target;
        // Rewritten rather than assembled differently above: the install needs
        // the package.json this function already wrote, so the manifest cannot
        // know the answer until afterwards.
        fs.writeFileSync(
            path.join(outDir, "manifest.json"),
            `${JSON.stringify(manifest, null, 2)}\n`,
            "utf8"
        );
    }

    return { outDir,
manifest,
tableCount: tables.length,
vendor,
release };
}

/** Default install target: what the published runtime image runs. */
export const VENDOR_TARGET_OS = "linux";
export const VENDOR_TARGET_CPU = "x64";

export interface VendorResult {
    vendored: boolean;
    target?: { os: string; cpu: string; node: string };
    /** Why nothing was installed. Present exactly when `vendored` is false. */
    skipped?: string;
    /** Size of the installed tree on disk, when one was installed. */
    bytes?: number;
}

/** What a bundle that installs at boot costs, for whoever says why it does. */
export const UNVENDORED_COST = "They install on every pod start instead, which is ~40-60s of cold start.";

/**
 * Why a built bundle's dependencies will install at boot, if they will.
 *
 * Both commands that build a bundle read this, because a deploy that skipped
 * vendoring looks exactly like one that did not: it goes live, it is healthy, and
 * only every later pod start is a minute slower. A bundle with nothing to install
 * answers `undefined`: it already starts as fast as a vendored one, and warning
 * about it would train people to ignore the warning that matters.
 */
export function unvendoredReason(result: Pick<BuildBundleResult, "manifest" | "vendor">): string | undefined {
    if (Object.keys(result.manifest.deps.declared).length === 0) return undefined;
    return result.vendor.skipped;
}

/**
 * Where a vendored bundle starts being too big to upload.
 *
 * The control plane refuses a bundle over 1 GB, and vendoring is the one thing
 * that can push a bundle near it. So the warning is here, at build time, where
 * the remedy is one flag away, rather than at deploy time as a 413 nobody can
 * act on without rebuilding. The threshold sits below the real cap's 2x floor
 * because this measures the tree on disk and the upload is compressed: crossing
 * it means "getting close", not "will fail".
 */
export const VENDOR_SIZE_WARN_BYTES = 1536 * 1024 * 1024;

/**
 * Where vendoring stops being an optimisation and becomes a bundle nobody can
 * deploy.
 *
 * Past this, shipping the tree anyway trades a faster cold start for a 413 — and
 * the 413 arrives at deploy time, after a build nobody watches, with a remedy
 * (`--no-vendor`) that requires knowing this happened. Unvendoring here costs
 * 40–60s of cold start and produces a bundle that uploads; that is the better
 * side of the trade to be on by default.
 *
 * 2 GB assumes a **2x** floor on compression, which is pessimistic for a tree
 * of JavaScript (3–5x is typical) and deliberately so: source maps and prebuilt
 * binaries compress far worse than source, and the failure this prevents is
 * asymmetric — a bundle refused at the door versus a minute of cold start.
 * `--vendor` overrides it, for a deploy path with no upload at all (a Dockerfile
 * built from source, where the tree is copied into an image and the control
 * plane never sees it).
 */
export const VENDOR_SIZE_MAX_BYTES = 2048 * 1024 * 1024;

/** Bytes on disk under `dir`. Bounded so a pathological tree cannot hang a build. */
function directorySize(dir: string, budget = 200_000): number {
    let total = 0;
    let visited = 0;
    const stack = [dir];
    while (stack.length > 0 && visited < budget) {
        const current = stack.pop()!;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            visited++;
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(full);
            } else if (entry.isFile()) {
                try {
                    total += fs.statSync(full).size;
                } catch {
                    // A file that vanished between readdir and stat contributes
                    // nothing; it is not worth failing a build over.
                }
            }
        }
    }
    return total;
}

/**
 * Install the bundle's declared dependencies into the bundle itself.
 *
 * ## What this buys
 *
 * A managed pod's bundle lives on an `emptyDir`, so it is re-fetched and
 * re-installed on **every** start — an eviction, a node failure, an OOM, a
 * runtime rollout. The install is 35–55 seconds of a 40–60 second cold start,
 * which makes it the price of every unplanned restart a tenant suffers. Doing it
 * once at build time instead of every time at boot takes that to roughly the
 * cost of untarring.
 *
 * The pod side needs no change to benefit: the init container already skips
 * installing when `node_modules` is present, a guard that existed for
 * pre-baked images and turns out to be exactly the hook this needs.
 *
 * ## Why it refuses to vendor native code
 *
 * A compiled binary is valid only for the platform it was built for, and a
 * developer's machine is rarely the deployment's. The managed runtime already
 * refuses bundles containing native modules for the same reason, so this refusal
 * costs nothing there — but a self-hosted project may legitimately use them, and
 * for those the honest answer is to install in the container, where the platform
 * is known.
 *
 * ## Why `--os` and `--cpu` are not optional
 *
 * The dangerous case is not native code, which is detectable. It is a pure-JS
 * package whose real work lives in a **platform-specific optional dependency** —
 * `esbuild` being the one everybody meets. Installing on an Apple Silicon Mac
 * resolves `@esbuild/darwin-arm64`, produces a tree that looks complete, and
 * fails at import inside a linux/amd64 pod. npm resolves optional dependencies
 * for the declared target rather than the host when told to, so it is told to.
 */
export function vendorDependencies(options: {
    outDir: string;
    declared: Record<string, string>;
    nativeModules: NativeDependency[];
    /**
     * Packages the runtime resolves *from the bundle* and cannot boot without —
     * in practice the database driver, which the image deliberately does not
     * supply. A vendored tree missing one of these is refused; see below.
     */
    required?: string[];
    /** `false` disables; `undefined` means "when it is safe to". */
    requested?: boolean;
    /** Injected in tests. */
    run?: (cmd: string, args: string[], cwd: string) => void;
}): VendorResult {
    if (options.requested === false) {
        return { vendored: false, skipped: "disabled with --no-vendor" };
    }
    if (Object.keys(options.declared).length === 0) {
        // Not a failure and not worth a warning: a project using only what the
        // runtime already provides installs nothing at boot either way.
        return { vendored: false, skipped: "the bundle declares no dependencies" };
    }
    if (options.nativeModules.length > 0) {
        const names = options.nativeModules.map(m => m.name).join(", ");
        return {
            vendored: false,
            skipped:
                `the dependency closure contains native code (${names}), which is only valid on the ` +
                "platform it was compiled for"
        };
    }

    const target = {
        os: VENDOR_TARGET_OS,
        cpu: VENDOR_TARGET_CPU,
        node: process.versions.node.split(".")[0]
    };

    const run = options.run ?? ((cmd, args, cwd) => {
        const result = spawnSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8" });
        if (result.error) throw result.error;
        if (result.status !== 0) {
            throw new Error(
                `${cmd} ${args.join(" ")} exited ${result.status}\n${result.stderr || result.stdout || ""}`.trim()
            );
        }
    });

    try {
        run(
            "npm",
            [
                "install",
                "--omit=dev",
                // Matches what the runtime image's entrypoint insists on, and
                // what the init container passes. A bundle whose dependencies
                // ran lifecycle scripts at build time would arrive at the pod
                // carrying whatever they produced.
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                `--os=${target.os}`,
                `--cpu=${target.cpu}`
            ],
            options.outDir
        );
    } catch (error: unknown) {
        // Never fatal. A bundle that could not be vendored is exactly the bundle
        // every project shipped before this existed — slower to start, entirely
        // functional — and failing the build over a speed optimisation would
        // trade a working deploy for a faster one that does not happen.
        return {
            vendored: false,
            skipped: `npm install failed: ${error instanceof Error ? error.message : String(error)}`
        };
    }

    const installed = path.join(options.outDir, "node_modules");
    if (!fs.existsSync(installed)) {
        return { vendored: false, skipped: "npm install produced no node_modules" };
    }

    // An *incomplete* vendored tree is worse than none, because of the very
    // guard that makes vendoring free: the init container skips installing when
    // `node_modules` is present. So a tree missing the database driver does not
    // start slowly — it does not start at all, with the boot dying on
    // `Cannot find package "@corabase/server-postgres"`, and the step that
    // would have installed it declining to run precisely because this directory
    // exists.
    //
    // A driver goes missing whenever the project declares it in a way the
    // registry cannot serve — `workspace:*` in a monorepo, a `link:` override —
    // since `collectDeclaredDependencies` drops exactly those. Such a project
    // could never deploy this bundle anyway; what it must not do is have a
    // *build-time* optimisation quietly remove its ability to boot from source.
    // Refusing leaves the bundle in the state every project shipped before
    // vendoring existed.
    const missing = (options.required ?? []).filter(name =>
        !fs.existsSync(path.join(installed, ...name.split("/"), "package.json")));
    if (missing.length > 0) {
        fs.rmSync(installed, { recursive: true, force: true });
        fs.rmSync(path.join(options.outDir, "package-lock.json"), { force: true });
        return {
            vendored: false,
            skipped:
                `the installed tree is missing ${missing.join(", ")}, which the runtime resolves from ` +
                "the bundle — the bundle declares it at a version no registry can serve (a workspace " +
                "link), so nothing was vendored rather than shipping a tree that boots without a driver"
        };
    }

    const bytes = directorySize(installed);
    if (bytes > VENDOR_SIZE_MAX_BYTES && options.requested !== true) {
        fs.rmSync(installed, { recursive: true, force: true });
        fs.rmSync(path.join(options.outDir, "package-lock.json"), { force: true });
        return {
            vendored: false,
            skipped:
                `the installed tree is ${Math.round(bytes / (1024 * 1024))} MB, past the point where the ` +
                "upload can be expected to fit under the control plane's 1 GB limit — a bundle that " +
                "is refused at the door is worse than one that installs at boot. Pass --vendor to keep " +
                "it anyway (a deploy that builds from source never uploads the tree), or shrink the " +
                "declared dependencies"
        };
    }

    return { vendored: true, target, bytes };
}

/**
 * Package a built static app (a `static` or bundled-`admin` app) into a bundle.
 *
 * A static bundle is the counterpart to a backend bundle: the same shape, the
 * same runtime image runs it, but its manifest says `mode: "static"` and it
 * carries only the built assets under `static/`. That is what lets a frontend or
 * admin app be its own deployable, scalable unit rather than something baked into
 * the backend container.
 *
 * `assetsDir` is the app's built output (e.g. `frontend/dist`), already produced
 * by its own build command. This copies it into the bundle and writes the
 * manifest — no compilation, no dependency closure (a static bundle installs
 * nothing at boot).
 */
/**
 * Fold a built static app into a backend bundle, so one runtime serves both.
 *
 * ## Why this exists
 *
 * A managed tenant runs one pod, and `bootFromBundle` on the backend path already
 * knows how to serve a SPA — it looks for `entry.static` and mounts `serveSPA`
 * last, behind `CORABASE_SERVE_STATIC`. What was missing was anything putting the
 * assets there.
 *
 * The consequence was not subtle. A project whose custom image served its website
 * at `/` and its API at `/api` — the shape the scaffolded template produces — lost
 * the website the moment it moved to the managed runtime: the API answered
 * perfectly and every page 404'd. Managed could not be a drop-in replacement for
 * custom while the frontend simply vanished.
 *
 * Folding restores parity with the container it replaces, which is the only
 * honest baseline. It is deliberately the FIRST implementation and not the last:
 * a static app on its own bucket behind a CDN is better for cache behaviour and
 * lets the frontend deploy independently. But that needs infrastructure that does
 * not exist yet, and "your site is gone" is not an acceptable state to leave a
 * project in while it gets built.
 *
 * The trade it makes, stated plainly: frontend and backend now deploy together
 * and the bundle carries the built assets. For a project that was shipping both
 * in one image already, that is exactly what it had.
 */
export function foldStaticIntoBundle(options: {
    /** The backend bundle directory, already written. */
    bundleDir: string;
    /** Directory of built frontend assets (the static app's `output`). */
    assetsDir: string;
    /** The app's name in `corabase.json`. Names its directory inside the bundle. */
    appName: string;
    /** Public base path this app is served under. Always a path, never a URL. */
    path: string;
    /** The one hostname this app answers on, when its manifest `path` names one. */
    host?: string;
    /** Serve `index.html` for unmatched paths under `path`. */
    spa: boolean;
    /** Where this app mounts the Corabase CMS, if it does. */
    cms?: string;
    /** Paths a custom function answers instead of the build. */
    routes?: CorabaseStaticRoute[];
    /** Origins besides its own that may frame it. */
    frameAncestors?: string[];
    /** Requests it answers with a redirect before its files. */
    redirects?: CorabaseStaticRedirect[];
    /** Serve `x.html` at `/x`. */
    cleanUrls?: boolean;
}): { fileCount: number; dir: string } {
    const { bundleDir, assetsDir, appName, path: basePath, host, spa, cms, routes, frameAncestors, redirects, cleanUrls } = options;
    const manifestPath = path.join(bundleDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`No manifest at ${manifestPath} — build the backend bundle first.`);
    }
    if (!fs.existsSync(assetsDir)) {
        throw new Error(`No built assets at ${assetsDir}.`);
    }

    // Each app gets its own directory, and only its own is cleared. Folding used
    // to wipe `static/` wholesale and write a single `entry.static` string, so a
    // second app silently replaced the first — both in the tree and in the
    // manifest — and the bundle deployed looking complete.
    const dir = path.posix.join("static", appName);
    const staticOut = path.join(bundleDir, "static", appName);
    fs.rmSync(staticOut, { recursive: true,
force: true });
    fs.mkdirSync(staticOut, { recursive: true });
    fs.cpSync(assetsDir, staticOut, { recursive: true });

    let fileCount = 0;
    const count = (target: string): void => {
        for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
            if (entry.isDirectory()) count(path.join(target, entry.name));
            else fileCount++;
        }
    };
    count(staticOut);
    // After counting: `fileCount` is the app's files, not their siblings.
    precompressStaticAssets(staticOut);

    // Record it, because the runtime finds the assets through the manifest —
    // not by guessing a directory name.
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as CorabaseBundleManifest;
    // The bundle leaves `functions` out when it has none.
    refuseRoutesToMissingFunctions(appName, routes, manifest.functions ?? []);
    const existing = (manifest.entry?.static ?? []).filter(entry => entry.dir !== dir);
    // Sorted into mount order rather than left in folding order, so the bundle
    // reads the way it is served whatever order its apps were folded in — a
    // refold of one app appends it after siblings it may have to outrank.
    manifest.entry = {
        ...manifest.entry,
        static: [...existing, { path: basePath,
...(host ? { host } : {}),
dir,
spa,
name: appName,
...(cms ? { cms } : {}),
...(routes?.length ? { routes } : {}),
...(frameAncestors?.length ? { frameAncestors } : {}),
...(redirects?.length ? { redirects } : {}),
...(cleanUrls ? { cleanUrls } : {}) }].sort(compareMountOrder)
    };
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    return { fileCount,
dir };
}

/**
 * Refuse to fold an app whose routes name a function the backend bundle does
 * not contain.
 *
 * At build time because this is where both halves are in hand: the bundle's
 * function list was written a moment ago, from the same build. Served, such a
 * route answers every visitor with `FUNCTION_NOT_FOUND` from a deploy that
 * looks complete.
 */
function refuseRoutesToMissingFunctions(
    appName: string,
    routes: readonly CorabaseStaticRoute[] | undefined,
    functions: readonly CorabaseBundleFunction[]
): void {
    if (!routes?.length) return;
    const served = new Set(functions.map(fn => fn.name));
    const missing = routes.filter(route => !served.has(route.function));
    if (missing.length === 0) return;
    const names = [...served].sort();
    throw new Error(
        `"${appName}" routes ${missing.map(route => `${route.path} to "${route.function}"`).join(", ")}, ` +
        `and the backend has no function by ${missing.length === 1 ? "that name" : "those names"}. ` +
        (names.length > 0 ? `Its functions are: ${names.join(", ")}.` : "It has no functions.") +
        " A route names a file in the backend's functions directory, without its extension."
    );
}

export function buildStaticBundle(options: {
    projectRoot: string;
    appName: string;
    assetsDir: string;
    outDir: string;
    runtimeRange: string;
    /** Public base path. Default `/` — a standalone bundle owns its origin. Always a path. */
    path?: string;
    /** The one hostname this app answers on, when its manifest `path` names one. */
    host?: string;
    /** Serve `index.html` for unmatched paths. Default `true`. */
    spa?: boolean;
    /** Where this app mounts the Corabase CMS, if it does. */
    cms?: string;
    /**
     * Paths a custom function answers instead of the build. Carried so the
     * bundle states what the app declares; a static runtime, which has no
     * functions, refuses to boot it.
     */
    routes?: CorabaseStaticRoute[];
    /** Origins besides its own that may frame it. */
    frameAncestors?: string[];
    /** Requests it answers with a redirect before its files. */
    redirects?: CorabaseStaticRedirect[];
    /** Serve `x.html` at `/x`. */
    cleanUrls?: boolean;
}): { outDir: string; manifest: CorabaseBundleManifest; fileCount: number } {
    const { projectRoot, appName, assetsDir, outDir, runtimeRange } = options;
    const basePath = options.path ?? "/";

    cleanOutDir(projectRoot, outDir);

    const staticOut = path.join(outDir, "static");
    fs.mkdirSync(staticOut, { recursive: true });
    fs.cpSync(assetsDir, staticOut, { recursive: true });

    let fileCount = 0;
    const count = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.isDirectory()) count(path.join(dir, entry.name));
            else fileCount++;
        }
    };
    count(staticOut);
    precompressStaticAssets(staticOut);

    const manifest: CorabaseBundleManifest = {
        bundleFormat: BUNDLE_FORMAT_VERSION,
        runtime: {
            range: runtimeRange,
            builtAgainst: resolveServerVersion(projectRoot),
            contract: RUNTIME_CONTRACT_VERSION
        },
        // A static app has no tables and therefore no schema contract.
        schemaVersion: "",
        app: appName,
        kind: "static",
        // Normally `/` — a standalone bundle owns its origin. It carries the
        // app's declared path rather than hardcoding one so that the bundle
        // agrees with what the assets were actually *built* for; serving a
        // `/admin`-built app at `/` is the blank-page failure in reverse. Its
        // hostname travels too: this bundle is all the control plane sees of
        // the app, and the hostname is what it registers on the project.
        entry: { static: [{ path: basePath,
...(options.host ? { host: options.host } : {}),
dir: "static",
spa: options.spa ?? true,
name: appName,
...(options.cms ? { cms: options.cms } : {}),
...(options.routes?.length ? { routes: options.routes } : {}),
...(options.frameAncestors?.length ? { frameAncestors: options.frameAncestors } : {}),
...(options.redirects?.length ? { redirects: options.redirects } : {}),
...(options.cleanUrls ? { cleanUrls: true } : {}) }] },
        hooks: { native: false },
        // Nothing to install beside a static bundle — it is just files.
        deps: { declared: {} },
        build: {
            cli: cliVersion(),
            node: process.versions.node.split(".")[0],
            createdAt: new Date().toISOString()
        }
    };

    fs.writeFileSync(
        path.join(outDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8"
    );
    // An empty package.json keeps the runtime's boot-time install a clean no-op.
    fs.writeFileSync(
        path.join(outDir, "package.json"),
        `${JSON.stringify({ name: "corabase-bundle",
private: true,
type: "module",
dependencies: {} }, null, 2)}\n`,
        "utf8"
    );

    return { outDir,
manifest,
fileCount };
}

/** The `@corabase/server` version the project resolves — what it was built against. */
function resolveServerVersion(projectRoot: string): string {
    const candidates = [
        path.join(projectRoot, "node_modules", "@corabase", "server", "package.json"),
        path.join(projectRoot, "backend", "node_modules", "@corabase", "server", "package.json")
    ];
    for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) continue;
        try {
            return (JSON.parse(fs.readFileSync(candidate, "utf8")) as { version: string }).version;
        } catch {
            // fall through
        }
    }
    return "unknown";
}
