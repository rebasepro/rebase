/**
 * Fetching a bundle at boot.
 *
 * A bundle arrives one of two ways: already on disk (`cora build` wrote one,
 * or a container image carries one at `/bundle`), or over HTTP from a stable
 * URL. This is the second, and it is now the *only* mechanism for fetching one
 * — Kubernetes deployments used to run a separate init container that did the
 * same three jobs into a shared volume, and it was deleted in favour of this.
 *
 * ## Why there was a second implementation, and why it is gone
 *
 * The init container existed because this path could not actually be used: it
 * looked for a marker file called `rebase-bundle.json` that nothing has ever
 * written — the CLI writes `manifest.json` — so every real bundle was rejected
 * as "not a Corabase bundle". The only thing that ever produced the file it
 * wanted was its own test. So `CORABASE_BUNDLE_URL` had never worked against a
 * bundle from `cora build`, on Cloud Run or under the Helm chart's
 * `bundle.mode: url`, and Kubernetes grew an init container instead.
 *
 * That init container is where the worst failure in the managed path lived. It
 * held three copies of the dependency tree at once (archive, npm cache,
 * extracted `node_modules`), and above its ephemeral-storage grant `npm
 * install` neither errored nor got evicted — it went to sleep in `epoll_wait`
 * and stayed there, with no log line, no event and no exit code anywhere. The
 * only symptom was the control plane reporting that the deploy did not become
 * ready.
 *
 * Doing the work here instead does not make dependency installation need less
 * disk. What it changes is that the work happens inside a process that has a
 * logger, so running out of room is reported as running out of room.
 *
 * ## Every start, not just the first
 *
 * The fetch has to be cheap and repeatable because it runs on *every* start: a
 * scale-from-zero, an instance recycled after an hour idle, a node drain, an
 * eviction, a new revision. That is also why the platform's bundle URL is
 * deliberately a stable endpoint rather than a signed expiring one — a pod
 * rescheduled at 3am needs the same URL to work, and a URL that had expired
 * would mean a tenant stays down until a human triggers a fresh deploy.
 *
 * ## It refuses rather than half-unpacking
 *
 * Every failure here — a URL that 403s, a truncated download, a tarball that
 * unpacks to something without a manifest — exits non-zero before the runtime
 * boots. A partially-unpacked bundle would boot into a confusing failure much
 * later: missing collections read as an empty schema, and
 * `CORABASE_MIGRATE_ON_BOOT=ensure` would then happily create nothing and report
 * success. Failing at the fetch is the only place the error still says what is
 * actually wrong.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logger } from "../utils/logger";
import { MANIFEST_FILENAME } from "./bundle";

const run = promisify(execFile);

/** Where the runtime is told to fetch its bundle from. */
export const BUNDLE_URL_ENV = "CORABASE_BUNDLE_URL";
/** Bearer token for that fetch. Does not expire — see the module note. */
export const BUNDLE_TOKEN_ENV = "CORABASE_BUNDLE_TOKEN";
/**
 * Where a fetched bundle is unpacked. Defaults to a fresh temp directory.
 *
 * A platform sets this to a volume it sized on purpose, because the unpack and
 * the dependency install are the two things in a pod's life that need real
 * disk. Left unset the bundle lands under the OS temp directory, which on a
 * container is the writable layer and on Cloud Run is a tmpfs — fine for a
 * small bundle, and the thing to change first when one is not.
 *
 * It is deliberately a *fixed* directory when set, not a fresh one per boot: a
 * container that restarts inside a live pod finds the tree it already unpacked
 * and installed, so a restart costs a manifest check rather than a download and
 * an `npm ci`. `CORABASE_BUNDLE` is still the one that means "a bundle is already
 * here, do not fetch at all" — this only says where to put one.
 */
export const BUNDLE_FETCH_DIR_ENV = "CORABASE_BUNDLE_FETCH_DIR";

/**
 * Records which URL produced the tree sitting in the fetch directory.
 *
 * Reusing an already-unpacked bundle is what makes a restart cheap, but "there
 * is a bundle here" is not the same question as "is it the bundle we were told
 * to run". Anything that fills the directory behind the runtime's back — an
 * orphaned `fetch-bundle` init container left on a Deployment, a stale volume —
 * used to win over the URL, and the pod then served whatever it found while
 * every deploy reported success. The URL is the instruction; this is how a
 * restart tells whether the disk already satisfies it.
 *
 * `infra/docker/entrypoint.mjs` reads this file by the same name to decide
 * whether to fetch at all — keep the two in step.
 */
