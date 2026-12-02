/**
 * The project's source, uploaded beside its bundle so the platform can rebuild it.
 *
 * A managed deploy ships a built bundle, and a bundle is fixed to the framework
 * release it was built on. When the platform rolls a newer release across the
 * fleet it has to rebuild each project from source — and the bundle path never
 * uploaded any: the control plane held a tarball of compiled output and
 * nothing it could compile again. So every bundle deploy now also packs the
 * source the bundle was built from, uploads it, and names it in the trigger.
 *
 * Three rules shape what goes in:
 *
 *  - **Git decides, when there is a repository.** `git ls-files --cached
 *    --others --exclude-standard` at the repository's top level is exactly what
 *    the developer considers source: `.gitignore` honoured the way git honours
 *    it, and a sibling package the project links (`link:../../packages/editor`)
 *    included, because it is outside the project directory but inside the
 *    repository. Outside a repository — or inside one that ignores the project —
 *    the project is walked, and its `.gitignore` files still decide.
 *  - **Secrets never leave the machine, whatever git says.** A committed `.env`
 *    is still a `.env`. {@link neverUploaded} is applied after git, not instead
 *    of it.
 *  - **It never costs the deploy.** The bundle is what runs; the source only
 *    lets a later platform upgrade rebuild it. Too large, unpackable, refused by
 *    the control plane — each is a warning, and the deploy goes on without it.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawn } from "child_process";
import dotenv from "dotenv";
import type { CorabaseProjectManifest } from "@corabase/types";
import { cliUserAgent } from "../../utils/version";
import { PROJECT_FILES, projectPath } from "../../utils/project-files";
import { withTempArchive } from "../../utils/temp-archive";

/**
 * The control plane's cap on an uploaded source archive.
 *
 * Keep in sync with its build-context cap (deploy/upload `MAX_BYTES` and the
 * backend's `maxBodySize`). Checked before uploading, so an oversized archive is
 * a message in milliseconds rather than a bare 413 after the upload.
 */
export const MAX_SOURCE_UPLOAD_BYTES = 100 * 1024 * 1024;

/** Env files that are templates by convention, and safe to ship. */
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);

/** The per-checkout state directory under both its names. */
const STATE_DIR_NAMES = new Set<string>([PROJECT_FILES.stateDir.name, PROJECT_FILES.stateDir.legacyName]);

/** `.corabase-dev-` and `.rebase-dev-`: the files a running `cora dev` leaves beside `.env`. */
const DEV_FILE_PREFIXES = [".corabase-dev-", ".rebase-dev-"];

/**
 * Whether a file must never be uploaded, whatever the ignore rules said.
 *
 * `relativePath` is POSIX. Installed packages, git's own directory and built
 * bundles are never source. Every `.env` and `.env.*` is excluded except the
 * three template names, and so is direnv's `.envrc`, which is the same thing
 * under another name.
 *
 * So is what the CLI keeps on this machine: `.corabase/` (or the legacy
 * `.corabase/`), which holds the development database, and the
 * `.corabase-dev-*` (`.rebase-dev-*`) files beside it, one of which
 * is the development signing secrets. And so is a `*.dump`, which is what
 * `cora db backup` writes: every row of the database, `corabase.users`
 * password hashes included.
 */
export function neverUploaded(relativePath: string): boolean {
    const segments = relativePath.split("/");
    if (segments.some(segment =>
        segment === "node_modules" || segment === ".git" || STATE_DIR_NAMES.has(segment) || segment.startsWith("dist-bundle"))) {
        return true;
    }
    const base = segments[segments.length - 1];
    if (base === ".envrc" || DEV_FILE_PREFIXES.some(prefix => base.startsWith(prefix)) || base.endsWith(".dump")) return true;
    if ((base === ".env" || base.startsWith(".env.")) && !ENV_TEMPLATES.has(base)) return true;
    return false;
}

