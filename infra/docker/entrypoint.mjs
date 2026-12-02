/**
 * Container entrypoint for the Corabase runtime image.
 *
 * Three steps, each of which can be skipped: make the bundle's dependencies
 * available, optionally reconcile the database schema, then hand off to the
 * runtime.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// REBASE_* (before the rename to Corabase, 2026-11-30) → CORABASE_*, when the
// new name is unset. Before anything else reads the environment.
for (const key of Object.keys(process.env)) {
    if (key.startsWith("REBASE_") && process.env["CORABASE_" + key.slice(7)] === undefined) {
        process.env["CORABASE_" + key.slice(7)] = process.env[key];
    }
}

const EXPLICIT_BUNDLE = Boolean(process.env.CORABASE_BUNDLE?.trim());
const BUNDLE = process.env.CORABASE_BUNDLE || "/bundle";

/**
 * Two ways a bundle arrives, and this file must not assume the first.
 *
 * Mounted (or baked into a derived image): the files are at BUNDLE before this
 * process starts, and everything below applies.
 *
 * Fetched: `CORABASE_BUNDLE_URL` is set and the runtime downloads, unpacks and
 * installs the bundle itself as the first thing it does. Nothing is on disk yet
 * when this file runs, so every step below has to stand aside — the existence
 * check would fail the container, the dependency install would find no
 * package.json, and passing `bundleDir` to `runFromBundle` would tell it a
 * bundle is already present and skip the fetch entirely.
 *
 * Those three were independent blockers, so removing any one of them changed
 * nothing and the mode stayed dead. It had never worked: `helm install --set
 * bundle.mode=url` and the Cloud Run substrate both set the URL and both got
 * `No bundle found at /bundle.` before `@corabase/server` was even imported.
 */
/**
 * Which bundle the tree on disk came from, or null if nothing recorded it.
 *
 * Written by `fetchBundle` (`BUNDLE_SOURCE_FILENAME` in
 * packages/server/src/boot/fetch-bundle.ts) once an unpack has succeeded. Keep
 * the filename in step with that constant.
 */
function unpackedSource() {
    // `.rebase-bundle-source` is the name a runtime from an older release wrote.
    for (const name of [".corabase-bundle-source", ".rebase-bundle-source"]) {
        try {
            return fs.readFileSync(path.join(BUNDLE, name), "utf8").trim();
        } catch {
            // Not under this name.
        }
    }
    return null;
}

/**
 * Present in a bundle while a dependency install there has not finished —
 * `INSTALL_PENDING_FILENAME` in packages/server/src/boot/fetch-bundle.ts, which
 * this must match. What it outlives is an install that was killed partway (an
 * OOMKill, a probe restart), whose partial `node_modules` a directory check
 * cannot tell from a finished one.
 */
const INSTALL_PENDING_FILE = ".corabase-install-pending";
/** The name a runtime from an older release wrote it under; still honoured. */
const LEGACY_INSTALL_PENDING_FILE = ".rebase-install-pending";

const WANTED_URL = process.env.CORABASE_BUNDLE_URL;
const ON_DISK = fs.existsSync(path.join(BUNDLE, "manifest.json"));
const UNPACKED_FROM = unpackedSource();
const INSTALL_PENDING = [INSTALL_PENDING_FILE, LEGACY_INSTALL_PENDING_FILE].some(name => fs.existsSync(path.join(BUNDLE, name)));