export const BUNDLE_SOURCE_FILENAME = ".corabase-bundle-source";

/** {@link BUNDLE_SOURCE_FILENAME} as a runtime from an older release wrote it on a volume that outlived it; still read. */
export const LEGACY_BUNDLE_SOURCE_FILENAME = ".rebase-bundle-source";

/**
 * Present in a bundle root while a dependency install there has not finished.
 *
 * Written before npm starts and removed once it returns, so it outlives exactly
 * one thing: an install that was killed partway. A failed install deletes what
 * it wrote, but a SIGKILL — an OOMKill, a startup probe restarting the
 * container — runs no cleanup, and the partial `node_modules` it leaves on the
 * pod's volume cannot be told from a finished one by looking at the directory.
 *
 * `infra/docker/entrypoint.mjs` reads this file by the same name — keep the two
 * in step.
 */
export const INSTALL_PENDING_FILENAME = ".corabase-install-pending";

/** {@link INSTALL_PENDING_FILENAME} as a runtime from an older release wrote it; still honoured. */
export const LEGACY_INSTALL_PENDING_FILENAME = ".rebase-install-pending";

/** Whether an install in `dir` started and never finished, under either marker name. */
function installPendingIn(dir: string): boolean {
    return [INSTALL_PENDING_FILENAME, LEGACY_INSTALL_PENDING_FILENAME].some(name => fs.existsSync(path.join(dir, name)));
}

/** What the tree in `destination` was fetched from, or null if unknown. */
export function unpackedBundleSource(destination: string): string | null {
    for (const name of [BUNDLE_SOURCE_FILENAME, LEGACY_BUNDLE_SOURCE_FILENAME]) {
        try {
            return fs.readFileSync(path.join(destination, name), "utf8").trim();
        } catch {
            // Not under this name.
        }
    }
    return null;
}

/**
 * A bundle directory worth falling back to, or undefined.
 *
 * "Worth" means it has a manifest — the same test the entrypoint and
 * `loadBundle` use for "there is a bundle here". A path that points at an empty
 * or half-unpacked directory is not a fallback, it is a second failure.
 *
 * Extracted so the decision can be tested: the code path that uses it only runs
 * when a download has already failed, which is not a state a boot test can
 * reach without a database.
 */
export function usableBundleFallback(dir: string | undefined): string | undefined {
    if (!dir) return undefined;
    if (!fs.existsSync(path.join(dir, "manifest.json"))) return undefined;
    // A tree whose install never finished is not the copy that was working: it
    // is the new bundle the failed fetch got as far as unpacking, or one that
    // was killed mid-install, and either way it has no complete dependencies.
    return installPendingIn(dir) ? undefined : dir;
}

export interface FetchBundleOptions {
    url: string;
    token?: string;
    /** Where to unpack. Defaults to a fresh directory under the OS temp dir. */
    destination?: string;
    /** Injected for tests. */
    fetchImpl?: typeof fetch;
    /** Injected for tests. */
    extract?: (tarball: string, destination: string) => Promise<void>;
    /**
     * How long a download attempt may go without progress — waiting for the
     * response, or between two chunks of its body — before it is abandoned and
     * retried.
     */
    timeoutMs?: number;
    /**
     * How many times to try the download.
     *
     * A pod starting during a control-plane rollout, or racing its own DNS, gets
     * one transient failure and would otherwise CrashLoop on it — and a
     * CrashLoop re-runs the whole boot, so the retry is cheaper than the restart
     * it replaces.
     */
    attempts?: number;
    /** Delay between attempts. */
    retryDelayMs?: number;
    /**
     * Install the bundle's declared dependencies after unpacking.
     *
     * On by default: a bundle that declares dependencies and has none installed
     * cannot boot, and this is the only step between the two. Turned off for a
     * bundle that was vendored at build time, and by tests.
     */
    installDependencies?: boolean;
    /** Injected for tests. */
    installImpl?: (bundleRoot: string) => Promise<void>;
}

/**
 * Whether this process should fetch its bundle rather than read one from disk.
 *
 * An explicit `CORABASE_BUNDLE` — a path — always wins. A platform that mounted a
 * bundle AND set a URL means somebody is mid-migration between the two, and the
 * local copy is the one that is definitely there.
 */