/** Directories the walk outside a repository never enters. */
const WALK_SKIP = new Set(["node_modules", ".git", ...STATE_DIR_NAMES, ".turbo", ".next", "coverage"]);

/** The same directories as `ls-files` excludes, plus every `dist*` build directory. */
const WALK_EXCLUDES = [...[...WALK_SKIP].map(name => `--exclude=${name}/`), "--exclude=dist*/"];

/** The file that says what a directory's source is not, which a walk has to honour. */
const IGNORE_FILE = ".gitignore";

export interface SourceListing {
    /** The directory the archive is rooted at: the repository's top level, or the project root. */
    root: string;
    /** Regular files to pack, relative to `root`, POSIX, sorted. */
    files: string[];
    /** The project root relative to `root`, POSIX; `""` when they are the same directory. */
    projectPath: string;
    /** Whether git chose the files. */
    fromGit: boolean;
    /**
     * Files that do not sit at `root/<path>`: the archive path of each file
     * of a repository a link reached, mapped to where it is on disk. See
     * {@link listSourceFiles}.
     */
    sources?: Record<string, string>;
    /** Files whose archive copy differs from the disk: the manifests whose links were pointed at `.corabase-linked/`. */
    contents?: Record<string, string>;
}

/** `git -C <cwd> …`, returning stdout. Throws when git is missing or refuses. */
export type GitRunner = (cwd: string, args: string[]) => string;

const runGit: GitRunner = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    // `ls-files` on a large monorepo is megabytes; the default 1 MiB buffer
    // would kill it and silently fall back to the walk.
    maxBuffer: 256 * 1024 * 1024
});

function toPosix(relative: string): string {
    return relative.split(path.sep).join("/");
}

/** A regular file on disk: not missing, not a directory or submodule, not a symlink. */
function isRegularFile(absolute: string): boolean {
    try {
        return fs.lstatSync(absolute).isFile();
    } catch {
        return false;
    }
}

/** One tree the archive carries: a repository's files, or a walked directory's. */
interface SourceUnit {
    root: string;
    /** Relative to `root`, POSIX. */
    files: string[];
    fromGit: boolean;
}

/** Split `-z` output into its entries. */
function nulSeparated(output: string): string[] {
    return [...new Set(output.split("\0").filter(Boolean))];
}

/**
 * Run `fn` with the git directory of a throwaway, empty repository.
 *
 * `git ls-files` reads `.gitignore` files only inside a repository. Pointed at
 * an empty one with `--git-dir`, and at a directory with `--work-tree`, it lists
 * that directory's files the way git would — nested ignore files, negations and
 * the user's global excludes included — without the directory being a
 * repository, or `git init` touching it.
 */