/**
 * A bundle already on disk is only worth keeping if it is the one we were told
 * to run.
 *
 * This used to ask "is there a manifest?" — whether *a* bundle is there, rather
 * than whether it is *the* bundle. Anything filling the directory behind the
 * runtime's back therefore won over the URL, and something did: tenants
 * provisioned before the `fetch-bundle` init container was removed kept an
 * orphaned one, because a merge patch that omits `initContainers` leaves the
 * existing list alone. It unpacked whatever bundle id was frozen into it on
 * every pod start, the manifest existed, this said "already here", and the
 * runtime never downloaded the bundle the deploy had just uploaded. Every
 * deploy to such a tenant reported success, rolled the pods, and served the
 * previous code.
 *
 * An unmarked tree counts as stale on purpose: it predates the marker, so it
 * cannot be shown to match, and one extra download is cheaper than serving the
 * wrong code.
 *
 * "Cheaper" assumed the download works. On a tenant provisioned before the
 * marker existed it had never run, and on 2026-08-30 it turned out not to:
 * runtime 1.19.0 took a healthy tenant to failing every rollout, twice, with
 *
 *     [entrypoint] the bundle on disk came from an unrecorded source,
 *                  not CORABASE_BUNDLE_URL; re-fetching
 *     Failed to start the Corabase runtime
 *
 * while a complete, working bundle sat unused at /bundle. The staleness rule
 * itself is right — this is still a re-fetch — but the on-disk tree is now
 * handed to the runtime as a fallback, so a failed download degrades to
 * possibly-stale code with a loud error instead of no code at all.
 *
 * A tree from the right URL whose dependency install never finished is not
 * ready either: re-fetching sends it back through the runtime's install, which
 * starts over, and the runtime will not take it as a fallback.
 */
const STALE_ON_DISK = ON_DISK && Boolean(WANTED_URL) && (UNPACKED_FROM !== WANTED_URL || INSTALL_PENDING);
const FETCH_MODE = Boolean(WANTED_URL) && (!ON_DISK || STALE_ON_DISK);
const ZERO_CODE_MODE = !FETCH_MODE && !ON_DISK && !EXPLICIT_BUNDLE;

if (FETCH_MODE) {
    // `shouldFetchBundle` treats CORABASE_BUNDLE as "a bundle is already on disk"
    // and lets it win over a URL. Reaching here means what is on disk is either
    // absent or not what we were asked for, so an inherited value would only
    // stop the fetch that is the whole point of this container.
    delete process.env.CORABASE_BUNDLE;
    if (STALE_ON_DISK && UNPACKED_FROM === WANTED_URL) {
        log(`the dependency install for the bundle on disk never finished; re-fetching`);
    } else if (STALE_ON_DISK) {
        log(
            `the bundle on disk came from ${UNPACKED_FROM ?? "an unrecorded source"}, ` +
                `not CORABASE_BUNDLE_URL; re-fetching`
        );
    } else {
        log(`no bundle on disk; the runtime will fetch one from CORABASE_BUNDLE_URL`);
    }
}

/**
 * One line of the entrypoint's output, in the runtime's own shape.
 *
 * The image runs with NODE_ENV=production, where every runtime line is a JSON
 * record (`packages/server/src/utils/logger.ts`); the entrypoint printed plain
 * `[entrypoint] …` text before it, so the first lines of every boot were the
 * ones a severity filter could not see. Outside production (a local
 * `docker run` with NODE_ENV overridden) it stays readable text.
 */
function record(severity, message, fields) {
    if (process.env.NODE_ENV === "production") {
        const line = JSON.stringify({ severity, message, timestamp: new Date().toISOString(), component: "entrypoint", ...fields });
        (severity === "ERROR" ? process.stderr : process.stdout).write(line + "\n");
    } else {
        (severity === "INFO" ? console.log : console.error)(`[entrypoint] ${severity === "INFO" ? "" : severity + ": "}${message}`);
    }
}

function log(message, fields) {
    record("INFO", message, fields);
}

function warn(message, fields) {
    record("WARNING", message, fields);
}

/**
 * The bundle directory this process will actually work in.
 *
 * Reassigned below when the mount cannot be written to. Everything after that
 * point — the dependency install, the framework stitch, the handoff to the
 * runtime — reads this rather than `BUNDLE`, so there is one answer to "where
 * is the bundle" instead of three that can disagree.
 */
let bundleDir = BUNDLE;

function fail(message, hint) {
    record("ERROR", message, hint ? { fix: hint } : undefined);
    process.exit(1);
}