export function shouldFetchBundle(env: NodeJS.ProcessEnv = process.env): boolean {
    return Boolean(env[BUNDLE_URL_ENV]) && !env.CORABASE_BUNDLE;
}

/**
 * Whether the system `tar` is GNU tar.
 *
 * Asked rather than assumed, because the answer differs between a developer's
 * machine and the Linux image the same code runs in, and the flags below are
 * GNU spellings that bsdtar rejects outright. Probed once per process.
 */
let gnuTar: Promise<boolean> | undefined;
function isGnuTar(): Promise<boolean> {
    gnuTar ??= run("tar", ["--version"])
        .then(({ stdout }) => /GNU tar/.test(String(stdout)))
        .catch(() => false);
    return gnuTar;
}

/** Untar with the system `tar`, which every base image has. */
async function extractWithTar(tarball: string, destination: string): Promise<void> {
    // Extract into a directory this process creates, then move the entries up.
    //
    // An archive rooted at `.` carries the mode of the directory it was packed
    // from, and GNU tar applies that to the extraction root as its last act.
    // Where the process does not own that directory the chmod is refused and
    // tar exits non-zero *after* having written every file — a complete bundle
    // reported as a corrupt one, which nothing downstream can tell apart from a
    // real truncation. A Kubernetes emptyDir is exactly that case: `root:node`,
    // 0775 setgid, while the runtime is uid 1000.
    //
    // No flag avoids it. `--no-overwrite-dir`, `--no-same-permissions`,
    // `--delay-directory-restore` and `--exclude=./` were each measured against
    // GNU tar 1.34 extracting into a directory owned by another uid, and all
    // four still fail on the root — it is not treated as an entry the archive
    // may be told to skip. It fails even when the mode being set is the mode the
    // directory already has, because the refusal is about ownership, not change.
    //
    // Staging sidesteps the question instead of arguing with it: the root tar
    // chmods is one we just made, so the chmod succeeds. `staging` sits inside
    // `destination` so the moves are renames within one filesystem — no second
    // copy of the tree, which matters where the bundle is already the largest
    // thing in an ephemeral-storage grant.
    const staging = path.join(destination, ".corabase-unpack");
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });

    try {
        // `-m` (do not restore mtimes) because some sandboxes reject utimes on
        // extracted files and the failure looks like a corrupt archive.
        const args = ["-xzmf", tarball, "-C", staging];

        // Only meaningful when the runtime is root, where restoring owner and
        // mode is the default; like any other uid, tar already declines both. Kept
        // because the image does not promise which one it runs as. GNU
        // spellings, so bsdtar gets the command it has always had.
        if (await isGnuTar()) {
            args.push("--no-same-owner", "--no-same-permissions");
        }

        await run("tar", args);

        for (const entry of fs.readdirSync(staging)) {
            const from = path.join(staging, entry);
            const to = path.join(destination, entry);
            fs.rmSync(to, { recursive: true, force: true });
            fs.renameSync(from, to);
        }
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

/**
 * Download and unpack a bundle, returning the directory it landed in.
 *
 * Downloads to a file rather than streaming into `tar`, deliberately. A stream
 * that dies mid-transfer leaves `tar` having successfully extracted a prefix of
 * the archive and exiting 0 — the half-unpacked bundle this module exists to
 * refuse. Writing the whole tarball first means a truncated download is caught
 * by `tar` as a corrupt archive, which is an error.
 */
/**
 * Install the bundle's declared dependencies, in place.
 *
 * `npm ci` when a lockfile is present and `npm install` otherwise — a bundle
 * that shipped a lockfile gets a reproducible install, one that did not still
 * boots.
 *
 * `--ignore-scripts` is not optional. The runtime image's entrypoint refuses to
 * run lifecycle scripts, and an install that ran them here would void that
 * guarantee at every pod start, executing arbitrary code from the dependency
 * tree before the process this is meant to be booting exists.
 *
 * The npm cache is dropped afterwards because it is, at that point, a
 * byte-for-byte duplicate of the tree beside it and nothing reads it again —
 * the runtime never installs twice in one process. Keeping it doubles the
 * high-water mark on a disk that is usually the binding constraint.
 */
export async function installBundleDependencies(
    bundleRoot: string,
    exec: (cmd: string, args: string[], opts: object) => Promise<unknown> = run
): Promise<void> {
    if (!fs.existsSync(path.join(bundleRoot, "package.json"))) return;
    const pending = path.join(bundleRoot, INSTALL_PENDING_FILENAME);
    if (installPendingIn(bundleRoot)) {
        // An earlier install here never returned. Whatever it wrote is a
        // partial tree, so it is started over rather than trusted.
        logger.warn("A previous dependency install in this bundle did not finish; reinstalling");
        fs.rmSync(path.join(bundleRoot, "node_modules"), { recursive: true, force: true });
    } else if (fs.existsSync(path.join(bundleRoot, "node_modules"))) {
        // Vendored at build time, or already installed by an earlier start of
        // this same pod. Either way installing over it is slower and no safer.
        //
        // This is only sound because a failed install deletes what it wrote
        // (below), and a killed one leaves INSTALL_PENDING_FILENAME behind (the
        // branch above). Measured 2026-08-22: an install OOMKilled partway
        // leaves a node_modules holding 124 of 156 packages — indistinguishable
        // from a complete one to a directory check. Without either, the restart
        // that follows skips the install, the runtime boots on a tree missing a
        // third of its dependencies, and the failure surfaces as an import
        // error deep inside a request.
        logger.debug("Bundle already carries node_modules; skipping install");
        return;
    }

    const hasLockfile = fs.existsSync(path.join(bundleRoot, "package-lock.json"));
    const args = hasLockfile
        ? ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]
        : ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];

    logger.info("Installing bundle dependencies", { command: `npm ${args[0]}`, cwd: bundleRoot });
    const started = Date.now();
    fs.writeFileSync(pending, "");
    try {
        await exec("npm", args, { cwd: bundleRoot, maxBuffer: 32 * 1024 * 1024 });
    } catch (error: unknown) {
        // Leave nothing behind that a later boot would mistake for a finished
        // install. npm writes packages as it goes, so anything that stops it —
        // an OOMKill, a full disk, a registry 500 — leaves a partial tree, and
        // the check at the top of this function cannot tell one from a vendored
        // one. Deleting it is what makes that check safe.
        fs.rmSync(path.join(bundleRoot, "node_modules"), { recursive: true, force: true });

        // The one failure worth naming. Out of disk, npm does not reliably
        // error — in an init container it used to hang in `epoll_wait` with no
        // output at all, which is why this ran there and could not be
        // diagnosed. Here there is a process with a logger, so say it.
        const detail = error instanceof Error ? error.message : String(error);
        const outOfSpace = /ENOSPC|no space left/i.test(detail);
        throw new Error(
            `Installing the bundle's dependencies failed: ${detail}` +
            (outOfSpace
                ? " — the volume ran out of space. An install needs room for the archive, npm's " +
                  "cache and the extracted tree at once; raise the pod's ephemeral-storage " +
                  "request, or vendor node_modules into the bundle at build time."
                : "")
        );
    }
    fs.rmSync(pending, { force: true });
    fs.rmSync(path.join(bundleRoot, LEGACY_INSTALL_PENDING_FILENAME), { force: true });
    logger.info("Bundle dependencies installed", { ms: Date.now() - started });

    // The dedupe that used to live here now runs in `bootFromBundle`, against
    // whatever bundle directory boot settled on. Here it was reachable only when
    // an install actually happened, and the early return above — a bundle that
    // vendored `node_modules`, or a pod restarting onto a tree it already
    // installed — skipped the dedupe along with the install.

    // Cosmetic — a pod that cannot clean its cache still boots.
    await exec("npm", ["cache", "clean", "--force"], { cwd: bundleRoot }).catch(() => undefined);
}