function withScratchRepository<T>(git: GitRunner, fn: (gitDir: string) => T): T {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-ignore-"));
    try {
        git(scratch, ["init", "-q"]);
        return fn(path.join(scratch, ".git"));
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

/**
 * The files of the repository `dir` belongs to — tracked and unignored, the way
 * git sees them — or, when no repository holds it, `dir` walked.
 *
 * A repository that lists nothing under `dir` does not hold it: a project in a
 * directory the surrounding repository ignores (`tmp/my-app` under a repository
 * ignoring `tmp/`) has no repository of its own. Uploading that repository sent
 * everything except the project, so the project is walked instead.
 */
function listUnit(dir: string, git: GitRunner): SourceUnit {
    try {
        const toplevel = git(dir, ["rev-parse", "--show-toplevel"]).trim();
        if (toplevel) {
            const root = fs.realpathSync(toplevel);
            const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
            // `--cached` lists a file once per merge stage during a conflict,
            // and a file deleted from the working tree but still in the index;
            // the set and the disk check take care of both. Submodules and
            // symlinks are listed too, and are not regular files.
            const files = nulSeparated(listed)
                .filter(relative => !neverUploaded(relative) && isRegularFile(path.join(root, relative)));
            const inside = toPosix(path.relative(root, dir));
            if (inside === "" || files.some(file => file.startsWith(`${inside}/`))) {
                return { root, files, fromGit: true };
            }
        }
    } catch {
        // Not a repository, no git, or git refusing the directory: the walk.
    }
    return { root: dir, files: walkFiles(dir, git), fromGit: false };
}

/**
 * `dir`'s files, walked, with its `.gitignore` files honoured.
 *
 * A scaffold made without `git init` still carries the stock `.gitignore`, and
 * it is the only statement of what in the directory is not source: `backups/`
 * with its database dumps, `uploads/` with the users' files. Git reads it,
 * through a throwaway repository (see {@link withScratchRepository}); a
 * repository nested in `dir` lists as one directory entry, and is listed as the
 * repository it is.
 *
 * Without git the walk has fixed excludes alone, and those cannot read an
 * ignore file. So a directory holding one is refused rather than walked past
 * it — the developer wrote down what must stay on this machine.
 */
function walkFiles(dir: string, git: GitRunner): string[] {
    let listed: string[];
    try {
        listed = withScratchRepository(git, gitDir => nulSeparated(git(dir, [
            `--git-dir=${gitDir}`,
            `--work-tree=${dir}`,
            "ls-files", "-z", "--others", "--exclude-standard", ...WALK_EXCLUDES
        ])));
    } catch {
        return walkWithoutGit(dir);
    }

    const files: string[] = [];
    for (const relative of listed) {
        if (relative.endsWith("/")) {
            // A repository of its own inside the walked directory.
            const nested = listUnit(path.join(dir, relative), git);
            const prefix = toPosix(path.relative(dir, nested.root));
            if (prefix.startsWith("..") || path.isAbsolute(prefix)) continue;
            for (const file of nested.files) files.push(prefix ? `${prefix}/${file}` : file);
        } else if (!neverUploaded(relative) && isRegularFile(path.join(dir, relative))) {
            files.push(relative);
        }
    }
    return files;
}

/** The walk with fixed excludes, for a machine with no git. Refuses a tree with an ignore file in it. */
function walkWithoutGit(dir: string): string[] {
    const files: string[] = [];
    const walk = (current: string, prefix: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                if (WALK_SKIP.has(entry.name) || entry.name.startsWith("dist")) continue;
                walk(path.join(current, entry.name), relative);
            } else if (entry.isFile() && entry.name === IGNORE_FILE) {
                throw new Error(
                    `${relative} says what is not source, and reading it takes git, which is not available here`
                );
            } else if (entry.isFile() && !neverUploaded(relative)) {
                files.push(relative);
            }
        }
    };
    walk(dir, "");
    return files;
}