// ── 1. The bundle must exist when explicitly named; otherwise zero-code BaaS ─
if (ZERO_CODE_MODE) {
    log(`no bundle found at ${BUNDLE}; starting in zero-code BaaS mode`);
} else if (!FETCH_MODE && !fs.existsSync(path.join(BUNDLE, "manifest.json"))) {
    fail(
        `No bundle found at ${BUNDLE}.`,
        "Mount one built with `cora build` (`docker run -v ./dist-bundle:/bundle …`), " +
        "set CORABASE_BUNDLE_URL to fetch one at boot, or unset CORABASE_BUNDLE to run in zero-code BaaS mode."
    );
}

// ── 1a. A bundle this image can run, before anything is written into it ──────
//
// The stitch in step 2b rewrites the bundle's `node_modules`: a vendored
// `@rebasepro/server` is deleted and replaced with a link into this image. The
// runtime refuses a bundle built for another runtime contract, but only once
// it reads the manifest, after the stitch. A contract-2 bundle on a writable
// mount was therefore refused with "run a runtime image from the previous
// major", and that image then met links into an `/app` that is not there.
//
// So the manifest's contract is checked here, against the one this image's
// `@corabase/types` implements, and a bundle that does not match is refused
// with its tree as it arrived. `readBundleManifest` makes the same checks at
// boot; these are the ones that decide whether the stitch is safe at all. The
// rule is `normalizeRuntimeContract`, the one the runtime and the control plane
// apply: 1 is this contract, 3 is 0.40.0's name for it, 2 (0.31 through 0.39)
// is refused with a rebuild, and anything else is newer than this image.
if (!FETCH_MODE && !ZERO_CODE_MODE) {
    const {
        RUNTIME_CONTRACT_VERSION,
        PRE_CORA_RUNTIME_CONTRACT,
        BUNDLE_FORMAT_VERSION,
        LEGACY_LAYOUT_REMEDY,
        normalizeRuntimeContract
    } = await import("@corabase/types");
    const manifestPath = path.join(BUNDLE, "manifest.json");
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (err) {
        fail(`${manifestPath} is not valid JSON: ${err.message}`, "Rebuild the bundle with `cora build`.");
    }
    const format = manifest?.bundleFormat;
    const contract = manifest?.runtime?.contract;
    if (typeof format === "number" && format > BUNDLE_FORMAT_VERSION) {
        fail(
            `This bundle uses format ${format}, but this runtime understands up to ${BUNDLE_FORMAT_VERSION}.`,
            "Upgrade the runtime image, or rebuild the bundle with a matching CLI."
        );
    }
    if (typeof format === "number" && format < BUNDLE_FORMAT_VERSION) {
        fail(
            `${manifestPath} is bundle format ${format}: it was built from config/collections, which this runtime ` +
            `(bundle format ${BUNDLE_FORMAT_VERSION}, runtime contract v${RUNTIME_CONTRACT_VERSION}) no longer reads.`,
            `To migrate: ${LEGACY_LAYOUT_REMEDY}.`
        );
    }
    if (!Number.isInteger(contract)) {
        fail(
            `${manifestPath} declares no runtime contract (runtime.contract is ${JSON.stringify(contract ?? null)}); ` +
            `this runtime implements v${RUNTIME_CONTRACT_VERSION}.`,
            "Rebuild the bundle with `cora build`."
        );
    }
    if (normalizeRuntimeContract(contract) === undefined) {
        const preCora = contract === PRE_CORA_RUNTIME_CONTRACT;
        fail(
            (preCora
                ? `This bundle targets runtime contract v${contract}: it was built before 0.40, with a driver ` +
                  `whose database side is still \`rebase\`, and this runtime implements v${RUNTIME_CONTRACT_VERSION}. `
                : `This bundle targets runtime contract v${contract}, but this runtime implements v${RUNTIME_CONTRACT_VERSION}. `) +
            "Nothing in the bundle was changed.",
            preCora
                ? "Rebuild the bundle with `cora build` (0.40 or later)."
                : "Upgrade the runtime image to a version that implements the newer contract."
        );
    }
}