/**
 * Packages the runtime image provides and a bundle must not carry its own copy of.
 *
 * Exactly one, deliberately. `@corabase/server` holds the framework singleton,
 * and a second copy is not merely wasteful — it is a total, silent breakage of
 * custom functions. Every function imports `defineFunction` from
 * `@corabase/server`, so it resolves the BUNDLE's copy, which is a different
 * module instance from the one `runFromBundle` booted. The singleton
 * initialised by the boot is invisible to it, so `corabase.data`,
 * `corabase.dataAsAdmin` and `corabase.storage` throw "server not initialized yet"
 * on every request, in a process that is otherwise healthy and reports itself
 * ready. Seen in production as every custom-function route 500ing while
 * `/api/data/*` served fine.
 *
 * It arrives transitively: `@corabase/cms` and `@corabase/server-postgres`
 * both depend on it, and nearly every project declares one of them.
 *
 * NOT every package the image ships. The image installs the narrow set of
 * dependencies the runtime itself needs, while the bundle's install resolved
 * each package's FULL tree — so redirecting a package at the image's copy can
 * point it at a tree missing something. `@corabase/server-postgres` is the
 * proof: the image's copy has no `chokidar`, and redirecting it took the
 * database driver down and crash-looped the pod. `@corabase/server` is the one
 * package where the redirect is both necessary (it holds the singleton) and
 * provably safe (the process is already running from the image's copy).
 */