/** Whether `candidate` is `dir` or inside it. */
function isWithin(dir: string, candidate: string): boolean {
    const relative = path.relative(dir, candidate);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/** The directory, inside the project, that carries the repositories its links reach outside it. */
export const LINKED_DIR = ".corabase-linked";

/** A `link:`/`file:` dependency of a manifest that reaches a directory, through realpath. */
interface LocalLink {
    field: (typeof DEPENDENCY_FIELDS)[number];
    name: string;
    protocol: "link" | "file";
    /** The directory it reaches, through realpath. */
    target: string;
}

/**
 * The local links of one manifest — `link:`/`file:` dependencies on a directory
 * that exists — or `null` when it is not a manifest that parses.
 *
 * `@corabase/*` links are not followed. They point at a local framework
 * checkout, which is not the project's source and would drag a whole monorepo
 * into the archive; a rebuild moves those packages to a published release
 * anyway.
 */
function localLinks(manifestPath: string): { manifest: Record<string, unknown>; links: LocalLink[] } | null {
    let manifest: unknown;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch {
        return null;
    }
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return null;
    const record = manifest as Record<string, unknown>;
    const links: LocalLink[] = [];
    for (const field of DEPENDENCY_FIELDS) {
        const deps = record[field];
        if (typeof deps !== "object" || deps === null) continue;
        for (const [name, spec] of Object.entries(deps)) {
            if ((name.startsWith("@corabase/") || name.startsWith("@rebasepro/")) || typeof spec !== "string") continue;
            const match = /^(link|file):(.+)$/.exec(spec);
            if (!match) continue;
            try {
                const target = fs.realpathSync(path.resolve(path.dirname(manifestPath), match[2]));
                if (!fs.statSync(target).isDirectory()) continue;
                links.push({ field, name, protocol: match[1] as "link" | "file", target });
            } catch {
                // A link to nothing on this machine: not a directory to carry.
            }
        }
    }
    return { manifest: record, links };
}

/** Directories outside every unit that a unit's `package.json` files link to with `link:` or `file:`. */
function externalLinkTargets(units: SourceUnit[]): string[] {
    const targets = new Set<string>();
    for (const unit of units) {
        for (const relative of unit.files) {
            if (path.posix.basename(relative) !== "package.json") continue;
            for (const link of localLinks(path.join(unit.root, relative))?.links ?? []) {
                if (!units.some(u => isWithin(u.root, link.target))) targets.add(link.target);
            }
        }
    }
    return [...targets];
}

/**
 * The files a source upload carries, and where they are rooted.
 *
 * The project's repository first — or the project walked, outside git. Then
 * every repository a local `link:`/`file:` dependency reaches outside it, until
 * nothing new is reached. That is dadaki's shape: its Corabase project is a
 * repository of its own, and its frontend links `../../packages/editor`, a
 * package of another repository on the same machine. A listing of the
 * project's repository alone rebuilt into "Rollup failed to resolve import
 * @dadaki/editor".
 *
 * Where those repositories sit on this machine says nothing about where they
 * sit in the archive. They used to keep their places, under the deepest
 * directory every one shares — which was `/` for the deploy that ran from a
 * scratch checkout in `/private/tmp` and reached the editor through a symlink:
 * the archive carried two absolute trees, and the link, read in the archive,
 * named nothing, so every platform rebuild failed. So each such repository is
 * carried inside the project, at `.corabase-linked/<name>/` — below it, where the
 * rebuild installs every lockfile it finds, the repository's own included — and
 * every manifest that links into it is pointed there, in the archive's copy
 * only. Nothing on disk changes.
 *
 * Paths are resolved through `realpath` first: git reports its top level with
 * symlinks resolved (`/private/var/…` for a macOS temp directory), and a
 * project path computed against the unresolved one would climb out of the
 * archive with `../`.
 */
export function listSourceFiles(projectRoot: string, git: GitRunner = runGit): SourceListing {
    const realRoot = fs.realpathSync(projectRoot);
    const units: SourceUnit[] = [listUnit(realRoot, git)];
    for (let reached = externalLinkTargets(units); reached.length > 0; reached = externalLinkTargets(units)) {
        for (const target of reached) {
            if (units.some(u => isWithin(u.root, target))) continue;
            units.push(listUnit(target, git));
        }
    }

    const [project, ...linked] = units;
    const root = project.root;
    const projectPath = toPosix(path.relative(root, realRoot));
    if (linked.length === 0) {
        return { root, files: [...project.files].sort(), projectPath, fromGit: project.fromGit };
    }

    // Where each unit's files sit in the archive.
    const taken = new Set<string>();
    const placed = units.map((unit, index) => {
        if (index === 0) return { unit, prefix: "" };
        const base = path.basename(unit.root) || "linked";
        let name = base;
        for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
        taken.add(name);
        return { unit, prefix: [projectPath, LINKED_DIR, name].filter(Boolean).join("/") };
    });
    const archivePathOf = (absolute: string): string | undefined => {
        for (const { unit, prefix } of placed) {
            if (!isWithin(unit.root, absolute)) continue;
            const inside = toPosix(path.relative(unit.root, absolute));
            return [prefix, inside].filter(Boolean).join("/");
        }
        return undefined;
    };

    const files = new Set<string>();
    const sources: Record<string, string> = {};
    const contents: Record<string, string> = {};
    for (const { unit, prefix } of placed) {
        for (const file of unit.files) {
            const archivePath = prefix ? `${prefix}/${file}` : file;
            files.add(archivePath);
            if (prefix) sources[archivePath] = path.join(unit.root, file);
            if (path.posix.basename(file) !== "package.json") continue;
            // Point every local link at where its target sits in the archive.
            const parsed = localLinks(path.join(unit.root, file));
            if (!parsed) continue;
            let changed = false;
            for (const link of parsed.links) {
                const targetPath = archivePathOf(link.target);
                if (targetPath === undefined) continue;
                const relative = path.posix.relative(path.posix.dirname(archivePath), targetPath) || ".";
                const spec = `${link.protocol}:${relative.startsWith(".") ? relative : `./${relative}`}`;
                const deps = parsed.manifest[link.field] as Record<string, string>;
                if (deps[link.name] !== spec) {
                    deps[link.name] = spec;
                    changed = true;
                }
            }
            if (changed) contents[archivePath] = `${JSON.stringify(parsed.manifest, null, 2)}\n`;
        }
    }
    return {
        root,
        files: [...files].sort(),
        projectPath,
        fromGit: units.every(u => u.fromGit),
        sources,
        contents
    };
}

/**
 * The files of a `--source` build context: `dir` and what is under it, relative
 * to it, POSIX, sorted.
 *
 * The same rules as the rebuild source — git decides, and {@link neverUploaded}
 * after it — restricted to `dir`, which is the context's root, so a Dockerfile
 * in it still reads its paths from there. A `dir` that is a subfolder of a
 * repository is held to that repository's `.gitignore`, which is where a
 * monorepo keeps it.
 *
 * `.corabaseignore` in `dir` (or the legacy `.rebaseignore`, when that is the one there) leaves out more, read with `.gitignore` syntax and
 * anchored at `dir`. It needs git to be read, like `.gitignore` outside a
 * repository; without git, a context that has one is refused.
 */
export function listContextFiles(dir: string, git: GitRunner = runGit): string[] {
    const root = fs.realpathSync(dir);
    const unit = listUnit(root, git);
    const prefix = toPosix(path.relative(unit.root, root));
    let files = prefix === ""
        ? unit.files
        : unit.files.filter(file => file.startsWith(`${prefix}/`)).map(file => file.slice(prefix.length + 1));

    const contextIgnore = projectPath(root, "contextIgnore");
    if (fs.existsSync(contextIgnore)) {
        // Everything under `dir` the patterns match — the only patterns read,
        // since `--exclude-standard` is not passed — through a throwaway
        // repository, so they anchor at `dir` whatever repository holds it.
        const ignored = new Set(withScratchRepository(git, gitDir => nulSeparated(git(root, [
            `--git-dir=${gitDir}`,
            `--work-tree=${root}`,
            "ls-files", "-z", "--others", "--ignored", `--exclude-from=${contextIgnore}`
        ]))));
        files = files.filter(file => !ignored.has(file));
    }
    return [...files].sort();
}

/**
 * Pack a listing into a gzipped tarball at `outPath`.
 *
 * The list goes to tar as a NUL-separated file (`--null -T`), so a path with a
 * space or a newline in it is one path. `--no-xattrs` and `COPYFILE_DISABLE`
 * keep macOS's extended attributes and AppleDouble `._*` sidecars out of the
 * archive, as `packBundle` does; GNU tar accepts both. Every path handed to tar
 * is absolute, because GNU tar resolves a `-T` file after it has applied `-C`.
 */
export function packSource(
    listing: Pick<SourceListing, "root" | "files" | "sources" | "contents">,
    outPath: string
): Promise<void> {
    const listPath = `${outPath}.files`;
    fs.writeFileSync(listPath, listing.files.map(file => `${file}\0`).join(""));
    // A listing that moves files (`sources`) or changes them (`contents`) is
    // staged as the archive should read: a symlink per file to where it is on
    // disk, the changed files written out, and tar told to follow the links
    // (`-h`, in GNU tar and bsdtar alike).
    const staged = listing.sources !== undefined || listing.contents !== undefined;
    const stage = staged ? fs.mkdtempSync(`${outPath}.stage-`) : undefined;
    if (stage) {
        for (const file of listing.files) {
            const at = path.join(stage, ...file.split("/"));
            fs.mkdirSync(path.dirname(at), { recursive: true });
            const content = listing.contents?.[file];
            if (content !== undefined) fs.writeFileSync(at, content);
            else fs.symlinkSync(listing.sources?.[file] ?? path.join(listing.root, file), at);
        }
    }
    return new Promise<void>((resolve, reject) => {
        const child = spawn(
            "tar",
            [stage ? "-czhf" : "-czf", path.resolve(outPath), "--no-xattrs", "--null", "-C", stage ?? listing.root, "-T", path.resolve(listPath)],
            { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, COPYFILE_DISABLE: "1" } }
        );
        let stderr = "";
        child.stderr.on("data", chunk => (stderr += String(chunk)));
        child.on("error", reject);
        child.on("close", code => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `tar exited ${code}`))));
    }).finally(() => {
        fs.rmSync(listPath, { force: true });
        if (stage) fs.rmSync(stage, { recursive: true, force: true });
    });
}