// ── 1b. A bundle this process can write to ───────────────────────────────────
//
// Two steps below write *into* the bundle: the dependency install, and the
// symlink stitch that makes `@corabase/server` resolvable from a function
// file. A bind mount keeps its host ownership on Linux, and this image runs as
// `node` (uid 1000) — so on any host whose uid is not 1000, both writes are
// denied. The compose file says the mount is writable "because the container
// installs the bundle's declared dependencies into it on first start", and that
// promise was true only by the coincidence of matching uids.
//
// The failure was uid-dependent and therefore invisible to whoever wrote it: it
// works on macOS, where Docker Desktop maps ownership away, and on the many
// Linux desktops whose first user is 1000. It fails on a CI runner (uid 1001)
// and on any hardened host that runs deploys as a service account — as
// `EACCES: mkdir '/bundle/node_modules'` for the install, and as functions that
// silently fail to load for the stitch.
//
// So: if the mount cannot be written, work from a copy the container owns. A
// bundle is compiled output — small, and read-only as far as the project is
// concerned — so copying it costs a moment at boot and nothing after.
//
// Deliberately not the alternatives:
//   - `chown`/`chmod` on the mount would need root, which this image gives up
//     on purpose, and would rewrite the ownership of the operator's own files;
//   - `NODE_PATH` does not apply to ESM, and a bundle is ESM;
//   - installing to `/node_modules` (which Node's upward walk from `/bundle`
//     does reach) leaves the stitch in step 2b still writing to the mount.
if (!FETCH_MODE && !ZERO_CODE_MODE) {
    // A real write, not `fs.accessSync(BUNDLE, W_OK)`.
    //
    // `access` is advisory, and here it is simply wrong: over a Docker Desktop
    // bind mount a directory with mode 555 owned by this very uid still answers
    // "writable", and the truth only arrives later as npm's `EACCES`. Node's own
    // documentation says not to check with `access` before writing, for exactly
    // this reason. So the probe is the thing itself.
    let writable = true;
    const probe = path.join(BUNDLE, ".corabase-write-probe");
    try {
        fs.mkdirSync(probe);
        fs.rmdirSync(probe);
    } catch {
        writable = false;
    }

    if (!writable) {
        // Beside the runtime, which is already owned by `node`.
        const workingCopy = path.join(path.dirname(fileURLToPath(import.meta.url)), "bundle");
        log(`${BUNDLE} is not writable by this container; working from a copy at ${workingCopy}`);
        try {
            // `force: false` on a re-run would throw on the existing tree; a
            // restarted container should get a fresh copy of what is mounted
            // now, not last boot's.
            fs.rmSync(workingCopy, { recursive: true, force: true });
            fs.cpSync(BUNDLE, workingCopy, { recursive: true, dereference: false });
            bundleDir = workingCopy;
        } catch (err) {
            fail(
                `${BUNDLE} is not writable by this container, and copying it to ${workingCopy} failed: ${err.message}`,
                "Mount the bundle with ownership this container can write (it runs as uid 1000), " +
                "or pre-install its dependencies on the host and mount it read-only."
            );
        }
    }
}

// ── 2. Dependencies the project declared ─────────────────────────────────────
//
// The image ships the engine; a project's own dependencies travel with its
// bundle. Installing them here — rather than baking them into the image — is
// what keeps one image able to run every project.
const bundlePackageJson = path.join(bundleDir, "package.json");
const bundleModules = path.join(bundleDir, "node_modules");
const bundleInstallPending = path.join(bundleDir, INSTALL_PENDING_FILE);