/**
 * Where the runtime image keeps its own `node_modules`, when there is an image.
 *
 * An environment variable, set by the image, rather than something derived from
 * this module's own location. Deriving it is the obvious approach and it does
 * not survive the build: `__filename` is undefined in the ESM bundle vite emits,
 * and `import.meta.url` is a syntax error under the CJS transform the jest
 * suites use — so any version of this that reads its own path works in exactly
 * one of the two places it has to.
 *
 * Found by booting the built image (`tooling/scripts/check-runtime-image-boots.mjs`),
 * which is the only thing that runs the artifact this ships as. The unit tests
 * were green.
 *
 * Absent outside a container, where there is no second copy to collapse and
 * nothing to do.
 */
export const RUNTIME_MODULES_ENV = "CORABASE_RUNTIME_MODULES";

export function imageModulesDir(): string | undefined {
    return process.env[RUNTIME_MODULES_ENV] || undefined;
}

/**
 * The packages the runtime image supplies to a fetched bundle.
 *
 * Must match `RUNTIME_PROVIDED` in `packages/cli/src/bundle.ts` and in
 * `infra/docker/entrypoint.mjs`; `tooling/scripts/test/runtime-provided.test.mjs` fails if any
 * of the three drift. The bundler STRIPS these from a bundle's declared
 * dependencies on the promise that the image supplies them, so a shorter list
 * here means the builder removed a dependency that nothing then provides, and
 * every function and cron importing it fails to load with `Cannot find package`
 * behind a container that reports itself healthy.
 *
 * This list carried only `@corabase/server` while the bundler stripped five —
 * the same four-package gap that broke the non-fetch path, reproduced on the
 * fetch path because this list was written before that fix and no gate watched
 * this file.
 *
 * `zod` is not a @corabase package and belongs here anyway. The runtime
 * exports `loadEnv`, whose `extend` option takes a zod schema and calls
 * `.parse()` on it. When the bundle carries its own zod that schema is built
 * from a DIFFERENT zod than the one doing the parsing, and every field carrying
 * a `.default()` is rejected — so a managed deploy came up, reported success,
 * and ran zero crons. The image installs zod (see
 * infra/docker/server.Dockerfile); naming it here is what makes the bundle's
 * copy collapse onto it.
 *
 * `hono` and `@hono/node-server` likewise: the bundler strips them, so a
 * function importing `hono` directly found no copy under the bundle and failed
 * to load. See `infra/docker/entrypoint.mjs`.
 */
export const RUNTIME_PROVIDED_PACKAGES = [
    "@corabase/server",
    "@corabase/types",
    "@corabase/client",
    "@corabase/common",
    "@corabase/utils",
    "zod",
    "hono",
    "@hono/node-server"
] as const;

/** The scope before the rename to Corabase (2026-11-30). */
export const LEGACY_PACKAGE_SCOPE = "@rebasepro/";

/**
 * `[name in the image, name linked into the bundle]` for every runtime-provided
 * package, plus each `@corabase/*` one again under its `@rebasepro/*` name: a
 * bundle built before the rename imports `@rebasepro/server`, and must reach
 * the same copy as `@corabase/server`.
 */
export function runtimeLinks(): [string, string][] {
    return RUNTIME_PROVIDED_PACKAGES.flatMap((pkg): [string, string][] => pkg.startsWith("@corabase/")
        ? [[pkg, pkg], [pkg, LEGACY_PACKAGE_SCOPE + pkg.slice("@corabase/".length)]]
        : [[pkg, pkg]]);
}

/** Whether the link at `link` resolves to `target`'s real path. False when it dangles. */
function linksTo(link: string, target: string): boolean {
    try {
        return fs.realpathSync(link) === fs.realpathSync(target);
    } catch {
        return false;
    }
}