/** Upload a source archive; returns the control plane's id for it. */
export async function uploadRebuildSource(url: string, token: string, projectId: string, tarPath: string): Promise<string> {
    const bytes = fs.readFileSync(tarPath);
    const res = await fetch(`${url}/api/functions/deploy/source/upload?projectId=${encodeURIComponent(projectId)}`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/gzip",
            "User-Agent": cliUserAgent()
        },
        body: bytes
    });
    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`the upload was refused (${res.status}): ${body || res.statusText}`);
    }
    const data: unknown = await res.json();
    const sourceId = typeof data === "object" && data !== null && "sourceId" in data ? data.sourceId : undefined;
    if (typeof sourceId !== "string" || !/^[0-9a-f]{32}$/i.test(sourceId)) {
        throw new Error("the control plane did not return a source id");
    }
    return sourceId;
}

/** The env files Vite reads for a production build, lowest precedence first. */
const PRODUCTION_ENV_FILES = [".env", ".env.local", ".env.production", ".env.production.local"];

/**
 * The `VITE_*` values a rebuild of this project's frontend needs.
 *
 * The `.env` files are never uploaded, so the values a static app is built with
 * have to travel separately — and only the `VITE_*` ones, which Vite inlines
 * into the client bundle and are public by construction. Nothing else is read.
 *
 * Read the way Vite reads them for `vite build`: `.env`, `.env.local`,
 * `.env.production`, `.env.production.local`, later winning — from the project
 * root, then from each static app's own `root`, which is where its Vite config
 * usually points. `process.env` wins over every file, as it does in Vite.
 *
 * `VITE_API_URL` is the one exception, taken from `process.env` only.
 * `staticBuildEnv` sets it to `process.env.VITE_API_URL ?? ""` for every
 * static build, so a value in a `.env` file never reaches a deployed bundle —
 * it is the `http://localhost:3001` of local development. Sending it would make
 * the rebuild bake in exactly the address the local build refuses to.
 */