// Skipped entirely in fetch mode: there is nothing here yet, and the runtime
// runs the same install — same flags, same dedupe — once it has unpacked.
//
// A `node_modules` left by an install that never finished is not a reason to
// skip: it is started over.
const installUnfinished = fs.existsSync(bundleInstallPending);
if (!FETCH_MODE && !ZERO_CODE_MODE && fs.existsSync(bundlePackageJson) && (!fs.existsSync(bundleModules) || installUnfinished)) {
    let declared = {};
    try {
        declared = JSON.parse(fs.readFileSync(bundlePackageJson, "utf8")).dependencies ?? {};
    } catch {
        declared = {};
    }

    if (Object.keys(declared).length > 0) {
        log(`installing ${Object.keys(declared).length} bundle dependencies…`);
        // `--ignore-scripts` is deliberate. A managed bundle has already passed
        // intake, which REJECTS native dependencies — so nothing here legitimately
        // needs a compile or install step. What install scripts remain are
        // third-party binary downloaders (e.g. `@ariga/atlas`, pulled in only by
        // the driver's *CLI*, never used by the runtime) and the occasional
        // postinstall — both pure liability at boot: they make a tenant start
        // depend on some external binary host being up and having a build for this
        // arch, and they are exactly where a malicious transitive dep would run.
        // Skipping them makes the boot hermetic, and is safe precisely because the
        // no-native-deps rule guarantees nothing needs them.
        if (installUnfinished) {
            log("the last dependency install in this bundle did not finish; reinstalling");
            fs.rmSync(bundleModules, { recursive: true, force: true });
        }
        fs.writeFileSync(bundleInstallPending, "");
        const result = spawnSync(
            "npm",
            ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"],
            { cwd: bundleDir, stdio: "inherit" }
        );
        if (result.status !== 0) {
            fail(
                "Installing the bundle's dependencies failed.",
                "Pre-install them into the bundle at build time, or bake them into a derived image."
            );
        }
        fs.rmSync(bundleInstallPending, { force: true });
    }
}

// ── 2b. Exactly one copy of the framework, and never zero ────────────────────
//
// `@corabase/server` has to be resolvable from inside `/bundle`, because every
// custom function and cron file begins `import { defineFunction } from
// "@corabase/server"`. Node resolves that by walking up from the importing
// file — `/bundle/backend/functions/node_modules`, `/bundle/backend/node_modules`,
// `/bundle/node_modules` — and never reaches this image's `/app/node_modules`.
//
// There are two ways for that to be wrong, and this step handles both. It used
// to handle only the first.
//
// TOO MANY: the install above can leave a SECOND copy inside
// `/bundle/node_modules` — `@corabase/server` arrives that way as a transitive
// dependency of `@corabase/cms` and `@corabase/server-postgres`, which many
// projects declare.
//
// That is not merely wasteful, it is a silent, total breakage of custom
// functions. Every function imports `defineFunction` from `@corabase/server`,
// so it resolves the BUNDLE's copy — a different module instance from the one
// `runFromBundle` boots below. The framework singleton initialized down there is
// invisible up here, so `rebase.data`, `rebase.dataAsAdmin` and `rebase.storage`
// throw "server not initialized yet" on every request, in a process that is
// otherwise perfectly healthy and reports itself ready. (Seen in production as
// every `doc-content` route 500ing while `/api/data/*` served fine.)
//
// Replacing the duplicate with a symlink to the image's copy collapses the two
// back into one module instance, because Node resolves a module's identity by
// its real path. It is also the honest version of what was already true: the
// image's copy is the one that boots and owns the process, so a bundle pinning a
// different version was never actually running that version — it just got a
// second, dead one alongside it.
//
// NONE AT ALL: and this is the common case, not the exotic one. `cora build`
// does not declare `@corabase/server` in the bundle's package.json — correctly,
// since declaring it is what produces the duplicate above — so a bundle whose
// dependencies do not happen to drag it in transitively has no copy anywhere
// under `/bundle`. The reference app is exactly that: four declared
// dependencies, none of them the framework.
//
// The old code read `lstatSync(inBundle)` and `continue`d when it threw, so
// "absent" was silently treated as "nothing to do". The result was that EVERY
// function and cron file failed to load with `Cannot find package
// "@corabase/server"`, the routes 404'd, and the container reported itself
// healthy — the runtime itself was fine, and only a WARNING in the boot log
// distinguished a project whose functions worked from one where none did.
//
// So the link is created when it is missing, not merely repaired when it is
// duplicated. That is what makes the contract in this file true: the image
// supplies `@corabase/server` to the bundle.
//
// This list must match `RUNTIME_PROVIDED` in `packages/cli/src/bundle.ts`, and
// `tooling/scripts/test/runtime-provided.test.mjs` fails if it drifts. The bundler
// STRIPS these from the bundle's declared dependencies on the promise that the
// image supplies them; if the two lists disagree, the bundler removes something
// nothing then provides, and every file importing it fails to load. That is not
// hypothetical — the lists disagreed by four packages, and the bundle's own
// package.json is the evidence: it declares four dependencies, none of them
// `@corabase/*`, while its function and cron files import them by name.
//
// NOT every package the image happens to ship, though. The image installs the
// narrow set of dependencies the runtime itself needs, while a bundle's `npm
// install` resolves each package's FULL dependency tree — so pointing a package
// at the image's copy risks pointing it at a tree that is missing something.
// `@corabase/server-postgres` is the proof and stays off both lists: the
// image's copy long had no `chokidar`, and redirecting it took the database
// driver down and crash-looped the pod. A project declares its own driver, and
// the bundle installs it.
//
// In FETCH_MODE this loop is skipped and the same stitch happens in
// `packages/server/src/boot/fetch-bundle.ts`, after the bundle has been
// downloaded and installed — running it here would dedupe an empty directory.
// That file must carry this same list, and `runtime-provided.test.mjs` checks
// it does.
// `zod` is not a @corabase package and belongs here anyway.
//
// The runtime exports `loadEnv`, whose `extend` option takes a zod schema and
// calls `.parse()` on it. When the bundle carries its own zod, that schema is
// built from a DIFFERENT zod than the one doing the parsing, and every field
// carrying a `.default()` is rejected — so a managed deploy came up, reported
// success, and ran zero crons. The image installs zod (see
// infra/docker/server.Dockerfile); naming it here is what makes the bundle's
// copy collapse onto it.
//
// `hono` and `@hono/node-server` for the reason the framework packages are
// here. The bundler strips them as image-provided, so nothing installs them
// into /bundle, and a function written as a plain Hono app —
// `import { Hono } from "hono"` — failed to load with "Cannot find package"
// and its route answered 404. Linking the image's copy is also what makes it
// the SAME hono the server's duck-typing loader checks against.
const RUNTIME_PROVIDED = [
    "@corabase/server",
    "@corabase/types",
    "@corabase/client",
    "@corabase/common",
    "@corabase/utils",
    "zod",
    "hono",
    "@hono/node-server"
];