/**
 * Collapse a duplicate framework copy in the bundle onto the image's.
 *
 * Node resolves a module's identity by its real path, so replacing the
 * duplicate with a symlink makes the two one instance again. It is also the
 * honest version of what was already true: the image's copy is the one that
 * booted and owns the process, so a bundle pinning a different version was
 * never running that version — it just carried a second, dead one alongside it.
 *
 * Non-fatal by design. A project with no custom functions is unaffected by the
 * duplicate, and refusing to boot over it would turn a degraded start into no
 * start at all.
 *
 * Called from `bootFromBundle` on EVERY boot, against whatever directory boot
 * settled on — not from the install. Hanging it off the install made it
 * unreachable for three of the four ways a bundle arrives: one that vendored
 * `node_modules` at build time, a pod restarting onto a tree it installed
 * earlier, and the fallback that serves an on-disk bundle after a failed fetch
 * all skip the install and took the dedupe with them. Prospector hit the first:
 * two copies of `@corabase/types` in one process, whose `registerResourceKind`
 * calls for kind `database` disagreed, so importing the driver threw at boot and
 * the pod crash-looped reporting a driver that was installed all along.
 *
 * Safe to repeat: an entry that is already a symlink to the image's copy is
 * left alone, so the container entrypoint having done this first costs one
 * `lstat` and one `realpath` per package.
 *
 * @param imageModules the runtime image's own `node_modules`. Absent, there is
 *   nothing to dedupe against and this is a no-op — which is the case in every
 *   context except a container built from the runtime image.
 */
export function dedupeRuntimePackages(bundleRoot: string, imageModules: string | undefined): string[] {
    if (!imageModules || !fs.existsSync(imageModules)) return [];

    // Nothing to collapse into a bundle that is not there — and, since the links
    // below are created with `recursive: true`, doing it anyway would MAKE the
    // directory. That matters now that boot calls this before `loadBundle`: a
    // mistyped path would get a `node_modules` conjured into it and then fail
    // with a missing manifest instead of the far more useful "bundle directory
    // not found".
    if (!fs.existsSync(bundleRoot)) return [];

    const deduped: string[] = [];
    for (const [providedName, pkg] of runtimeLinks()) {
        const provided = path.join(imageModules, providedName);
        const inBundle = path.join(bundleRoot, "node_modules", pkg);
        if (!fs.existsSync(provided)) continue;

        let stat: fs.Stats | null = null;
        try {
            stat = fs.lstatSync(inBundle);
        } catch {
            // ABSENT, which is the common case and not the exotic one.
            //
            // An earlier version treated this as "nothing to do" and returned.
            // But `cora build` correctly does NOT declare `@corabase/server`
            // in a bundle's package.json — declaring it is what produces the
            // duplicate this exists to collapse — so most bundles have no copy
            // at all. Node then resolves a function's
            // `import { defineFunction } from "@corabase/server"` by walking up
            // from the importing file, never reaching the image's own
            // node_modules, and every custom function and cron fails to load
            // while the container reports itself healthy.
            //
            // So the link is CREATED when it is missing, not only repaired when
            // it is duplicated. Same one-instance outcome, both ways in.
        }
        // An existing symlink to the image's copy is this fix, already
        // applied. One that resolves anywhere else is stale — dangling,
        // because another image left it, or into another tree — and is
        // relinked: skipped, the package would fail to resolve, or load twice.
        if (stat?.isSymbolicLink() && linksTo(inBundle, provided)) continue;

        try {
            fs.mkdirSync(path.dirname(inBundle), { recursive: true });
            if (stat?.isSymbolicLink()) fs.unlinkSync(inBundle);
            else if (stat) fs.rmSync(inBundle, { recursive: true, force: true });
            fs.symlinkSync(provided, inBundle, "dir");
            deduped.push(pkg);
            logger.info(stat?.isSymbolicLink()
                ? "Relinked a bundle package whose link resolved elsewhere onto the runtime's own copy"
                : stat
                    ? "Deduped a bundle package onto the runtime's own copy"
                    : "Linked the runtime's own copy into the bundle", { package: pkg });
        } catch (error: unknown) {
            logger.warn("Could not link a bundle package; custom functions may not see the runtime", {
                package: pkg,
                error: error instanceof Error ? error.message : String(error)
            });
        }
    }
    return deduped;
}