export function collectBuildEnv(
    projectRoot: string,
    appRoots: string[],
    env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
    const collected: Record<string, string> = {};
    const seen = new Set<string>();
    for (const dir of [projectRoot, ...appRoots.map(root => path.resolve(projectRoot, root))]) {
        const resolved = path.resolve(dir);
        if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
        seen.add(resolved);
        for (const name of PRODUCTION_ENV_FILES) {
            let parsed: Record<string, string>;
            try {
                parsed = dotenv.parse(fs.readFileSync(path.join(resolved, name), "utf8"));
            } catch {
                continue;
            }
            for (const [key, value] of Object.entries(parsed)) {
                if (key.startsWith("VITE_")) collected[key] = value;
            }
        }
    }
    delete collected.VITE_API_URL;
    for (const [key, value] of Object.entries(env)) {
        if (key.startsWith("VITE_") && value !== undefined) collected[key] = value;
    }
    return collected;
}

/** The `root` of every static app a manifest declares, in declaration order. */
export function staticAppRoots(manifest: CorabaseProjectManifest | undefined): string[] {
    if (!manifest) return [];
    const roots: string[] = [];
    for (const app of Object.values(manifest.apps)) {
        if (app.type === "static" && typeof app.root === "string" && app.root !== "") roots.push(app.root);
    }
    return roots;
}