const imageModules = path.join(path.dirname(fileURLToPath(import.meta.url)), "node_modules");

// Each framework package is also linked under its name before the rename to
// Corabase (2026-11-30): a bundle built by an older CLI imports
// `@rebasepro/server`, and must land on the same copy as `@corabase/server`.
const LEGACY_SCOPE = "@rebasepro/";
const RUNTIME_LINKS = RUNTIME_PROVIDED.flatMap((pkg) => pkg.startsWith("@corabase/")
    ? [[pkg, pkg], [pkg, LEGACY_SCOPE + pkg.slice("@corabase/".length)]]
    : [[pkg, pkg]]);

/** Whether the link at `link` resolves to `target`'s real path. False when it dangles. */
function linksTo(link, target) {
    try {
        return fs.realpathSync(link) === fs.realpathSync(target);
    } catch {
        return false;
    }
}

for (const [providedName, pkg] of (FETCH_MODE || ZERO_CODE_MODE) ? [] : RUNTIME_LINKS) {
    const provided = path.join(imageModules, providedName);
    const inBundle = path.join(bundleDir, "node_modules", pkg);

    // Nothing to do unless the image actually provides it.
    if (!fs.existsSync(provided)) continue;

    let stat = null;
    try {
        stat = fs.lstatSync(inBundle);
    } catch {
        // Absent. Not "nothing to do" — this is the case that breaks functions.
    }

    // Already a symlink to this image's copy: this fix, re-applied on a
    // restart. A link that resolves anywhere else is stale — dangling, because
    // another image left it, or into another tree — and is relinked: skipping
    // it would leave every import of the package failing, or loading a second
    // copy.
    if (stat?.isSymbolicLink() && linksTo(inBundle, provided)) continue;

    try {
        if (stat?.isSymbolicLink()) {
            fs.unlinkSync(inBundle);
        } else if (stat) {
            fs.rmSync(inBundle, { recursive: true, force: true });
        } else {
            // The scope directory may not exist either, on a bundle that
            // installed nothing scoped.
            fs.mkdirSync(path.dirname(inBundle), { recursive: true });
        }
        fs.symlinkSync(provided, inBundle, "dir");
        log(stat?.isSymbolicLink()
            ? `relinked ${pkg} → the runtime's own copy (the link there resolved elsewhere)`
            : stat
                ? `deduped ${pkg} → the runtime's own copy`
                : `linked ${pkg} → the runtime's own copy, so functions can import it`, { package: pkg });
    } catch (err) {
        // Non-fatal on purpose: a project with no custom functions and no crons
        // is unaffected, and refusing to boot over it would turn a degraded
        // deploy into an outage. Loud, because the degradation is subtle — the
        // process is healthy either way, and only the boot log says which.
        warn(
            `could not link ${pkg} into the bundle (${err.message}). ` +
            "Custom functions and cron jobs will fail to load with \"Cannot find package\", " +
            "or — if the bundle carries its own copy — with \"server not initialized yet\".",
            { package: pkg }
        );
    }
}