/** One download attempt, streamed to `destination`. */
async function downloadTo(
    tarball: string,
    options: FetchBundleOptions,
    fetchImpl: typeof fetch
): Promise<void> {
    // A deadline on progress rather than on the whole transfer, so a large
    // bundle on a slow link still arrives, while one that stalls — before its
    // headers or partway through its body — is abandoned and retried instead
    // of waiting until the startup probe kills the pod.
    const idleMs = options.timeoutMs ?? 60_000;
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), idleMs);
    const progressed = () => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), idleMs);
    };
    try {
        await downloadWithin(tarball, options, fetchImpl, controller.signal, progressed);
    } finally {
        clearTimeout(timer);
    }
}

async function downloadWithin(
    tarball: string,
    options: FetchBundleOptions,
    fetchImpl: typeof fetch,
    signal: AbortSignal,
    progressed: () => void
): Promise<void> {
    const response = await fetchImpl(options.url, {
        headers: options.token ? { authorization: `Bearer ${options.token}` } : {},
        signal
    });
    progressed();

    if (!response.ok) {
        // The status is the diagnosis: 401/403 is a bad or missing token, 404 is
        // a bundle that was garbage-collected out from under a running service.
        //
        // `Retry-After` rides along when the server sent one, because 429 is the
        // one 4xx that is an instruction rather than a verdict — see
        // `isTransientStatus`.
        const retryAfter = response.headers?.get?.("retry-after") ?? undefined;
        throw new Error(
            `${response.status} ${response.statusText}`
            + (retryAfter ? ` (retry-after: ${retryAfter})` : "")
        );
    }
    if (!response.body) throw new Error("empty response body");

    // Streamed, not buffered. A bundle may be a gigabyte and the process's memory
    // limit is sized for serving requests, not for holding its own artifact —
    // `await response.arrayBuffer()` put the whole archive in RSS at the moment
    // of boot, which is the worst moment to need it.
    await pipeline(
        // `fetch` is typed by lib.dom here and `fromWeb` by node:stream/web: one
        // runtime class under two declarations that tsc cannot reconcile.
        Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
        async function* (source: AsyncIterable<Buffer>) {
            for await (const chunk of source) {
                progressed();
                yield chunk;
            }
        },
        createWriteStream(tarball),
        { signal }
    );

    const { size } = fs.statSync(tarball);
    if (size === 0) throw new Error("the bundle is empty");
}

/**
 * Download, unpack and prepare a bundle, returning the directory it landed in.
 *
 * Downloads to a file rather than streaming into `tar`, deliberately. A stream
 * that dies mid-transfer leaves `tar` having successfully extracted a prefix of
 * the archive and exiting 0 — the half-unpacked bundle this module exists to
 * refuse. Writing the whole tarball first means a truncated download is caught
 * by `tar` as a corrupt archive, which is an error.
 */
/**
 * The 4xx statuses that mean "not yet" rather than "no".
 *
 * 429 is a server asking to be asked again; 408 is it saying the attempt ran out
 * of time. Both clear on their own, and both are indistinguishable from a bad
 * credential to a rule that reads only the first digit.
 */
export function isTransientStatus(detail: string): boolean {
    return /^(429|408) /.test(detail);
}

/**
 * The wait a `Retry-After` asks for, in milliseconds, or undefined.
 *
 * Seconds or an HTTP date, per RFC 9110. Capped, because this runs during a
 * pod's startup probe window: a server asking for five minutes gets the cap and
 * another attempt, which is better than a container marked unhealthy while it
 * politely waits.
 */
export function retryAfterMs(detail: string, now: number = Date.now()): number | undefined {
    const raw = /\(retry-after: ([^)]+)\)/.exec(detail)?.[1]?.trim();
    if (!raw) return undefined;

    const seconds = Number(raw);
    const ms = Number.isFinite(seconds)
        ? seconds * 1_000
        : Number.isFinite(Date.parse(raw)) ? Date.parse(raw) - now : NaN;
    if (!Number.isFinite(ms)) return undefined;
    return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/** Ceiling on an honoured `Retry-After`. See `retryAfterMs`. */
export const MAX_RETRY_AFTER_MS = 30_000;