/** What the deploy trigger carries about an uploaded source. */
export interface RebuildSource {
    sourceId: string;
    projectPath: string;
    buildEnv: Record<string, string>;
}

/** The steps, injectable so a test can fail any one of them. */
export interface RebuildSourceSteps {
    list: (projectRoot: string) => SourceListing;
    pack: (listing: SourceListing, outPath: string) => Promise<void>;
    upload: (url: string, token: string, projectId: string, tarPath: string) => Promise<string>;
}

const DEFAULT_STEPS: RebuildSourceSteps = {
    list: projectRoot => listSourceFiles(projectRoot),
    pack: packSource,
    upload: uploadRebuildSource
};

/**
 * List, pack and upload the project's source. Never throws.
 *
 * Returns what the trigger should carry, or null — after a warning saying why
 * and what it costs — when the source could not be sent. The caller deploys
 * either way.
 */
export async function prepareRebuildSource(opts: {
    projectRoot: string;
    url: string;
    /** The access token, read when the upload is sent rather than before the packing. */
    token: () => Promise<string>;
    projectId: string;
    manifest?: CorabaseProjectManifest;
    progress: (line: string) => void;
    warn: (message: string, hint?: string) => void;
    steps?: Partial<RebuildSourceSteps>;
    maxBytes?: number;
}): Promise<RebuildSource | null> {
    const steps = { ...DEFAULT_STEPS, ...opts.steps };
    const maxBytes = opts.maxBytes ?? MAX_SOURCE_UPLOAD_BYTES;
    const cost = "Platform upgrades will not rebuild this project until a later deploy uploads its source.";

    try {
        // A directory of this run's own: see `withTempArchive`.
        return await withTempArchive("corabase-rebuild-src", async (tarPath) => {
            const listing = steps.list(opts.projectRoot);
            await steps.pack(listing, tarPath);
            const size = fs.statSync(tarPath).size;
            const mb = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1);
            if (size > maxBytes) {
                opts.warn(
                    `The project source is ${mb(size)} MB compressed, over the ${Math.round(maxBytes / 1024 / 1024)} MB ` +
                        `upload limit, so it was not uploaded. ${cost}`,
                    listing.fromGit
                        ? "Stop tracking large assets and build output in git, or pass --no-source to skip it on purpose."
                        : "Initialise a git repository with a .gitignore to choose what is source, or pass --no-source."
                );
                return null;
            }
            opts.progress(`  Uploading source (${listing.files.length} files, ${mb(size)} MB)...`);
            const sourceId = await steps.upload(opts.url, await opts.token(), opts.projectId, tarPath);
            return {
                sourceId,
                projectPath: listing.projectPath,
                buildEnv: collectBuildEnv(opts.projectRoot, staticAppRoots(opts.manifest))
            };
        });
    } catch (err) {
        opts.warn(
            `The project source was not uploaded: ${err instanceof Error ? err.message : String(err)}. ${cost}`,
            "The deploy continues with the bundle alone."
        );
        return null;
    }
}