// ── 3. Schema ────────────────────────────────────────────────────────────────
//
// The runtime creates its auth tables at boot and, on `ensure`, additively
// creates any collection tables, columns and enum types the database is missing.
// Additive means additive: it never drops, narrows or rewrites anything, so it
// is safe to run unattended on every start and re-running it is a no-op.
//
// `push` remains unsupported here, deliberately. It once shelled out to the
// driver's schema CLI — TypeScript, not exported as a subpath, so it was never
// reachable and the container crash-looped forever behind a restart policy. But
// the real objection outlived the bug: a full push computes a diff and will
// happily `DROP COLUMN`, and a container restart must never be able to destroy a
// production column as a side effect of rescheduling.
//
// So destructive schema changes stay where they can be reviewed: `cora db
// push` from a checkout or CI, with the destructive-change gate and a backup in
// reach. `none` opts out of even the additive step for collections; the auth
// tables are still kept current. `CORABASE_PROVISION=false`, which the runtime
// validates, opts out of everything.
const migrateMode = process.env.CORABASE_MIGRATE_ON_BOOT || "ensure";

if (!["none", "ensure"].includes(migrateMode)) {
    if (migrateMode === "push") {
        fail(
            "CORABASE_MIGRATE_ON_BOOT=push is not supported by the runtime image.",
            "The default, `ensure`, already creates missing tables, columns and enum types " +
            "additively. For a change that DROPS or rewrites something, run `cora db push` from " +
            "a checkout or CI — it dry-runs the change, refuses destructive ones without " +
            "confirmation, and can take a backup first. Set CORABASE_MIGRATE_ON_BOOT=ensure to boot."
        );
    }
    fail(`CORABASE_MIGRATE_ON_BOOT must be "none" or "ensure" (got "${migrateMode}").`);
}

// ── 4. Run ───────────────────────────────────────────────────────────────────
// The resolve cache goes in before the server is imported, so the server's own
// module graph resolves through it as well as the bundle's. Without it, Node
// re-parses drizzle-orm's 177 KB package.json for every file of drizzle it
// loads, and the boot grows the heap to several times what it keeps.
const { installEsmResolveCache } = await import("@corabase/server/esm-resolve-cache");
installEsmResolveCache();
// Imported rather than spawned so this process *is* the server: signals arrive
// directly and graceful shutdown works without forwarding anything.
const { runFromBundle } = await import("@corabase/server");
// No `bundleDir` in fetch mode: `bootFromBundle` reads it as "a bundle is
// already located" and skips the download that has not happened yet.
//
// `bundleFallbackDir` is different: it is consulted ONLY if the download
// throws. Passing the same path as `bundleDir` would suppress the fetch; this
// keeps the fetch first and keeps the tree we already have as a last resort.
await runFromBundle(
    ZERO_CODE_MODE
        ? { zeroCode: true }
        : FETCH_MODE
            ? (ON_DISK ? { bundleFallbackDir: bundleDir } : {})
            : { bundleDir }
);