export async function fetchBundle(options: FetchBundleOptions): Promise<string> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const extract = options.extract ?? extractWithTar;
    const attempts = Math.max(1, options.attempts ?? 6);
    const retryDelayMs = options.retryDelayMs ?? 3000;

    const destination = options.destination
        ?? fs.mkdtempSync(path.join(os.tmpdir(), "corabase-bundle-"));
    fs.mkdirSync(destination, { recursive: true });

    const tarball = path.join(destination, "bundle.tar.gz");

    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            await downloadTo(tarball, options, fetchImpl);
            lastError = undefined;
            break;
        } catch (error: unknown) {
            lastError = error;
            const detail = error instanceof Error ? error.message : String(error);
            // A 401/403/404 will not become a 200 by waiting. Retrying them
            // turns a clear failure into a slow one, and the pod spends its
            // startup budget confirming a credential is still wrong.
            //
            // 429 and 408 are the exceptions, and treating them as permanent is
            // how a deploy fails for a reason that was going to clear on its
            // own. The control plane caps concurrent bundle fetches (three in
            // the fleet, two per project) precisely because the handler holds a
            // bundle in memory and eight at once is an OOMKill of the thing
            // every tenant depends on — so it answers 429 with `Retry-After`,
            // meaning "come back", and expects to be come back to. Read as a
            // verdict instead, a rollout that brought two pods up together took
            // the whole deployment down and rolled it back.
            const permanent = /^4\d\d /.test(detail) && !isTransientStatus(detail);
            if (permanent || attempt === attempts) break;
            const wait = retryAfterMs(detail) ?? retryDelayMs;
            logger.warn("Bundle download failed; retrying", {
                attempt, of: attempts, error: detail, waitMs: wait
            });
            await new Promise(resolve => setTimeout(resolve, wait));
        }
    }

    if (lastError) {
        fs.rmSync(tarball, { force: true });
        throw new Error(
            `Could not download the bundle from ${options.url}: ` +
                (lastError instanceof Error ? lastError.message : String(lastError))
        );
    }

    // A tree left by a *different* bundle is not a base to unpack onto. Files
    // the new bundle no longer has would survive it — stale assets sitting
    // beside fresh ones, and a `node_modules` the install step below would then
    // consider already done. Reuse is only safe when the source matches
    // exactly, and reaching here means it does not.
    const previous = unpackedBundleSource(destination);
    if (previous !== null && previous !== options.url) {
        logger.info("Discarding a bundle unpacked from a different source", {
            previous,
            replacing: options.url
        });
        for (const entry of fs.readdirSync(destination)) {
            const victim = path.join(destination, entry);
            if (victim === tarball) continue;
            fs.rmSync(victim, { recursive: true, force: true });
        }
    }

    const { size } = fs.statSync(tarball);
    try {
        await extract(tarball, destination);
    } catch (error: unknown) {
        throw new Error(
            `The bundle downloaded from ${options.url} could not be unpacked ` +
                `(${size} bytes): ` + (error instanceof Error ? error.message : String(error))
        );
    } finally {
        // The archive is dead weight in an instance whose temp directory counts
        // against a limit — a Cloud Run instance's /tmp is a tmpfs, and a pod's
        // emptyDir counts against its ephemeral-storage grant. Leaving it there
        // costs the size of the bundle for the life of the instance, and it is
        // the first of the three copies an install has to fit beside.
        fs.rmSync(tarball, { force: true });
    }

    const root = bundleRootIn(destination);
    if (!root) {
        throw new Error(
            `The bundle downloaded from ${options.url} unpacked without a ${MANIFEST_FILENAME}. ` +
                `It is not a Corabase bundle, or it was truncated.`
        );
    }

    // Stamped only once the unpack is known good: a marker written any earlier
    // would vouch for a tree that does not exist yet, and the next boot would
    // believe it and skip the fetch it needed.
    fs.writeFileSync(path.join(destination, BUNDLE_SOURCE_FILENAME), options.url);
    fs.rmSync(path.join(destination, LEGACY_BUNDLE_SOURCE_FILENAME), { force: true });

    if (options.installDependencies ?? true) {
        await (options.installImpl ?? installBundleDependencies)(root);
    }

    return root;
}

/**
 * Find the bundle root inside an unpacked directory.
 *
 * Tolerates one level of nesting, because whether a tarball has a top-level
 * directory depends on how it was created — `tar czf x.tgz dist-bundle` and
 * `tar czf x.tgz -C dist-bundle .` produce different shapes from the same
 * files, and both are things a build script does.
 */
export function bundleRootIn(directory: string): string | null {
    if (fs.existsSync(path.join(directory, MANIFEST_FILENAME))) return directory;

    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const nested = path.join(directory, entry.name);
        if (fs.existsSync(path.join(nested, MANIFEST_FILENAME))) return nested;
    }
    return null;
}
