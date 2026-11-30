/**
 * `corabase cloud deploy` and `corabase cloud logs`.
 *
 * `deploy` triggers the control-plane `deploy` function, then tails the build
 * logs from the deployment record until it succeeds or fails. `logs` shows the
 * latest build log, or runtime logs with `--runtime`.
 *
 * There are three deploys behind the one verb, and which one runs depends on the
 * flags: `--bundle` builds and uploads a managed bundle, `--source .` uploads
 * this directory as a build context, and the bare form uploads nothing and asks
 * the control plane to rebuild what it already holds. That last one is the
 * dangerous one — see `planBareDeploy`.
 *
 * `--preview` is the bundle deploy aimed somewhere else: the same build and
 * upload, triggered through the `previews` function so it is served on an
 * address of its own and production is never touched. See `previews.ts`.
 */
import arg from "arg";
import chalk from "chalk";
import fs from "fs";
import path from "path";
import { durationBucket, recordEvent } from "../../telemetry";
import {
    requireClient,
    projectLabel,
    resolveProjectRef,
    parseCloudArgs,
    colorStatus,
    emit,
    isJsonMode,
    printJson,
    fail,
    freshAccessToken,
    warn,
    reportError,
    resolveTimeoutMs,
    note,
    fetchTenantBaseDomain,
    projectHost,
    type CloudClient,
    billingAccountIdOf
} from "./context";
import { latestDeployment, fmtDate } from "./projects";
import { deployFrameworkVersion, driftSentence, readFrameworkDrift } from "./framework-drift";
import { appKeyPayload, mintMissingAppKey, reportMintedAppKey } from "./init";
import {
    readBundleManifest,
    packBundleForUpload,
    uploadBundle,
    bundleDeployBody,
    bundleCommit,
    declaredAppsFrom,
    deployHostsFrom,
    pendingHostNotices,
    type DeployHost
} from "./bundle-deploy";
import {
    bundleApps,
    sourceBuildApps,
    deployHosts,
    checkLive,
    deploySummaryLines,
    liveVerdict,
    failureLine,
    failureHint,
    failureReason,
    DEFAULT_LIVE_TIMEOUT_MS,
    consoleSignInUrl,
    signInLine,
    storageOffNotice,
    type DeployedApp,
    type LiveCheck
} from "./deploy-summary";
import { readAuthConfig, resolveBlockedState } from "./resources";
import { listContextFiles, MAX_SOURCE_UPLOAD_BYTES, packSource, prepareRebuildSource, type RebuildSource } from "./rebuild-source";
import {
    PREVIEW_DEPLOYMENTS_COLLECTION,
    PREVIEWS_FUNCTION,
    isPreviewsUnavailable,
    normalizePreviewName,
    previewFrom,
    previewCost,
    previewCostLines,
    previewLines,
    triggerPreview,
    type Preview,
    type PreviewCost
} from "./previews";
import { resolveTail, SERVER_MAX_TAIL_LINES, type TailLimit } from "./debug";
import {
    describeEvent,
    fetchRuntimeLogsPage,
    filterThenTail,
    followRuntimeLogs,
    lineLevel,
    paintLine,
    parseLevelFlag,
    parseSinceFlag,
    recordFilter,
    renderLine,
    SERVER_DEFAULT_TAIL_LINES,
    type FollowSink,
    type LogRecord,
    type RuntimeLogsPage,
    type RuntimeLogsQuery
} from "./runtime-logs";
import { buildBundle, UNVENDORED_COST, unvendoredReason } from "../../bundle";
import { buildAssetApp } from "../build";
import { foldableApps, foldFrontendIntoBundle } from "../../fold-static";
import { checkStaticSyntax, formatSyntaxErrors, type StaticSyntaxError } from "../../static-syntax-check";
import { loadManifest, findBackendApp, formatAppAddress, resolveBackendPaths, selectDeployApp } from "../../manifest";
import { legacyCollectionsDir, legacyLayoutRefusal, MIGRATE_COMMAND } from "../../utils/legacy-layout";
import { BUNDLE_FORMAT_VERSION } from "@corabase/types";
import { findProjectRoot, requireProjectRoot } from "../../utils/project";
import { withTempArchive } from "../../utils/temp-archive";
import { missingDependenciesHint } from "../../utils/missing-dependencies";
import { deriveOptionsFor, deriveResourceGraph } from "../../resources/derive";
import type { RebaseAppConfig, RebaseBackendAppConfig, RebaseProjectManifest, RebaseStaticAppConfig } from "@corabase/types";

interface Deployment {
    id: string | number;
    status?: string;
    logs?: string;
    createdAt?: string;
}

/**
 * What the control plane says about the deployment holding the lock, when it
 * refuses a trigger. Absent on control planes older than that change.
 */
interface BlockingDeployment {
    id?: string;
    createdAt?: string | null;
    status?: string | null;
    triggerSource?: string;
    /**
     * Whether the same user triggered the blocking deployment. Never that it
     * is this trigger's own: a replay of that is answered 200 `deduplicated`.
     */
    mine?: boolean;
}

const POLL_INTERVAL_MS = 1500;
const POLL_TIMEOUT_MS = 15 * 60 * 1000; // 15 min hard stop
/** How long a follow keeps retrying a status it cannot read before it says so. */
const UNREADABLE_STATUS_MS = 60 * 1000;

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

/**
 * Package `sourceDir` into a gzipped tarball at `tarPath`.
 *
 * What goes in is {@link listContextFiles}: `.gitignore` read the way git reads
 * it, `.rebaseignore` beside it, and never an env file, a database dump or the
 * CLI's local state, whatever either says. The control plane keeps the archive
 * as the project's source, so this is the last point anything can be kept back.
 */
async function createSourceTarball(sourceDir: string, tarPath: string): Promise<void> {
    const dir = path.resolve(sourceDir);
    if (!fs.existsSync(dir)) fail(`Source directory not found: ${dir}`);

    try {
        const files = listContextFiles(dir);
        await packSource({ root: fs.realpathSync(dir), files }, tarPath);
    } catch (e) {
        fail(`Failed to package source: ${e instanceof Error ? e.message : String(e)}`);
    }
}

/**
 * The `@corabase/*` version this source directory actually resolves.
 *
 * Recorded on the deployment so a row in Deployment History says which
 * framework build shipped. Nothing else on the platform knows: an app that
 * links the framework locally pins it at package time, and a silent bump is
 * invisible afterwards — it has already cost one debugging session.
 *
 * `@corabase/server` first, because that is what the deployed backend runs;
 * `@corabase/client` is the fallback for a frontend-only bundle. Resolution is
 * a plain walk up from the source directory rather than `require.resolve`,
 * which would answer for the CLI's own install tree instead of the app's.
 *
 * Best effort by construction: a version that cannot be read is simply not
 * recorded. Nothing about a deploy should fail over a bookkeeping string.
 */
function resolveFrameworkVersion(sourceDir: string): string | undefined {
    let dir = path.resolve(sourceDir);
    for (;;) {
        for (const pkg of ["@corabase/server", "@corabase/client"]) {
            try {
                const manifest = path.join(dir, "node_modules", ...pkg.split("/"), "package.json");
                const version = (JSON.parse(fs.readFileSync(manifest, "utf8")) as { version?: unknown }).version;
                if (typeof version === "string" && version.trim() !== "") return version.trim();
            } catch {
                /* not here — keep walking */
            }
        }
        const parent = path.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
    }
}

/**
 * A progress line for a human — dropped entirely in JSON mode.
 *
 * Progress is not a result. In JSON mode stdout carries the one result value
 * and nothing else, so every unguarded `console.log` on a deploy path was a
 * line printed in front of the JSON, breaking the parser meant to read it.
 * Warnings are the other half of this rule and go the other way: they are
 * `warn`, which prints in every mode, to stderr. See `warn` in `context.ts`.
 */
function progress(line: string): void {
    if (!isJsonMode()) console.log(line);
}

/**
 * The token for one of the raw uploads below, read as it is sent.
 *
 * They are plain `fetch` calls, which never refresh a session the way the
 * SDK's own requests do, and each is sent after work that can outlive a token:
 * a type check and a build, or packing a large directory. Read once at the
 * start, the token had lapsed by then, the upload was refused with a 401, and
 * the build was thrown away.
 */
async function uploadToken(client: CloudClient, url: string): Promise<string> {
    try {
        return await freshAccessToken(client);
    } catch {
        fail(
            `Your session for ${url} has expired.`,
            "Run `corabase cloud login` to sign in again, then deploy again.",
            "session_expired"
        );
    }
}

/** Upload a build-context tarball; returns the opaque `source` ref for deploy. */
async function uploadSource(url: string, token: string, projectId: string, tarPath: string): Promise<string> {
    const bytes = fs.readFileSync(tarPath);
    const sizeMb = (bytes.length / 1024 / 1024).toFixed(1);
    if (bytes.length > MAX_SOURCE_UPLOAD_BYTES) {
        fail(
            `Source context is ${sizeMb} MB — the upload cap is ${Math.round(MAX_SOURCE_UPLOAD_BYTES / 1024 / 1024)} MB.`,
            "Trim the build context: exclude sourcemaps (*.map), build output and large assets via .rebaseignore or .gitignore."
        );
    }
    progress(chalk.gray(`  Uploading source (${sizeMb} MB)...`));
    const res = await fetch(`${url}/api/functions/deploy/upload?projectId=${encodeURIComponent(projectId)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`,
"Content-Type": "application/gzip" },
        body: bytes
    });
    if (!res.ok) {
        const body = await res.text().catch(() => "");
        fail(`Source upload failed (${res.status}): ${body || res.statusText}`);
    }
    const data = (await res.json()) as { source?: string };
    if (!data.source) fail("Upload endpoint did not return a source reference.");
    return data.source;
}

/**
 * Build, upload and deploy a project as a managed bundle.
 *
 * Builds the backend app into `dist-bundle` (unless one is pointed at with
 * `--bundle-dir`), packs it with the dependency tree the build vendored into it,
 * uploads it, and triggers a deploy carrying the manifest so the control plane
 * can validate intake fast.
 */
async function deployBundle(opts: {
    client: CloudClient;
    url: string;
    projectId: string;
    projectRef: string;
    bundleDir?: string;
    message?: string;
    /** Which app to deploy, when this repository declares more than one. */
    appName?: string;
    /** Compile without type checking, exactly as `corabase build` does. */
    skipTypeCheck?: boolean;
    /** Keep the committed Drizzle schema rather than regenerating it, as `corabase build --skip-schema` does. */
    skipSchema?: boolean;
    /** Leave the static apps out of the backend bundle, as `corabase build --no-static` does. */
    noStatic?: boolean;
    /** Parse the static apps' JavaScript before uploading. Default on; `--no-verify` off. */
    verify: boolean;
    /** Follow the deployment to a terminal state. Default on; `--no-follow` off. */
    follow: boolean;
    /** Ceiling on the follow, in milliseconds. */
    timeoutMs: number;
    /** How long to wait for the new version to answer, in milliseconds; 0 skips the check. */
    liveTimeoutMs: number;
    /** Upload the project's source beside a backend bundle. Default on; `--no-source` off. */
    uploadSource: boolean;
    /** `--allow-downgrade`: deploy a bundle built on an older release than the project runs. */
    allowDowngrade: boolean;
    /** When the command started, for the `cli.deploy` event's duration. */
    startedAt: number;
    /** `--preview`: serve this build on a preview address instead of production. */
    preview?: PreviewRequest;
}): Promise<void> {
    // Nothing here reads client/url/projectId/projectRef any more: everything
    // that needs them is reached through `uploadAndTrigger({ ...opts })`, which
    // takes the whole object. Destructuring them anyway is four values computed
    // and dropped.
    const projectRoot = requireProjectRoot();

    let bundleDir = opts.bundleDir
        ? path.resolve(process.cwd(), opts.bundleDir)
        : path.join(projectRoot, "dist-bundle");
    let releaseBuild: (() => void) | undefined;

    // Build the bundle unless the caller pointed at a prebuilt one.
    if (!opts.bundleDir) {
        // Every refusal before the build goes through `fail`: a throw reached
        // stdout in JSON mode as nothing at all.
        let loaded: ReturnType<typeof loadManifest>;
        try {
            loaded = loadManifest(projectRoot);
        } catch (err) {
            fail(err instanceof Error ? err.message : String(err), undefined, "invalid_manifest");
        }

        // Which app, decided once and by the manifest. A repository declares
        // apps and a project owns them, so a repository holding only an admin
        // panel is an ordinary thing rather than a repository with a missing
        // backend — which is what this used to call it, refusing the deploy.
        let target: { name: string; app: RebaseAppConfig };
        try {
            target = selectDeployApp(loaded.manifest, opts.appName);
        } catch (err) {
            fail(err instanceof Error ? err.message : String(err));
            return;
        }

        if (target.app.type === "static" && opts.noStatic) {
            fail(
                `--no-static leaves a backend's frontend out of its bundle, and "${target.name}" is a static app: ` +
                    "its bundle is nothing but its frontend.",
                "Deploy it without --no-static.",
                "usage"
            );
        }

        const standalone = target.app.type === "static" ? standaloneStaticRefusal(target.name, target.app) : undefined;
        if (standalone) fail(standalone.message, standalone.hint, "usage");

        if (target.app.type === "static") {
            // A static app deploys through the identical path — upload, trigger,
            // same endpoint — and differs only in what it builds and in the
            // `kind` its manifest carries. The control plane routes on that.
            progress(chalk.gray(`  Building static app "${target.name}"...`));
            let staticDir: string | undefined;
            try {
                staticDir = await buildAssetApp(
                    projectRoot,
                    target.name,
                    target.app,
                    loaded.manifest.corabase,
                    undefined,
                    { quietStdout: isJsonMode() }
                );
            } catch (err) {
                fail(err instanceof Error ? err.message : String(err));
            }
            if (!staticDir) {
                fail(
                    `App "${target.name}" produced no bundle.`,
                    "A static app needs both a `build` command and an `output` directory in corabase.json."
                );
                return;
            }
            bundleDir = staticDir;
            if (opts.verify) verifyStaticOutput(projectRoot, [{ name: target.name,
output: target.app.output }]);
            await uploadAndTrigger({ ...opts,
projectRoot,
bundleDir,
appName: target.name });
            return;
        }

        // Before the build and long before the upload: the platform refuses a
        // bundle built from config/collections only once it has all of it.
        if (target.app.type === "backend") {
            const tablesDir = resolveBackendPaths(target.app, projectRoot).tables;
            const legacy = legacyCollectionsDir(projectRoot, tablesDir);
            if (legacy) {
                const refusal = legacyLayoutRefusal(legacy, tablesDir);
                fail(refusal.message, refusal.hint, "legacy_layout");
            }
        }

        progress(chalk.gray("  Building bundle..."));
        // `target` is decided above, by the manifest. Naming it `backend` here
        // is what the rest of this block reads.
        const backend = { name: target.name,
app: target.app as RebaseBackendAppConfig };

        // Same derivation `corabase build` does, and fatal for the same reason: a
        // bundle whose manifest is missing a bucket the code declares deploys
        // into a tenant with nothing provisioned for it. After `backend` on
        // purpose — the schema directory it reads comes from that app.
        const { graph: resourceGraph, issues: resourceIssues } = await deriveResourceGraph(
            deriveOptionsFor(projectRoot, backend.app)
        );
        if (resourceIssues.length > 0) {
            fail(
                `${resourceIssues.length} problem(s) in the declared resources:\n` +
                    resourceIssues.map(i => `  ${i.path}  ${i.message}`).join("\n"),
                missingDependenciesHint(resourceIssues.map(i => i.message), projectRoot),
                "build_failed"
            );
        }
        // A build that fails is the deploy's answer, in either output mode: in
        // JSON mode an error thrown past here reached stdout as nothing at all.
        let result: Awaited<ReturnType<typeof buildBundle>>;
        try {
            result = await buildBundle({
                projectRoot,
                appName: backend.name,
                app: backend.app,
                runtimeRange: loaded.manifest.corabase,
                resources: resourceGraph,
                skipTypeCheck: opts.skipTypeCheck,
                skipSchema: opts.skipSchema,
                log: (m: string) => progress(chalk.gray(m)),
                quietStdout: isJsonMode()
            });
        } catch (err) {
            fail(err instanceof Error ? err.message : String(err), undefined, "build_failed");
        }
        bundleDir = result.outDir;
        releaseBuild = result.release;

        /* Fold the frontend in, exactly as `corabase build` does. This path builds
           its own bundle, so without the same step a deploy shipped a bundle with
           no site in it — the managed pod then served the API perfectly and 404'd
           every page, which is precisely the failure folding exists to prevent.
           Two callers producing the same artefact have to share the step that
           completes it, and the same way out of it: `--no-static`. */
        if (!opts.noStatic) {
            try {
                const folded = await foldFrontendIntoBundle({
                    projectRoot,
                    manifest: loaded.manifest,
                    bundleDir,
                    log: (m: string) => progress(m),
                    quietStdout: isJsonMode()
                });
                for (const outcome of folded) {
                    progress(chalk.gray(
                        `  folded ${outcome.appName} in (${outcome.fileCount} file(s), served at ${formatAppAddress(outcome)})`
                    ));
                }
            } catch (err) {
                fail(
                    err instanceof Error ? err.message : String(err),
                    "Fix the frontend build, or pass --no-static to deploy the API alone."
                );
            }
            if (opts.verify) verifyStaticOutput(projectRoot, foldableApps(loaded.manifest).apps);
        }

        // After the frontend's build, whose output would scroll it away. This
        // bundle deploys as cleanly as a vendored one, so nothing later says it.
        const unvendored = unvendoredReason(result);
        if (unvendored) warn(`Dependencies not bundled: ${unvendored}`, UNVENDORED_COST);
    }

    await uploadAndTrigger({ ...opts,
projectRoot,
bundleDir,
onPacked: releaseBuild });
}

/** Printed under a successful deploy: the way back, where it is needed. */
export const ROLLBACK_HINT = "Something wrong? `corabase cloud rollback` puts the previous deployment back.";

/**
 * The same line for a static app deployed on its own. Its deployment records
 * no bundle, so the control plane has nothing to roll back to (see the
 * "Roll back" section of the cloud deployment docs). Pointing at
 * `rollback` here would restore the backend instead, or refuse.
 */
export const STATIC_UNDO_HINT =
    "Something wrong? A static app deployed on its own cannot be rolled back yet: deploy its last good version again.";

/**
 * Stop the deploy on a syntax error in a static app's output, before anything
 * is uploaded. See `checkStaticSyntax`.
 *
 * A static app's files are served as they are, so a broken script that no
 * bundler ever parsed went live and took the page down with it. Nothing on the
 * way said so: the build "succeeded" by copying it, and the deploy succeeded
 * by uploading it. `--no-verify` is the way past for a file the check gets
 * wrong.
 */
/**
 * Why a static app cannot be deployed on its own, or `undefined` when it can.
 *
 * A static app deployed alone is served by a process with no functions, so
 * routes to custom functions would have nothing to call: the runtime refuses
 * to boot such a bundle, and an older one would answer every routed path with
 * the app's index.html. Deploying the backend folds the app in, and that one
 * process serves the app, its routes and the functions together.
 *
 * `redirects` and `cleanUrls` are refused for the same reason from the other
 * side: Corabase Cloud serves a static app deployed on its own from its static
 * hosting, which applies neither, so the deploy would succeed and every old
 * URL and clean address would answer 404. The runtime the backend's bundle
 * boots applies both.
 */
export function standaloneStaticRefusal(
    name: string,
    app: RebaseStaticAppConfig
): { message: string; hint: string } | undefined {
    if (app.routes?.length) {
        return {
            message: `"${name}" routes ${app.routes.map(route => route.path).join(", ")} to custom functions, ` +
                "and a static app deployed on its own has no functions to call.",
            hint: "Deploy the project's backend instead: its bundle folds this app in, and one process serves both."
        };
    }
    const unserved = [
        ...(app.redirects?.length ? ["redirects"] : []),
        ...(app.cleanUrls === true ? ["cleanUrls"] : [])
    ];
    if (unserved.length === 0) return undefined;
    return {
        message: `"${name}" declares ${unserved.join(" and ")}, which Corabase Cloud's static hosting does not apply ` +
            "to a static app deployed on its own.",
        hint: "Deploy the project's backend instead: its bundle folds this app in, and the runtime serving it applies " +
            `${unserved.join(" and ")}.`
    };
}

export function verifyStaticOutput(projectRoot: string, apps: { name: string; output?: string }[]): void {
    const errors: StaticSyntaxError[] = [];
    let checked = 0;
    for (const app of apps) {
        if (!app.output) continue;
        const dir = path.join(projectRoot, app.output);
        if (!fs.existsSync(dir)) continue;
        const report = checkStaticSyntax(dir, projectRoot);
        checked += report.checked;
        errors.push(...report.errors);
    }
    if (errors.length > 0) {
        fail(
            `${errors.length === 1 ? "A syntax error" : `${errors.length} syntax errors`} in the static output, `
                + "so nothing was deployed:\n"
                + formatSyntaxErrors(errors).map(line => `      ${line}`).join("\n"),
            "Fix it and deploy again, or pass --no-verify to deploy anyway.",
            "syntax_error"
        );
    }
    if (checked > 0) progress(chalk.gray(`  Syntax-checked ${checked} script(s) in the static output.`));
}

/**
 * Pack a built bundle, upload it, and trigger the deploy.
 *
 * Shared by every managed deploy, whichever kind of app produced the bundle: a
 * backend and a static app differ in what is built and in the `kind` their
 * manifest carries, and in nothing after that. Keeping one tail is what makes
 * that true rather than nearly true — the folding step was once missing from
 * one of two callers producing the same artifact, and the deploy shipped a
 * bundle with no site in it.
 */
async function uploadAndTrigger(opts: {
    client: CloudClient;
    url: string;
    projectId: string;
    projectRef: string;
    /**
     * The directory holding `corabase.json`. Everything about the project — its
     * declared apps, its commit, its source — is read from here, never from
     * the working directory, which may be `backend/` or anywhere else inside it.
     */
    projectRoot: string;
    bundleDir: string;
    message?: string;
    appName?: string;
    follow: boolean;
    timeoutMs: number;
    liveTimeoutMs: number;
    uploadSource: boolean;
    allowDowngrade: boolean;
    /** When the command started, for the `cli.deploy` event's duration. */
    startedAt: number;
    /** `--preview`: serve this build on a preview address instead of production. */
    preview?: PreviewRequest;
    /** Called once the archive is written, and the build's directory is free to be rebuilt. */
    onPacked?: () => void;
}): Promise<void> {
    const { client, url, projectId, projectRef, projectRoot, bundleDir } = opts;
    let manifest: ReturnType<typeof readBundleManifest>;
    try {
        manifest = readBundleManifest(bundleDir);
    } catch (err) {
        fail(err instanceof Error ? err.message : String(err), undefined, "invalid_bundle");
    }
    // `cli.deploy`, recorded for a bundle deploy as for a source build: this is
    // the default deploy of every scaffold, and it recorded nothing.
    const record = (followed: boolean, status: string): Promise<void> => recordDeploy({
        followed,
        status,
        deduplicated: false,
        frameworkVersion: manifest.runtime?.builtAgainst,
        startedAt: opts.startedAt,
        projectRoot
    });

    // A `--bundle-dir` built by a CLI before 0.31, from config/collections. The
    // platform refuses it too, but only after the upload, and with a remedy for
    // the source rather than for the bundle in hand.
    if (manifest.bundleFormat < BUNDLE_FORMAT_VERSION) {
        fail(
            `${path.relative(process.cwd(), bundleDir) || "."} is a format-${manifest.bundleFormat} bundle, built from ` +
                `config/collections, and Corabase Cloud takes format ${BUNDLE_FORMAT_VERSION} (backend/schema). Nothing was uploaded.`,
            `In the project, run \`${MIGRATE_COMMAND}\`, commit, then \`corabase build\` with this CLI and deploy that bundle.`,
            "bundle_format_too_old"
        );
    }

    // Native modules cannot run on the managed runtime — the server rejects them
    // at intake anyway, but catching it here saves a pointless upload of a bundle
    // that cannot be deployed. Checked against the manifest, so it covers a
    // prebuilt `--bundle-dir` bundle just as much as one we just built.
    if (manifest.hooks?.native) {
        const names = (manifest.hooks.nativeModules ?? []).map(m => m.name).join(", ");
        fail(
            `This bundle depends on native modules${names ? ` (${names})` : ""}, which the managed runtime cannot run.`,
            "Remove the native dependency, or deploy on the custom runtime."
        );
    }

    // Pack + upload, into a directory of this run's own: see `withTempArchive`.
    let bundleId: string;
    try {
        bundleId = await withTempArchive("rebase-bundle", async (tarPath) => {
            const packed = await packBundleForUpload(bundleDir, tarPath, manifest);
            opts.onPacked?.();
            if (packed.modulesLeftOut) {
                warn(
                    "This bundle's dependencies would take it past the upload limit, so they were left out: " +
                    "each new instance installs them when it starts, which adds about a minute.",
                    "Shrink the declared dependencies to get that minute back."
                );
            }
            const sizeMb = (packed.bytes / 1024 / 1024).toFixed(1);
            progress(chalk.gray(`  Uploading bundle (${sizeMb} MB)...`));
            return uploadBundle(url, await uploadToken(client, url), projectId, tarPath);
        });
    } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
        return;
    }

    // Guarded for the same reason as the source-deploy banner below: the JSON
    // result on this path is printed to stdout too.
    if (!isJsonMode()) {
        console.log("");
        console.log(opts.preview
            ? `  🔍 Triggering a preview of ${chalk.bold(projectLabel(projectRef))}${opts.preview.name ? ` named ${chalk.bold(opts.preview.name)}` : ""} (schema ${manifest.schemaVersion}) — production is not touched...`
            : `  🚀 Triggering managed deployment for ${chalk.bold(projectLabel(projectRef))} (schema ${manifest.schemaVersion})...`);
    }

    // Tell the platform about every app this repo declares, not only the one
    // whose bundle is being uploaded. A deploy ships one app; the Apps page is
    // meant to show the set, and without this it only ever knew about the backend.
    let projectManifest: RebaseProjectManifest | undefined;
    try {
        projectManifest = loadManifest(projectRoot).manifest;
    } catch {
        // A project with no readable corabase.json still deploys; it just cannot
        // describe its other apps.
    }
    // Not for a preview: registering the declared apps, and the hostnames
    // they name, is a change to the production project.
    const declaredApps = opts.preview ? [] : declaredAppsFrom(projectManifest);

    // The source this bundle was built from, so a platform upgrade can rebuild
    // it on a newer release. A backend only: a static app's bundle is its
    // built files and nothing more, and has nothing to rebuild against.
    // Best effort — see `prepareRebuildSource`, which warns and returns null
    // rather than fail a deploy over it.
    let rebuildSource: RebuildSource | null = null;
    if (opts.preview) {
        // The stored source is what a platform upgrade rebuilds PRODUCTION
        // from. A preview's source replacing it would ship the preview to
        // production on the next rollout — nothing is uploaded for one.
    } else if (opts.uploadSource && manifest.kind !== "static" && await platformRebuildsOff(client, projectId)) {
        // The owner turned platform rebuilds off: the platform keeps no copy
        // of this app's source, so none leaves the machine. Asked before
        // packing anything; the control plane refuses the upload regardless.
        progress(chalk.gray(
            "  Platform rebuilds are off for this project, so its source is not uploaded " +
            "(turn them on with `corabase cloud settings set --platform-rebuilds on`)."
        ));
    } else if (opts.uploadSource && manifest.kind !== "static") {
        rebuildSource = await prepareRebuildSource({
            projectRoot,
            url,
            // Read after packing, just before the upload — see `uploadToken`. A
            // session that cannot be refreshed costs the source, as a warning.
            token: () => freshAccessToken(client),
            projectId,
            manifest: projectManifest,
            progress: (line) => progress(chalk.gray(line)),
            warn
        });
    }

    const body = bundleDeployBody({
        projectId,
        bundleId,
        manifest,
        app: opts.appName,
        message: opts.message,
        declaredApps,
        // Read here because here is the only place it exists: a bundle deploy
        // uploads a tarball, so nothing near the control plane has a repository
        // to ask. See `bundleCommit`.
        commit: bundleCommit(projectRoot),
        rebuildSource,
        allowFrameworkDowngrade: opts.allowDowngrade
    });

    if (opts.preview) {
        await triggerAndFollowPreview({ ...opts, body, record });
        return;
    }

    let deploymentId: string;
    let managed: boolean;
    let hosts: DeployHost[] | undefined;
    try {
        const res = await client.functions.invoke<{
            success: boolean;
            deployment: { id: string | number };
            managed?: boolean;
            hosts?: unknown;
        }>("deploy", body);
        if (!res?.deployment?.id) fail("Control plane did not return a deployment id.");
        deploymentId = String(res.deployment.id);
        managed = res.managed === true;
        hosts = deployHostsFrom(res);
    } catch (e) {
        // The same refusals as a source build, answered the same way: the
        // control plane sends both doors identical envelopes. This path used
        // to read only the intake code, so a 409 lost the blocking deploy's id
        // and the way to cancel it, and a 402 the way to billing.
        resolveTriggerFailure(e, "Managed deploy failed to start");
    }

    // Followed to a terminal state, like the source path beside it.
    //
    // This half used to stop at "deploy started" and print "track it with
    // `corabase cloud logs`", so `corabase cloud deploy` meant two different things
    // depending on which runtime the project happened to declare: on one path
    // it waited and the exit code was the verdict, on the other it returned 0
    // the moment the trigger was accepted — including for builds that went on
    // to fail. Every caller then wrote its own poll loop, with its own timeout,
    // against the same two fields this function already had in hand.
    //
    // One rule now: `deploy` follows unless told not to. `--no-follow` is that
    // instruction and keeps the old shape for anyone who wants it.
    const appsAt = (host: string | undefined): DeployedApp[] => bundleApps(manifest, host);
    if (!opts.follow) {
        await reportTriggered({
            client,
            url,
            projectId,
            deploymentId,
            appsAt,
            registeredHosts: hosts,
            headline: `  ✓ Managed deploy started (deployment ${deploymentId}).`,
            json: { success: true,
deploymentId,
managed,
sourceUploaded: rebuildSource !== null,
following: false }
        });
        await record(false, "not_followed");
        return;
    }

    if (!isJsonMode()) {
        console.log(chalk.green(`  ✓ Managed deploy started (deployment ${deploymentId}).`));
        console.log(chalk.gray("    Streaming build logs (Ctrl-C to stop watching — the build keeps running):"));
        console.log("");
    }

    const { status, logs: buildLog } = await streamBuildLogs(client, deploymentId, {
        quiet: isJsonMode(),
        timeoutMs: opts.timeoutMs,
        projectId,
        url,
        announce: false,
        failedApps: appsAt(undefined).map(a => a.name),
        onTerminal: (ended) => record(true, ended)
    });
    // The app is built now, so an unclaimed project's app can mint the key
    // `init` could not: see `mintMissingAppKey`. Never fails the deploy.
    const appKey = await mintMissingAppKey({ url, projectId, root: projectRoot });
    reportMintedAppKey(appKey);
    await reportDeployed({
        buildLog,
        undo: manifest.kind === "static" ? STATIC_UNDO_HINT : ROLLBACK_HINT,
        client,
        url,
        projectId,
        projectRef,
        deploymentId,
        startedAt: opts.startedAt,
        liveTimeoutMs: opts.liveTimeoutMs,
        appsAt,
        registeredHosts: hosts,
        json: { success: true,
deploymentId,
managed,
sourceUploaded: rebuildSource !== null,
following: true,
status,
...(appKey ? { appKey: appKeyPayload(appKey) } : {}) }
    });
}

/**
 * The end of a deploy that was followed to success: resolve where each app
 * answers, check that the new version does, and print the summary — or, in
 * JSON mode, the one object carrying the same facts.
 *
 * The object keeps every key it had and gains `project`, `apps`, `durationMs`,
 * `live` and `liveChecks`; `hosts` lists the project's own host first.
 */
async function reportDeployed(o: {
    client: CloudClient;
    url: string;
    projectId: string;
    projectRef: string;
    deploymentId: string;
    startedAt: number;
    liveTimeoutMs: number;
    appsAt: (projectHost: string | undefined) => DeployedApp[];
    registeredHosts: DeployHost[] | undefined;
    /** How to undo this deploy, printed under the summary. */
    undo?: string;
    /** The build log the follow read, for what it reported (storage off). */
    buildLog?: string;
    json: Record<string, unknown>;
}): Promise<void> {
    const host = await deployedUrl(o.client, { projectId: o.projectId, url: o.url });
    const apps = o.appsAt(host);
    const hosts = deployHosts(o.registeredHosts, host);

    let live: LiveCheck[] | undefined;
    if (o.liveTimeoutMs > 0) {
        progress(chalk.gray("  Checking that the new version answers..."));
        live = await checkLive(apps, { deploymentId: o.deploymentId, hosts, timeoutMs: o.liveTimeoutMs });
    }
    const verdict = liveVerdict(live, o.liveTimeoutMs);
    const elapsedMs = Date.now() - o.startedAt;
    // Live is not the same as usable: an app whose sign-in is the magic link,
    // deployed with no email service, answers on every address and lets
    // nobody in. Asked only when the new version is confirmed live.
    const blocked = verdict.live === true && host
        ? resolveBlockedState({ database: {}, lastDeploy: { status: "success" }, authConfig: await readAuthConfig(host) })
        : undefined;
    const blockedOn = blocked?.blockedOn ? blocked : undefined;
    const signIn = signInLine(apps, o.url, o.projectId);
    const storageOff = storageOffNotice(o.buildLog);

    emit(
        () => {
            const lines = deploySummaryLines({
                projectRef: projectLabel(o.projectRef),
                deploymentId: o.deploymentId,
                elapsedMs,
                apps,
                live,
                liveTimeoutMs: o.liveTimeoutMs
            });
            // The way back, under the verdict that says whether it is needed.
            if (o.undo) lines.splice(lines.length - 1, 0, chalk.gray(`  ${o.undo}`));
            if (blockedOn) {
                lines.splice(lines.length - 1, 0,
                    chalk.yellow(`  ⚠ Live, but nobody can sign in: magic-link sign-in is on and the app has no email service (${blockedOn.blockedOn}).`),
                    chalk.gray(`    ${blockedOn.nextAction}`));
            }
            if (storageOff) {
                lines.splice(lines.length - 1, 0,
                    chalk.yellow(`  ⚠ ${storageOff}`),
                    chalk.gray("    Turn it on with `corabase cloud storage create` (or `storage attach` for your own bucket), then deploy again."));
            }
            if (signIn) lines.splice(lines.length - 1, 0, signIn);
            for (const line of lines) console.log(line);
            printPendingHosts(hosts);
        },
        { ...o.json,
project: o.projectRef,
apps,
...hostsField(hosts, o.registeredHosts),
durationMs: elapsedMs,
live: verdict.live,
liveChecks: live ?? [],
blockedOn: blockedOn?.blockedOn ?? null,
nextAction: blockedOn?.nextAction ?? null,
signInUrl: signIn ? consoleSignInUrl(o.url, o.projectId) : null,
storageOff: storageOff ?? null }
    );
}

/**
 * The end of a `--no-follow` deploy: it was triggered, and here is where it
 * will answer. No live check — nothing is waiting for it to finish.
 */
async function reportTriggered(o: {
    client: CloudClient;
    url: string;
    projectId: string;
    deploymentId: string;
    appsAt: (projectHost: string | undefined) => DeployedApp[];
    registeredHosts: DeployHost[] | undefined;
    /** Printed first in human mode; empty for none. */
    headline: string;
    json: Record<string, unknown>;
}): Promise<void> {
    const host = await deployedUrl(o.client, { projectId: o.projectId, url: o.url });
    const apps = o.appsAt(host);
    const hosts = deployHosts(o.registeredHosts, host);
    emit(
        () => {
            if (o.headline) console.log(chalk.green(o.headline));
            console.log(chalk.gray("    Not following (--no-follow). Track it with `corabase cloud logs`."));
            const addressed = apps.filter(a => a.url);
            if (addressed.length > 0) {
                console.log(chalk.gray("    When it finishes it will answer at:"));
                for (const app of addressed) console.log(`      ${app.name}  ${chalk.cyan(app.url ?? "")}`);
            }
            console.log("");
            printPendingHosts(hosts);
        },
        { ...o.json,
apps,
...hostsField(hosts, o.registeredHosts),
live: null }
    );
}

/**
 * `hosts` for the JSON result, or no field at all when there is nothing to say:
 * a control plane that predates the field and a project host that could not be
 * resolved. An empty list would claim the deploy looked and found none.
 */
function hostsField(hosts: DeployHost[], registered: DeployHost[] | undefined): { hosts?: DeployHost[] } {
    return hosts.length > 0 || registered !== undefined ? { hosts } : {};
}

/** What `--preview` and `--preview-name` asked for. */
export interface PreviewRequest {
    /** A stable name, so later deploys update the same address; absent, the control plane picks one. */
    name?: string;
}

/**
 * `--preview` / `--preview-name <name>` off the parsed flags, or undefined for
 * a production deploy. A name alone is a preview: nobody names a production
 * deploy's address.
 */
export function resolvePreviewRequest(flags: { "--preview"?: boolean; "--preview-name"?: string }): PreviewRequest | undefined {
    if (flags["--preview-name"] !== undefined) return { name: normalizePreviewName(flags["--preview-name"]) };
    return flags["--preview"] === true ? {} : undefined;
}

/**
 * The tail of a preview deploy: trigger it through `previews`, follow its
 * build, and report the preview's address rather than production's.
 */
async function triggerAndFollowPreview(opts: {
    client: CloudClient;
    projectId: string;
    url: string;
    follow: boolean;
    timeoutMs: number;
    /** How long to wait for the preview to answer once built; 0 skips the check. */
    liveTimeoutMs: number;
    preview?: PreviewRequest;
    body: Record<string, unknown>;
    record: (followed: boolean, status: string) => Promise<void>;
}): Promise<void> {
    const { client, projectId } = opts;
    const { deploymentId, preview } = await triggerPreview(
        client,
        projectId,
        { ...opts.body, preview: opts.preview?.name ? { name: opts.preview.name } : {} },
        (e) => {
            const refusal = intakeRefusal(e);
            if (refusal) fail(refusal.message, refusal.hint, refusal.code);
        }
    );

    // What it costs, in the control plane's numbers. Only a backend preview
    // is billed: one that is only files runs no pod of its own.
    const costOf = async (): Promise<PreviewCost | null> =>
        preview.backend === "production" ? null : previewCost(client, opts.url, projectId);

    if (!opts.follow) {
        const cost = await costOf();
        emit(
            () => {
                console.log(chalk.green(`  ✓ Preview deploy started (deployment ${deploymentId}).`));
                for (const line of previewLines(preview)) console.log(`    ${line}`);
                if (cost) for (const line of previewCostLines(cost, preview.name)) console.log(chalk.gray(`    ${line}`));
                console.log(chalk.gray(`    Not following (--no-follow). Follow its build with \`corabase cloud logs --preview ${preview.name} -f\`.`));
            },
            { success: true, deploymentId, following: false, preview, cost }
        );
        await opts.record(false, "not_followed");
        return;
    }

    if (!isJsonMode()) {
        console.log(chalk.green(`  ✓ Preview deploy started (deployment ${deploymentId}).`));
        console.log(chalk.gray("    Streaming build logs (Ctrl-C to stop watching — the build keeps running):"));
        console.log("");
    }
    const { status } = await streamBuildLogs(client, deploymentId, {
        quiet: isJsonMode(),
        timeoutMs: opts.timeoutMs,
        projectId,
        url: opts.url,
        collection: PREVIEW_DEPLOYMENTS_COLLECTION,
        preview,
        onTerminal: (ended) => opts.record(true, ended)
    });
    // The control plane's `ready` is a pod that passed its readiness probe,
    // not an address that answers: the preview's certificate, and its Ingress
    // rule, can trail it. So the same live check a production deploy runs,
    // against the preview's own address.
    const live = opts.liveTimeoutMs > 0 ? await checkPreviewLive(preview, deploymentId, opts.liveTimeoutMs) : undefined;
    const cost = await costOf();
    emit(
        () => {
            if (cost) {
                for (const line of previewCostLines(cost, preview.name)) console.log(chalk.gray(`  ${line}`));
                console.log("");
            }
            if (!live) return;
            const down = live.filter(check => !check.live);
            console.log(down.length === 0
                ? chalk.green(`  Live: the preview answers at ${preview.url}.`)
                : chalk.yellow(`  Not confirmed live after ${Math.max(1, Math.round(opts.liveTimeoutMs / 1000))}s: ${down.map(c => c.reason ?? "no answer").join(", ")}. `
                    + "The build succeeded; a new preview's certificate can take a minute or two. Open the address again shortly.")
            );
            console.log("");
        },
        { success: true, deploymentId, following: true, status, preview, cost, live: liveVerdict(live, opts.liveTimeoutMs).live, liveChecks: live ?? [] }
    );
}

/** Probe a preview's own address until it answers, like {@link checkLive} for a deploy. */
async function checkPreviewLive(preview: Preview, deploymentId: string, timeoutMs: number): Promise<LiveCheck[]> {
    let host: string;
    try {
        host = new URL(preview.url).host;
    } catch {
        return [];
    }
    progress(chalk.gray("  Checking that the preview answers..."));
    const app: DeployedApp = {
        name: preview.app ?? (preview.backend === "production" ? "site" : "backend"),
        // A backend preview is live when its health route says so; a static
        // one when its address answers.
        type: preview.backend === "production" ? "static" : "backend",
        url: preview.url,
        host
    };
    return checkLive([app], { deploymentId, hosts: [], timeoutMs });
}

/**
 * Say which of a deploy's hostnames are not live yet, and how to make them so.
 *
 * Printed last, under the verdict, because that is where somebody looks for
 * the address they just deployed to — and an app on a hostname whose DNS was
 * never published would otherwise read as a deploy that succeeded and serves
 * nothing. In JSON mode the same facts travel as `hosts` in the result.
 */
function printPendingHosts(hosts: DeployHost[] | undefined): void {
    const notices = pendingHostNotices(hosts ?? []);
    if (notices.length === 0) return;
    console.log("");
    for (const notice of notices) {
        console.log(chalk.yellow(`  ⚠ ${notice.headline}`));
        for (const line of notice.details) console.log(`    ${line}`);
        console.log("");
    }
}

/* ─── what a deploy with nothing attached is actually going to build ─────────
 *
 * `corabase cloud deploy` with neither `--source` nor `--bundle` uploads nothing.
 * It asks the control plane to rebuild what it already holds — a git checkout,
 * or the newest source archive some earlier `--source` deploy left in object
 * storage. Both are legitimate; neither is this working directory, and the
 * command said nothing about which one it meant, so a deploy that shipped
 * month-old code was indistinguishable from one that shipped today's.
 *
 * For a project on the managed runtime it is worse than stale: a successful
 * source build sets `runtimeMode: "custom"` server-side, so the bare form
 * silently swaps a managed project back onto a container image. That one is a
 * refusal rather than a note — `--bundle` is what was meant, and `--eject`
 * ejects on purpose.
 */

/** A project row, reduced to what says how it deploys (camel or snake columns). */
export interface DeployProjectRow {
    runtimeMode?: string;
    runtime_mode?: string;
    gitRepoUrl?: string;
    git_repo_url?: string;
    gitBranch?: string;
    git_branch?: string;
}

/** A deployment row, reduced to what says what it was built from. */
export interface DeploySourceRow {
    id?: string | number;
    status?: string;
    createdAt?: string | Date;
    created_at?: string | Date;
    sourceRef?: string;
    source_ref?: string;
    bundleId?: string;
    bundle_id?: string;
}

export interface BareDeployPlan {
    /**
     * Whether the project runs the platform runtime — in which case any source
     * build here ejects it back onto a container image.
     */
    managed: boolean;
    /**
     * `git` — the control plane will clone the configured repository.
     * `snapshot` — it will rebuild the newest uploaded source archive.
     * `none` — it holds neither, and will refuse.
     */
    source: "git" | "snapshot" | "none";
    /** Lines describing the build, printed before it is triggered. */
    lines: string[];
}

function pick(row: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
    for (const key of keys) {
        const raw = row?.[key];
        if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
    }
    return undefined;
}

/** Rough age of a timestamp, for "…uploaded 6d ago". Undefined if unreadable. */
export function timeAgo(value: string | Date | undefined, now: Date): string | undefined {
    if (value === undefined) return undefined;
    const then = value instanceof Date ? value.getTime() : new Date(value).getTime();
    if (Number.isNaN(then)) return undefined;
    const ms = now.getTime() - then;
    // A clock skewed into the future is not an age; saying nothing beats a lie.
    if (ms < 0) return undefined;
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Whether this project runs on the managed runtime.
 *
 * `runtimeMode` on the project row is the authority — the control plane writes
 * it. The bundle-id fallback covers a control plane that does not return the
 * field: a successful deploy that served a bundle only happens on the managed
 * path.
 */
export function isManagedProject(
    project: DeployProjectRow | undefined,
    latest: DeploySourceRow | undefined
): boolean {
    if (pick(project as Record<string, unknown> | undefined, "runtimeMode", "runtime_mode") === "managed") return true;
    return latest?.status === "success"
        && pick(latest as Record<string, unknown> | undefined, "bundleId", "bundle_id") !== undefined;
}

/** A row's own `createdAt`, in ms; 0 when it has none that parses. */
function createdAtMs(row: DeploySourceRow): number {
    const raw = row.createdAt ?? row.created_at;
    const at = raw instanceof Date ? raw.getTime() : typeof raw === "string" ? new Date(raw).getTime() : NaN;
    return Number.isNaN(at) ? 0 : at;
}

/**
 * The deployment whose uploaded archive a bare deploy rebuilds, if any.
 *
 * The control plane's own rule (`reusableSourceRef`, over the newest 25 rows):
 * the newest row, by its own `createdAt`, carrying a build-context ref. Not the
 * newest row — a rollback or a bundle deploy carries none, and the upload
 * rebuilt then is the one before it.
 */
export function snapshotDeployment(recent: readonly DeploySourceRow[]): DeploySourceRow | undefined {
    let best: { row: DeploySourceRow; at: number } | undefined;
    for (const row of recent) {
        const ref = pick(row as Record<string, unknown>, "sourceRef", "source_ref");
        if (!ref || ref.includes("..") || !ref.endsWith(".tar.gz")) continue;
        const at = createdAtMs(row);
        if (!best || at > best.at) best = { row, at };
    }
    return best?.row;
}

/**
 * What a `deploy` with nothing attached will build, in the words to print.
 *
 * `recent` is the project's newest deployments, newest first — the same page
 * the control plane reads to choose an archive.
 */
export function planBareDeploy(
    project: DeployProjectRow | undefined,
    recent: readonly DeploySourceRow[],
    now: Date
): BareDeployPlan {
    const projectRow = project as Record<string, unknown> | undefined;
    const latest = recent[0];
    const managed = isManagedProject(project, latest);

    const repo = pick(projectRow, "gitRepoUrl", "git_repo_url");
    if (repo) {
        const branch = pick(projectRow, "gitBranch", "git_branch");
        return { managed,
source: "git",
lines: [`Building from git: ${repo}${branch ? ` (${branch})` : ""}.`] };
    }

    const snapshot = snapshotDeployment(recent);
    if (snapshot) {
        const age = timeAgo(snapshot.createdAt ?? snapshot.created_at, now);
        const lines = [
            `Rebuilding the stored source archive${snapshot.id !== undefined ? ` from deployment ${snapshot.id}` : ""}` +
                `${age ? `, uploaded ${age}` : ""}.`
        ];
        if (latest && snapshot !== latest && latest.id !== undefined) {
            lines.push(`Deployment ${latest.id}, the newest, carried no archive of its own, so this is not what it deployed.`);
        }
        lines.push("This directory is NOT uploaded — pass `--source .` to build what is on disk.");
        return { managed,
source: "snapshot",
lines };
    }

    return {
        managed,
        source: "none",
        lines: [
            "This project has no git repository configured and no stored source archive to rebuild.",
            "Upload this directory with `--source .`, or set a repository URL in the project settings."
        ]
    };
}

/**
 * A warning attached to a deploy: printed for the human, carried in the JSON.
 *
 * `code` is the stable half — the message is prose and will be reworded, so it
 * is the code that CI or an agent branches on.
 */
export interface DeployWarning {
    code: string;
    message: string;
    hint?: string;
}

/** `code` of the warning below, and the field name it sets in the payload. */
export const EJECTS_MANAGED_RUNTIME = "ejects_managed_runtime";

/** The one sentence that says a source build undoes `runtimeMode: managed`. */
export function ejectWarning(projectRef: string): DeployWarning {
    return {
        code: EJECTS_MANAGED_RUNTIME,
        message: `${projectRef} runs on the managed runtime — this build ejects it to a custom container.`,
        hint: "Use `corabase cloud deploy --bundle` to stay on managed."
    };
}

/** How a container-image deploy was asked for — the input to both rules below. */
export interface EjectContext {
    /** The project currently runs on the managed runtime. */
    managed: boolean;
    /** `--source` was passed: build this directory. */
    source: boolean;
    /** `--eject` was passed: leave the managed runtime on purpose. */
    eject: boolean;
    /** `--git` was passed: the control plane builds the connected repository. */
    git?: boolean;
}

/**
 * Why a container-image deploy of a managed project is refused — or `undefined`
 * to let it through.
 *
 * Every path below this point builds a container image, and a successful one
 * sets `runtimeMode: "custom"` server-side. So the question is never "which flag
 * was used" but "did the caller ask to leave the managed runtime", and only
 * `--eject` answers it.
 *
 * The flag was `--force` until the 2026-09-06 sweep. `--force` means four
 * different things across this CLI — overwrite a file, disconnect other
 * Postgres sessions, set a build-time key anyway — and three of them are
 * recoverable in a minute. This one moves a live project off the managed
 * runtime, which is the least recoverable thing the CLI can be asked to do,
 * and it had the same name as "overwrite this file". Renamed rather than
 * aliased: an alias would leave the dangerous spelling working.
 *
 * `--source` used to be read as answering it too, on the theory that uploading a
 * build context is self-evidently a deliberate eject. It is not: `--source`
 * picks *which source* gets built — this directory, rather than the stale
 * archive the control plane is holding — and the eject is a side effect of the
 * answer. That is exactly how a live project got flipped to `custom` by someone
 * whose actual intent was "deploy what I have here", and it is the same
 * ignorance the bare form is refused for. Same ignorance, same refusal.
 */
export function ejectRefusal(
    opts: EjectContext,
    projectRef: string
): { message: string; hint: string; code: string } | undefined {
    if (!opts.managed || opts.eject) return undefined;
    const eject = "To eject on purpose, add `--eject`.";
    if (opts.git) {
        return {
            message:
                `${projectRef} runs on the managed runtime, and \`--git\` builds a container image from its ` +
                "repository on the control plane — which ejects it from managed.",
            hint: `Ship it to the managed runtime from a checkout with \`corabase cloud deploy\`. ${eject}`,
            code: "managed_project"
        };
    }
    if (opts.source) {
        return {
            message:
                `${projectRef} runs on the managed runtime, and \`--source\` builds a container image from ` +
                "this directory — which ejects it from managed. Picking a build method is not the same as " +
                "asking to leave the runtime.",
            hint: `Deploy this directory to the managed runtime with \`corabase cloud deploy --bundle\`. ${eject}`,
            code: "managed_project"
        };
    }
    return {
        message:
            `${projectRef} runs on the managed runtime, and a plain \`corabase cloud deploy\` builds a ` +
            "container image instead — ejecting it from managed, from source the control plane " +
            "already holds rather than this directory.",
        hint:
            `Redeploy it with \`corabase cloud deploy --bundle\`. ${eject} ` +
            "`--source . --eject` builds this directory; `--eject` alone builds what the control plane holds.",
        code: "managed_project"
    };
}

/**
 * Which warnings a container-image deploy has earned.
 *
 * Pure, and separate from the printing, because the printing is what went
 * wrong: the eject warning used to be written inline behind `!isJsonMode()`, so
 * the fact that a deploy ejects a managed project existed only as a side effect
 * of a TTY being attached. Deciding here, emitting once at the call site, means
 * the decision cannot be output-mode-dependent again.
 *
 * The condition is just `managed`: anything reaching this point is a container
 * image build that `ejectRefusal` has already let through, and on a managed
 * project that is an eject however it was spelled. A caller who passed `--eject`
 * knows — the warning is for the transcript and the payload, which is what
 * anyone reviewing the deploy afterwards actually reads.
 */
export function deployWarnings(opts: EjectContext, projectRef: string): DeployWarning[] {
    return opts.managed ? [ejectWarning(projectRef)] : [];
}

/** The warning half of a deploy's JSON payload — merged into whatever it emits. */
export function warningPayload(warnings: DeployWarning[]): Record<string, unknown> {
    return {
        warnings: warnings.map((w) => ({
            code: w.code,
            message: w.message,
            hint: w.hint ?? null
        })),
        // Denormalised from `warnings` on purpose: a boolean is what a CI step
        // can test without walking an array, and this is the one consequence
        // worth failing a pipeline over.
        ejectsManagedRuntime: warnings.some((w) => w.code === EJECTS_MANAGED_RUNTIME)
    };
}

/**
 * Read what the preflight needs: the project row and its newest deployments.
 *
 * `readable: false` when either read failed. The plan lines are best effort and
 * say nothing then; the managed refusal is not — see the caller.
 */
async function readDeployContext(
    client: CloudClient,
    projectId: string
): Promise<{ project?: DeployProjectRow; recent: DeploySourceRow[]; readable: boolean }> {
    try {
        const [project, recent] = await Promise.all([
            client.data.table("projects").findById(projectId),
            // The page the control plane chooses an archive from — see
            // `snapshotDeployment`.
            client.data.table("deployments").find({
                where: { project: ["==", projectId] },
                orderBy: ["createdAt", "desc"],
                limit: 25
            })
        ]);
        return {
            project: project as DeployProjectRow | undefined,
            recent: recent.data as DeploySourceRow[],
            readable: true
        };
    } catch {
        return { recent: [],
readable: false };
    }
}

/* ─── billing, asked before the build rather than after the upload ─────────── */

/**
 * What the billing pre-check managed to learn about the organization paying for
 * this project. `null` means "could not tell", and is never a refusal.
 */
export interface BillingState {
    /** The billing account's plan, or null when the row could not be read. */
    plan: string | null;
    /** Whether the control plane reports a card on file, or null when it could not be asked. */
    hasPaymentMethod: boolean | null;
    /** The control plane has no Stripe configured — a local or staging control plane. */
    simulated: boolean;
}

/**
 * Whether a deploy should be refused here, before anything is built or uploaded.
 *
 * The server's gate (`ensureProjectComputeBilling`) is the authority and stays
 * the authority; this only moves the same refusal earlier in the sequence. A
 * managed deploy type-checks, builds a bundle, packs it and uploads it before it
 * triggers anything, so a 402 arrived after several minutes of work whose only
 * outcome was a discarded tarball.
 *
 * One direction only. A positive "no card" refuses; every other answer proceeds,
 * including every answer we could not obtain. That asymmetry is the whole design:
 * a pre-check that guesses wrong in the refusing direction blocks a deploy the
 * platform would have accepted, and there are two states this client cannot see —
 * an internal billing account (skipped server-side) and `CORABASE_BYO_FREE` — so
 * "unknown" has to mean "carry on and let the server decide".
 */
export function billingBlocksDeploy(state: BillingState): boolean {
    // No Stripe behind the control plane: `hasPaymentMethod` is inferred from a
    // simulated setup, and a false there is not a card that is missing.
    if (state.simulated) return false;
    // Platform-internal projects skip billing entirely, server-side.
    if (state.plan === "internal") return false;
    return state.hasPaymentMethod === false;
}

/**
 * Ask the control plane whether the organization behind this project has a card.
 *
 * Best-effort throughout, for the reason above: every failure resolves to a
 * state that {@link billingBlocksDeploy} lets through.
 */
export async function readBillingState(client: CloudClient, projectId: string): Promise<BillingState> {
    const unknown: BillingState = { plan: null,
hasPaymentMethod: null,
simulated: false };
    try {
        const project = (await client.data.table("projects").findById(projectId)) as
            | Record<string, unknown>
            | undefined;
        const orgRaw = project?.organization ?? project?.organizationId ?? project?.organization_id;
        const org = orgRaw == null ? "" : String(orgRaw);
        if (!org) return unknown;

        const card = await client.functions
            .invoke<{ hasPaymentMethod?: boolean; simulated?: boolean }>(
                "stripe-billing",
                undefined,
                { method: "GET",
path: `payment-method/${encodeURIComponent(org)}` }
            )
            .catch(() => undefined);
        if (!card) return unknown;

        // The plan lives on the billing account, and an org that has none has no
        // plan to read — which is not "internal", so it does not exempt anything.
        let plan: string | null = null;
        try {
            const billingId = billingAccountIdOf(await client.data.table("organizations").findById(org));
            if (billingId != null) {
                const acct = (await client.data.table("billing-accounts").findById(billingId)) as
                    | { plan?: string }
                    | undefined;
                plan = typeof acct?.plan === "string" ? acct.plan : null;
            }
        } catch {
            // Unreadable: `plan: null`, which exempts nothing and refuses nothing
            // on its own.
        }

        return {
            plan,
            hasPaymentMethod: typeof card.hasPaymentMethod === "boolean" ? card.hasPaymentMethod : null,
            simulated: card.simulated === true
        };
    } catch {
        return unknown;
    }
}

/** Refuse a deploy the control plane would 402, before the build starts. */
async function requirePaymentMethod(client: CloudClient, projectId: string): Promise<void> {
    if (!billingBlocksDeploy(await readBillingState(client, projectId))) return;
    fail(
        "This project's organization has no payment method on file, so the deploy would be refused.",
        "Attach a card once with `corabase cloud billing setup`, then deploy again.",
        "payment_required"
    );
}

/**
 * Whether this repository's backend declares the managed runtime.
 *
 * Deliberately quiet: a directory that is not a Corabase project, or whose
 * manifest does not parse, simply does not route this way — `corabase build` is
 * where a broken manifest gets reported, and a deploy refusing on one before it
 * has even said what it is doing would be the wrong place to find out.
 */
function declaresManagedRuntime(appName?: string): boolean {
    try {
        const projectRoot = findProjectRoot();
        if (!projectRoot) return false;
        const manifest = loadManifest(projectRoot).manifest;

        // A static app has no runtime to declare and never builds an image. It
        // is always a bundle deploy, so it takes this branch on its own — which
        // is what lets a repository with no backend at all reach the platform.
        if (appName) {
            const app = manifest.apps[appName];
            if (app?.type === "static") return true;
            if (app?.type === "backend") return app.runtime === "managed";
        }

        const backend = findBackendApp(manifest);
        // A repository declaring no backend has nothing that could be a source
        // build, so its apps are bundles by construction.
        if (!backend) return Object.keys(manifest.apps).length > 0;
        return backend.app.runtime === "managed";
    } catch {
        return false;
    }
}

/**
 * Every flag `corabase cloud deploy` accepts.
 *
 * Hoisted out of the `parseCloudArgs` call so that one declaration serves three
 * readers: the parser, `action-help.ts`'s page for this command, and the test
 * that holds the two to each other. A flag added here with no line in the help
 * page is a failing test rather than a flag nobody can discover.
 */
export const DEPLOY_FLAGS = {
    "--no-follow": Boolean,
    /* `--wait` is the explicit spelling of what this command already does — it
       follows the deployment to a terminal state and exits non-zero if that
       state is a failure. It exists because *asking* for that was the only way
       to find out it was the default, and because the managed-bundle path did
       not do it: that half returned as soon as the trigger was accepted, so
       every caller wrote its own poll loop against `cloud logs`. Both paths
       follow now; `--wait` is here so a script can say so, and so a reader
       looking for it in `--help` finds it rather than concluding it is absent. */
    "--wait": Boolean,
    /* Seconds. Bounds the follow on both paths — without it the only ceiling
       was a hardcoded 15 minutes, which is the wrong number for a CI step and
       for an overnight build alike. */
    "--timeout": String,
    /* Seconds. How long a followed deploy waits, after the build succeeds, for
       each app's address to answer with the new version; 0 skips the check. */
    "--live-timeout": String,
    "--source": String,
    "--message": String,
    "--bundle": Boolean,
    "--bundle-dir": String,
    /* Same flag `corabase build` has, for the same reason. Without it here, the
       only way to deploy a bundle without type checking was to run the build
       by hand and then point `--bundle-dir` at the result. */
    "--skip-type-check": Boolean,
    /* `corabase build`'s other two, which the deploy's own remedies name: a
       frontend that fails to fold says to deploy the API alone with
       `--no-static`, and a schema that fails to generate says `--skip-schema`
       for one that is hand-maintained. */
    "--no-static": Boolean,
    "--skip-schema": Boolean,
    /* Skip parsing the static apps' JavaScript before the upload. The check
       exists because a static app's files are served as they are: a syntax
       error nothing parsed went live and took the page down. This is the way
       past it for a file the check gets wrong. */
    "--no-verify": Boolean,
    /* Leave the managed runtime on purpose. The ONLY way to build a container
       image for a project the platform runs as managed — for the bare form and
       for `--source` alike, because neither of those says so by itself. See
       `ejectRefusal`.

       Spelled `--force` until 2026-09-06, which put the CLI's least reversible
       action under the same word as "overwrite this file". No alias: the old
       spelling is an unknown option now, so a script carrying it stops rather
       than ejecting a project on a name it no longer means. */
    "--eject": Boolean,
    /* Do not upload the project's source beside a backend bundle. The deploy
       is the same; what it gives up is being rebuilt by a platform upgrade,
       until a later deploy uploads the source. */
    "--no-source": Boolean,
    /* Deploy a bundle built on an older framework release than the project
       runs. The control plane refuses that by default (FRAMEWORK_DOWNGRADE),
       because it is usually a stale checkout, not a decision. */
    "--allow-downgrade": Boolean,
    /* Serve this build on an address of its own and leave production alone.
       A bundle deploy only — static apps and managed backends. See previews.ts. */
    "--preview": Boolean,
    /* Name the preview, so the next `--preview-name` deploy with the same name
       updates the same address. Implies `--preview`. */
    "--preview-name": String,
    /* Build from the project's connected git repository on the control plane,
       not from this directory. The positional is then the branch, not an app.
       Refused beside every flag that describes a local build. */
    "--git": Boolean,
    "-m": "--message"
} as const;

/**
 * The flags that describe a build made on this machine, which `--git` — a
 * build the control plane makes from the repository — cannot honour. Refused
 * rather than ignored: either reading would ship something other than what the
 * line asked for.
 */
export const LOCAL_BUILD_FLAGS = [
    "--source",
    "--bundle",
    "--bundle-dir",
    "--skip-type-check",
    "--skip-schema",
    "--no-static",
    "--no-source",
    "--no-verify",
    "--allow-downgrade",
    "--preview",
    "--preview-name"
] as const;

/**
 * `corabase cloud deploy [app]` — its flags, and which app of this repository the
 * line named.
 *
 * Parsed through `parseCloudArgs` rather than `arg` directly, and the reason is
 * the positional. This command used to parse `rawArgs.slice(2)` permissively
 * and read `_[0]` as the app name — but `rawArgs` is the WHOLE `process.argv`,
 * so `_` opens with the command words themselves. `_[0]` was therefore the
 * literal string `"cloud"` on every run, which then went to `selectDeployApp`
 * and came back as:
 *
 *   This repository declares no app named "cloud". It declares: backend, web.
 *
 * So the documented `corabase cloud deploy --bundle` failed on every project that
 * did not happen to declare an app called `cloud`, `corabase cloud deploy web`
 * could not reach `web`, and the refusal named the user's real apps — reading
 * as a fault in their `corabase.json` rather than in the CLI's own parse.
 *
 * `commandWords` counts from `cloud` itself, so `cloud deploy` is 2, and it is
 * applied to the PARSED positionals: a flag written before the group no longer
 * shifts the app name either.
 */
export function resolveDeployArgs(rawArgs: string[]) {
    const { flags, positionals } = parseCloudArgs({
        spec: DEPLOY_FLAGS,
        rawArgs,
        commandWords: 2, // cloud deploy
        command: "cloud deploy",
        maxPositionals: 1
    });
    return { flags,
appName: positionals[0] as string | undefined };
}

/**
 * `cli.deploy` — the event that says whether anyone ever ships.
 *
 * Declared in `TelemetryEventName` from the start and recorded nowhere, so a
 * consenting user reported scaffolding, dev servers and schema pushes and never
 * the one act the product exists for.
 *
 * What it carries is deliberately thin. No project id, no app name, no
 * deployment id, no URL: those are the "project names" and "URLs" the consent
 * screen promises are never sent, and a deployment id is a durable handle on
 * somebody's infrastructure. `frameworkVersion` is *our* version, not the
 * user's data, and it is the one field that makes the rest legible — a failure
 * rate means nothing without knowing which release it is a rate for.
 */
async function recordDeploy(o: {
    followed: boolean;
    status: string;
    deduplicated: boolean;
    frameworkVersion?: string | null;
    startedAt: number;
    /** The project deployed; the working directory when the command has none. */
    projectRoot?: string;
}): Promise<void> {
    await recordEvent("cli.deploy", {
        followed: o.followed,
        status: o.status,
        deduplicated: o.deduplicated,
        framework_version: o.frameworkVersion ?? null,
        duration: durationBucket(Date.now() - o.startedAt)
    }, { projectRoot: o.projectRoot ?? process.cwd() });
}

/**
 * @param target the project to deploy to, or how to find it: the dispatcher
 *   passes a resolver, run only once the line's own usage checks have passed,
 *   because in an unlinked directory it can create a project — and a usage
 *   error after that would leave one behind for nothing.
 */
export async function deployCommand(rawArgs: string[], target: string | (() => Promise<string>)): Promise<void> {
    const resolveTarget = (): Promise<string> => typeof target === "string" ? Promise.resolve(target) : target();
    const startedAt = Date.now();
    const { flags: args, appName } = resolveDeployArgs(rawArgs);

    // A piped deploy printed JSON until it was made to print its summary (see
    // `initOutputMode`). A script that parsed it now gets prose, so it is told,
    // on stderr, how to get the object back.
    if (!isJsonMode() && process.stdout.isTTY !== true) {
        note(chalk.gray("Printing the deploy summary. For the machine-readable result, pass --json."));
    }

    // Refused rather than resolved in one direction or the other: they are
    // opposite instructions, and either interpretation makes the command do
    // something the line explicitly asked it not to.
    if (args["--wait"] && args["--no-follow"]) {
        fail(
            "--wait and --no-follow ask for opposite things.",
            "`deploy` follows by default — pass neither, or `--no-follow` to return as soon as the build is triggered.",
            "usage"
        );
    }
    if (args["--source"] && args["--no-source"]) {
        fail(
            "--source and --no-source ask for opposite things.",
            "`--source <path>` builds a container image from a directory; `--no-source` skips uploading the source "
                + "beside a managed bundle. Pass one.",
            "usage"
        );
    }

    if (args["--git"]) {
        await deployFromGit(rawArgs, await resolveTarget(), startedAt);
        return;
    }

    // A preview is a bundle deploy aimed at another address. The container
    // build has no preview to aim at, and `--eject` changes the production
    // project by definition — refused before anything is resolved or built.
    const preview = resolvePreviewRequest(args);
    if (preview && (args["--source"] || args["--eject"])) {
        fail(
            `--preview cannot be combined with ${args["--source"] ? "--source" : "--eject"}: a preview is built from a managed bundle, `
                + "and that flag builds a container image for production.",
            "Drop it to deploy a preview, or drop --preview to deploy production.",
            "usage"
        );
    }
    if (preview && !args["--bundle"] && !declaresManagedRuntime(appName)) {
        fail(
            "Previews are built from managed bundles, and this app builds a container image.",
            "Declare `runtime: \"managed\"` on the backend in corabase.json to preview it, with its static apps folded in. "
                + "A static app cannot be previewed on its own on Corabase Cloud yet.",
            "preview_unsupported"
        );
    }

    const projectRef = await resolveTarget();
    const { client, url } = await requireClient(rawArgs);
    const projectId = await resolveProjectRef(projectRef, client);

    // Before the build, not after the upload. The managed path type-checks,
    // builds, packs and uploads a bundle before it triggers anything, so a
    // billing 402 used to arrive at the end of all of it — with nothing to show
    // for the wait but a discarded tarball.
    await requirePaymentMethod(client, projectId);

    // Managed bundle deploy. Builds the project into a bundle, uploads it, and
    // lets the control plane run the platform runtime with it.
    //
    // Taken either because `--bundle` said so, or because this repository's
    // backend *declares* `runtime: "managed"`. That declaration is the whole
    // point of the field: a project that has written down which runtime it wants
    // should not also have to remember a flag, and forgetting the flag used to
    // mean a plain `deploy` tried to build a container image and eject the
    // project — which is why the refusal further down exists.
    //
    // `--source` is an explicit act and still routes away from here — though
    // on a project the platform *runs* as managed, routing away is now where
    // `ejectRefusal` stops it without `--eject`. `--bundle-dir` is "deploy a
    // bundle that is already built", so it is a bundle deploy whether or not
    // `--bundle` is beside it: without it, a project that declares no runtime
    // fell through to the container build and the directory was never read.
    // `corabase cloud deploy <app>` — which app of the project this repository is
    // shipping. Positional because it is the subject of the sentence, not an
    // option: a repository holding only an admin panel deploys it by name, and a
    // repository with one backend keeps saying nothing at all. Resolved by
    // `resolveDeployArgs` above, off the parsed positionals.

    const bundleFlag = args["--bundle"] ? "--bundle" : args["--bundle-dir"] ? "--bundle-dir" : undefined;
    const declaredManaged = !args["--source"] && !bundleFlag && declaresManagedRuntime(appName);
    if (bundleFlag || declaredManaged) {
        if (bundleFlag && args["--source"]) {
            fail(`${bundleFlag} and --source cannot be combined: one is a managed bundle, the other a source build.`);
        }
        if (declaredManaged && !isJsonMode()) {
            console.log(chalk.gray("  corabase.json declares runtime: managed — deploying a bundle."));
        }
        // Before the build: a platform upgrade that moved the live app past
        // this checkout has intake refuse the bundle, and that refusal used to
        // arrive after the whole build and upload.
        const drift = await readFrameworkDrift(client, projectId, deployFrameworkVersion(args["--bundle-dir"]));
        if (drift) {
            const said = driftSentence(drift);
            if (args["--allow-downgrade"] !== true) fail(said.message, said.hint, FRAMEWORK_DOWNGRADE);
            warn(said.message, `Deploying ${drift.local} anyway (--allow-downgrade).`);
        }
        await deployBundle({
            client,
            url,
            projectId,
            projectRef,
            bundleDir: args["--bundle-dir"],
            message: args["--message"],
            appName,
            skipTypeCheck: args["--skip-type-check"] === true,
            skipSchema: args["--skip-schema"] === true,
            noStatic: args["--no-static"] === true,
            verify: args["--no-verify"] !== true,
            follow: args["--no-follow"] !== true,
            timeoutMs: resolveDeployTimeout(args["--timeout"]),
            liveTimeoutMs: resolveLiveTimeout(args["--live-timeout"]),
            uploadSource: args["--no-source"] !== true,
            allowDowngrade: args["--allow-downgrade"] === true,
            startedAt,
            preview
        });
        return;
    }

    // Everything below builds a container image from source. Say what that
    // source is before anything is uploaded or triggered, and refuse the one
    // case where the command would quietly undo the project's runtime.
    const { project, recent, readable } = await readDeployContext(client, projectId);
    const plan = planBareDeploy(project, recent, new Date());

    // The refusal below is the only thing between a managed project and a
    // container build: the control plane does not refuse one, and a
    // successful build moves the project to `custom`. So a read that failed
    // is not "not managed" — it is not knowing, and only `--eject` says the
    // answer does not matter.
    if (!readable && args["--eject"] !== true) {
        fail(
            `Could not read ${projectRef}, so this deploy cannot tell whether it would eject the project from the managed runtime.`,
            "Try again in a moment. If leaving the managed runtime is intended, pass `--eject`.",
            "preflight_unreadable"
        );
    }

    const eject: EjectContext = {
        managed: plan.managed,
        source: Boolean(args["--source"]),
        eject: args["--eject"] === true
    };
    const refusal = ejectRefusal(eject, projectRef);
    if (refusal) fail(refusal.message, refusal.hint, refusal.code);

    // What survived that refusal is a deliberate eject, and still worth saying.
    // Warn in every output mode — `warn` writes to stderr, which is not the JSON
    // stream — and carry the same fact into the payload, the half CI reads.
    const warnings = deployWarnings(eject, projectRef);
    for (const w of warnings) warn(w.message, w.hint);

    if (!args["--source"] && !isJsonMode()) {
        console.log("");
        for (const line of plan.lines) console.log(chalk.gray(`  ${line}`));
    }

    // Optional fly-style local source upload: `deploy --source .`
    let source: string | undefined;
    if (args["--source"]) {
        const sourceDir = args["--source"];
        source = await withTempArchive("rebase-src", async (tarPath) => {
            await createSourceTarball(sourceDir, tarPath);
            return uploadSource(url, await uploadToken(client, url), projectId, tarPath);
        });
    }

    // Guarded: this is stdout, and in JSON mode stdout carries the one JSON
    // value and nothing else — an unguarded banner here put a 🚀 line in front
    // of it and broke every parser reading the result.
    if (!isJsonMode()) {
        console.log("");
        console.log(`  🚀 Triggering deployment for project ${chalk.bold(projectLabel(projectRef))}${source ? " from uploaded source" : ""}...`);
    }

    const body: Record<string, unknown> = { projectId };
    if (source) body.source = source;
    if (args["--message"]) body.message = args["--message"];
    // `client` is what the control plane records as `triggerSource`. Omitting it
    // is why every deployment this command has ever created reads `unknown` in
    // Deployment History — `rollback` next door has always sent it.
    body.client = "cli";
    const frameworkVersion = resolveFrameworkVersion(args["--source"] ?? process.cwd());
    if (frameworkVersion) body.frameworkVersion = frameworkVersion;

    let triggered: { deploymentId: string; deduplicated: boolean; hosts: DeployHost[] | undefined };
    try {
        const res = await client.functions.invoke<{
            success: boolean;
            deployment: { id: string | number };
            deduplicated?: boolean;
            hosts?: unknown;
        }>("deploy", body);
        if (!res?.deployment?.id) fail("Control plane did not return a deployment id.");
        triggered = { deploymentId: String(res.deployment.id),
deduplicated: res.deduplicated === true,
hosts: deployHostsFrom(res) };
    } catch (e) {
        resolveTriggerFailure(e);
    }
    const { deploymentId, deduplicated, hosts } = triggered;

    if (!isJsonMode()) {
        console.log(
            chalk.gray(
                deduplicated
                    ? `  Deployment ${deploymentId} is already running — following it.`
                    : `  Deployment ${deploymentId} created.${frameworkVersion ? `  (@corabase/* ${frameworkVersion})` : ""}`
            )
        );
    }

    const appsAt = (host: string | undefined): DeployedApp[] => sourceBuildApps(sourceBuildAppName(), host);
    if (args["--no-follow"]) {
        await reportTriggered({
            client,
            url,
            projectId,
            deploymentId,
            appsAt,
            registeredHosts: hosts,
            headline: "",
            json: { deploymentId,
deduplicated,
frameworkVersion: frameworkVersion ?? null,
following: false,
...warningPayload(warnings) }
        });
        await recordDeploy({ followed: false, status: "not_followed", deduplicated, frameworkVersion, startedAt });
        return;
    }

    if (!isJsonMode()) {
        console.log(chalk.gray("  Streaming build logs (Ctrl-C to stop watching — the build keeps running):"));
        console.log("");
    }

    // In JSON mode the build log is not streamed: interleaving it with the
    // result object would make neither parseable. The deploy is still followed
    // to completion — a caller waiting on the exit code still waits — and the
    // one object printed at the end carries the outcome.
    //
    // Recorded as the follow ends, whatever it ends in: a failed build exits
    // non-zero from inside the follow, and recording after it only ever
    // recorded successes.
    const { status, logs: buildLog } = await streamBuildLogs(client, deploymentId, {
        quiet: isJsonMode(),
        timeoutMs: resolveDeployTimeout(args["--timeout"]),
        projectId,
        url,
        announce: false,
        failedApps: appsAt(undefined).map(a => a.name),
        onTerminal: (ended) => recordDeploy({ followed: true, status: ended, deduplicated, frameworkVersion, startedAt })
    });
    const appKey = await mintMissingAppKey({ url, projectId });
    reportMintedAppKey(appKey);
    await reportDeployed({
        buildLog,
        undo: ROLLBACK_HINT,
        client,
        url,
        projectId,
        projectRef,
        deploymentId,
        startedAt,
        liveTimeoutMs: resolveLiveTimeout(args["--live-timeout"]),
        appsAt,
        registeredHosts: hosts,
        json: { deploymentId,
deduplicated,
frameworkVersion: frameworkVersion ?? null,
following: true,
status,
...(appKey ? { appKey: appKeyPayload(appKey) } : {}),
...warningPayload(warnings) }
    });
}

/**
 * `corabase cloud deploy --git [<branch>]` — the control plane builds the
 * project's connected repository, as the hosted connector's `deploy` tool does,
 * and this follows the deployment the way every other one is followed.
 *
 * Nothing on this machine is read, built or uploaded: the repository and its
 * branch are the build's whole input. Without a branch, the control plane
 * builds the one configured on the project (`corabase cloud settings`).
 */
async function deployFromGit(rawArgs: string[], projectRef: string, startedAt: number): Promise<void> {
    // The same parse `deployCommand` made; with --git its positional is the branch.
    const { flags: args, appName: branchArg } = resolveDeployArgs(rawArgs);
    const local = LOCAL_BUILD_FLAGS.filter(flag => args[flag] !== undefined && args[flag] !== false);
    if (local.length > 0) {
        fail(
            `--git cannot be combined with ${local.join(", ")}: the control plane builds the repository, and `
                + `${local.length === 1 ? "that flag describes" : "those flags describe"} a build made here.`,
            "Drop --git to build this directory, or drop the other flags to build the repository.",
            "usage"
        );
    }
    const branch = branchArg?.trim() || undefined;

    const { client, url } = await requireClient(rawArgs);
    const projectId = await resolveProjectRef(projectRef, client);
    await requirePaymentMethod(client, projectId);

    const { project, recent, readable } = await readDeployContext(client, projectId);
    if (!readable && args["--eject"] !== true) {
        fail(
            `Could not read ${projectRef}, so this cannot tell whether it would eject the project from the managed runtime.`,
            "Try again in a moment. If leaving the managed runtime is intended, pass `--eject`.",
            "preflight_unreadable"
        );
    }
    const projectRow = project as Record<string, unknown> | undefined;
    const repo = pick(projectRow, "gitRepoUrl", "git_repo_url");
    if (readable && !repo) {
        fail(
            `${projectRef} has no git repository connected, so there is nothing for --git to build.`,
            "Connect one with `corabase cloud settings set --repo <url>`, or ship this directory with `corabase cloud deploy`.",
            "no_git_repository"
        );
    }
    const eject: EjectContext = {
        managed: isManagedProject(project, recent[0]),
        source: false,
        eject: args["--eject"] === true,
        git: true
    };
    const refusal = ejectRefusal(eject, projectRef);
    if (refusal) fail(refusal.message, refusal.hint, refusal.code);
    const warnings = deployWarnings(eject, projectRef);
    for (const w of warnings) warn(w.message, w.hint);

    const builds = branch ?? pick(projectRow, "gitBranch", "git_branch");
    if (!isJsonMode()) {
        console.log("");
        console.log(chalk.gray(`  Building from git: ${repo ?? "the connected repository"}${builds ? ` (${builds})` : ""}.`));
        console.log(chalk.gray("  This directory is NOT uploaded — the control plane clones the repository."));
        console.log("");
        console.log(`  🚀 Triggering deployment for project ${chalk.bold(projectLabel(projectRef))} from git...`);
    }

    const body: Record<string, unknown> = { projectId, client: "cli" };
    if (branch) body.branch = branch;
    if (args["--message"]) body.message = args["--message"];

    let triggered: { deploymentId: string; deduplicated: boolean; hosts: DeployHost[] | undefined };
    try {
        const res = await client.functions.invoke<{
            success: boolean;
            deployment: { id: string | number };
            deduplicated?: boolean;
            hosts?: unknown;
        }>("deploy", body);
        if (!res?.deployment?.id) fail("Control plane did not return a deployment id.");
        triggered = { deploymentId: String(res.deployment.id), deduplicated: res.deduplicated === true, hosts: deployHostsFrom(res) };
    } catch (e) {
        resolveTriggerFailure(e);
    }
    const { deploymentId, deduplicated, hosts } = triggered;
    if (!isJsonMode()) console.log(chalk.gray(`  Deployment ${deploymentId} created.`));

    const appsAt = (host: string | undefined): DeployedApp[] => sourceBuildApps(sourceBuildAppName(), host);
    const json = { deploymentId, deduplicated, source: "git", branch: builds ?? null, ...warningPayload(warnings) };
    if (args["--no-follow"]) {
        await reportTriggered({ client, url, projectId, deploymentId, appsAt, registeredHosts: hosts, headline: "", json: { ...json, following: false } });
        await recordDeploy({ followed: false, status: "not_followed", deduplicated, startedAt });
        return;
    }
    if (!isJsonMode()) {
        console.log(chalk.gray("  Streaming build logs (Ctrl-C to stop watching — the build keeps running):"));
        console.log("");
    }
    const { status, logs: buildLog } = await streamBuildLogs(client, deploymentId, {
        quiet: isJsonMode(),
        timeoutMs: resolveDeployTimeout(args["--timeout"]),
        projectId,
        url,
        announce: false,
        failedApps: appsAt(undefined).map(a => a.name),
        onTerminal: (ended) => recordDeploy({ followed: true, status: ended, deduplicated, startedAt })
    });
    await reportDeployed({
        buildLog,
        undo: ROLLBACK_HINT,
        client,
        url,
        projectId,
        projectRef,
        deploymentId,
        startedAt,
        liveTimeoutMs: resolveLiveTimeout(args["--live-timeout"]),
        appsAt,
        registeredHosts: hosts,
        json: { ...json, following: true, status }
    });
}

/** The backend this repository declares, for naming a source build in its summary. */
function sourceBuildAppName(): string | undefined {
    try {
        const projectRoot = findProjectRoot();
        return projectRoot ? findBackendApp(loadManifest(projectRoot).manifest)?.name : undefined;
    } catch {
        return undefined;
    }
}

/**
 * `--live-timeout <seconds>`: how long a deploy waits for the new version to
 * answer before saying it could not confirm it. `0` skips the check. Default 60.
 *
 * Its own reader rather than `resolveTimeoutMs`, which refuses 0 — right for a
 * follow, where 0 would mean "give up at once", and wrong here, where it is the
 * documented way to say "do not check".
 */
export function resolveLiveTimeout(value: string | undefined): number {
    if (value === undefined) return DEFAULT_LIVE_TIMEOUT_MS;
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0) {
        fail(
            `--live-timeout takes a number of seconds, or 0 to skip the check (got "${value}").`,
            "Run `corabase cloud deploy --help`.",
            "usage"
        );
    }
    return seconds * 1000;
}

/** `--timeout <seconds>` for a deploy, or the 15-minute default. */
export function resolveDeployTimeout(value: string | undefined): number {
    return resolveTimeoutMs(value, { fallbackMs: POLL_TIMEOUT_MS,
command: "cloud deploy" });
}

/**
 * Turn a failed trigger into an exit that says why.
 *
 * A 409 is a refusal, whoever holds the lock. The control plane answers a
 * replay of this very trigger — the same user sending the same uploaded
 * archive — with a 200 carrying `deduplicated: true`, which the success path
 * follows. So the deployment a 409 names is always a different one, and
 * `mine` means only that the same user started it: an earlier deploy, building
 * earlier code. Following it reported that deploy's verdict as this one's, and
 * the code just uploaded was never built.
 *
 * The refusal names the blocker, because "which one, since when, from where"
 * is the difference between an actionable refusal and a dead end.
 */
interface TriggerErrorInfo {
    status?: number;
    message?: string;
    code?: string;
    deployment?: BlockingDeployment;
    payAt?: string;
}

function readTriggerError(e: unknown): TriggerErrorInfo {
    if (typeof e !== "object" || e === null) return {};
    const statusRaw: unknown = Reflect.get(e, "status");
    const messageRaw: unknown = Reflect.get(e, "message");
    const codeRaw: unknown = Reflect.get(e, "code");
    const detailsRaw: unknown = Reflect.get(e, "details");
    let deployment: BlockingDeployment | undefined;
    let payAt: string | undefined;
    if (typeof detailsRaw === "object" && detailsRaw !== null) {
        const depRaw: unknown = Reflect.get(detailsRaw, "deployment");
        if (typeof depRaw === "object" && depRaw !== null) {
            const idRaw: unknown = Reflect.get(depRaw, "id");
            const mineRaw: unknown = Reflect.get(depRaw, "mine");
            const triggerRaw: unknown = Reflect.get(depRaw, "triggerSource");
            const createdRaw: unknown = Reflect.get(depRaw, "createdAt");
            deployment = {
                id: typeof idRaw === "string" || typeof idRaw === "number" ? String(idRaw) : undefined,
                mine: typeof mineRaw === "boolean" ? mineRaw : undefined,
                triggerSource: typeof triggerRaw === "string" ? triggerRaw : undefined,
                createdAt: typeof createdRaw === "string" ? createdRaw : undefined
            };
        }
        const payAtRaw: unknown = Reflect.get(detailsRaw, "payAt");
        if (typeof payAtRaw === "string" && payAtRaw.trim()) {
            payAt = payAtRaw.trim();
        }
    }
    return {
        status: typeof statusRaw === "number" ? statusRaw : undefined,
        message: typeof messageRaw === "string" ? messageRaw : undefined,
        code: typeof codeRaw === "string" ? codeRaw : undefined,
        deployment,
        payAt
    };
}

function resolveTriggerFailure(e: unknown, fallback = "Failed to trigger deployment"): never {
    const err = readTriggerError(e);

    if (err.status === 409) {
        if (err.code === "project_paused") {
            const msg = err.message || "This project is paused.";
            const hint = /pending billing/i.test(msg)
                ? "Complete billing with `corabase cloud billing checkout` (or in the console), then deploy again."
                : /waking up|asleep/i.test(msg)
                    ? "Wait about a minute for the project to finish waking, then deploy again."
                    : "Start the project with `corabase cloud start`, then deploy again.";
            fail(msg, hint, "project_paused");
        }
        if (err.code && err.code !== "deploy_in_progress") {
            fail(err.message || fallback, undefined, err.code);
        }
        const blocking = err.deployment;
        const where = blocking?.triggerSource && blocking.triggerSource !== "unknown"
            ? ` from the ${blocking.triggerSource}`
            : "";
        const who = blocking?.mine ? ", triggered by you" : where ? ", triggered" : "";
        // Older control planes send a bare 409 with no `details`; the message
        // then stays the honest general one rather than a fabricated id.
        fail(
            blocking?.id
                ? `Deployment ${blocking.id} is already in progress for this project${who}${where}` +
                      `${blocking.createdAt ? ` at ${fmtDate(blocking.createdAt)}` : ""}.`
                : "A deployment is already in progress for this project.",
            blocking?.id
                ? `Nothing was deployed. Wait for it (\`corabase cloud logs -f\`) or stop it with \`corabase cloud cancel ${blocking.id}\`, then deploy again.`
                : "Nothing was deployed. Wait for it (`corabase cloud logs -f`), then deploy again.",
            "deploy_in_progress"
        );
    }

    if (err.status === 402) {
        if (err.code === "payment_action_required") {
            fail(
                err.message || "Your payment requires authentication before deploying.",
                err.payAt
                    ? `Complete payment verification at ${err.payAt}, then deploy again.`
                    : "Complete the pending payment verification from the console's Billing page, then deploy again.",
                "payment_action_required"
            );
        }
        if (err.code === "payment_failed") {
            fail(
                err.message || "Payment failed before deploying.",
                "Update your payment method with `corabase cloud billing setup` (or in the console's Billing page), then deploy again.",
                "payment_failed"
            );
        }
        // Billing gate: no card on file or generic 402.
        fail(
            err.message || "Payment required before deploying.",
            "Attach a card once with `corabase cloud billing setup`, then deploy again.",
            "payment_required"
        );
    }

    const refusal = intakeRefusal(e);
    if (refusal) fail(refusal.message, refusal.hint, refusal.code);

    reportError(e, fallback);
}

/**
 * Whether the project's owner turned platform rebuilds off.
 *
 * Only an explicit `false` counts: a project row that predates the switch, or
 * one that could not be read, is on — which is the default, and the control
 * plane refuses an upload it should not have anyway.
 */
export async function platformRebuildsOff(client: CloudClient, projectId: string): Promise<boolean> {
    try {
        const row: unknown = await client.data.table("projects").findById(projectId);
        return typeof row === "object" && row !== null && "platformRebuilds" in row && row.platformRebuilds === false;
    } catch {
        return false;
    }
}

/** The intake code for a bundle built on an older framework release than the project runs. */
export const FRAMEWORK_DOWNGRADE = "FRAMEWORK_DOWNGRADE";

/**
 * An intake refusal, which is a decision about what was deployed rather than a
 * transport error — or undefined for anything else.
 *
 * It carries a stable code in `details.intakeCode` and usually a remedy in
 * `details.hint`, and both used to be discarded: the deploy printed `Failed to
 * trigger deployment (400): …` and threw the hint away. The managed path, where
 * bundles are refused, never looked for either. Both paths answer through this
 * now, in the three-argument shape `fail` takes, so `--json` carries the code
 * and a person sees the fix.
 *
 * A downgrade gets one more line, because its two remedies are both in this
 * CLI: move the project forward, or say the step back is meant.
 */
export function intakeRefusal(e: unknown): { message: string; hint: string; code: string } | undefined {
    if (typeof e !== "object" || e === null) return undefined;
    const status = "status" in e && typeof e.status === "number" ? e.status : undefined;
    const details = "details" in e && typeof e.details === "object" && e.details !== null ? e.details : undefined;
    const code = details && "intakeCode" in details && typeof details.intakeCode === "string" ? details.intakeCode : undefined;
    if (status === undefined || status < 400 || status >= 500 || !code) return undefined;

    const message = "message" in e && typeof e.message === "string" && e.message !== "" ? e.message : "This bundle was refused.";
    const serverHint = details && "hint" in details && typeof details.hint === "string" && details.hint !== ""
        ? details.hint
        : undefined;
    if (code === FRAMEWORK_DOWNGRADE) {
        const remedy = "Run `corabase upgrade` to move this project's @corabase packages forward and deploy again, "
            + "or pass `--allow-downgrade` to deploy the older release on purpose.";
        return { message, hint: serverHint ? `${serverHint}\n  ${remedy}` : remedy, code };
    }
    return { message, hint: serverHint ?? "Run `corabase cloud compute` to see what this project reserves.", code };
}

/**
 * Poll a deployment record and print new log output as it arrives. Returns the
 * terminal status; a non-success still exits non-zero, as it always has.
 *
 * `quiet` follows without printing — JSON mode, where the log stream would
 * corrupt the one object the caller is parsing.
 */
/**
 * The host a project answers on — the same one `cloud status` prints, resolved
 * the same way, so the two commands cannot disagree about where the app is.
 *
 * `undefined` on any failure: the control plane may not report a base domain,
 * and a deploy that just succeeded must not be reported as anything else
 * because a cosmetic lookup did not.
 */
export async function deployedUrl(
    client: CloudClient,
    opts: { projectId?: string; url?: string }
): Promise<string | undefined> {
    if (!opts.projectId || !opts.url) return undefined;
    try {
        const [project, baseDomain] = await Promise.all([
            client.data.table("projects").findById(opts.projectId),
            fetchTenantBaseDomain(client, opts.url)
        ]);
        if (!project) return undefined;
        return projectHost(project as { subdomain?: string; host?: string }, baseDomain);
    } catch {
        return undefined;
    }
}

/**
 * The line an in-progress build keeps rewriting at the end of its log, to prove
 * to the control plane that it is still alive.
 *
 * The control plane's own format — `HEARTBEAT_MARKER` and `heartbeatSuffix` in
 * its `functions/deploy.ts` — which appends `\n<marker><ISO time>\n` to the log
 * on every write and every 30 seconds, and drops it on the terminal write.
 */
export const BUILD_HEARTBEAT_MARKER = "⏳ Build in progress — control-plane heartbeat ";

/**
 * A deployment's log without its trailing heartbeat line: the build log itself.
 *
 * Only a heartbeat that is the last line is one. The same text anywhere else is
 * the build quoting it.
 */
export function withoutHeartbeat(logs: string): string {
    const at = logs.lastIndexOf(`\n${BUILD_HEARTBEAT_MARKER}`);
    if (at < 0) return logs;
    const newline = logs.indexOf("\n", at + 1);
    return newline === -1 || newline === logs.length - 1 ? logs.slice(0, at) : logs;
}

/**
 * What to print of a deployment's log, given everything printed so far.
 *
 * The `logs` column is not append-only. Its heartbeat line is rewritten at the
 * end on every write, and a failed static deploy replaces its whole log with
 * one line. Diffing the raw column by length therefore cut the start off every
 * new chunk — as many characters as the heartbeat that had been there — and
 * printed heartbeat fragments in their place: a failed managed deploy lost the
 * first half of its reason.
 *
 * So the heartbeat is stripped first, and the log printed so far is compared
 * with the log now. When it has only grown, the new text is printed. When it
 * was rewritten, printing resumes from the start of the first line that
 * differs, on a line of its own.
 */
export function nextLogChunk(printed: string, rowLogs: string): { chunk: string; printed: string } {
    const logs = withoutHeartbeat(rowLogs);
    if (logs.startsWith(printed)) return { chunk: logs.slice(printed.length), printed: logs };
    // Shorter and already printed: nothing new to say.
    if (printed.startsWith(logs)) return { chunk: "", printed };

    let same = 0;
    while (same < logs.length && logs[same] === printed[same]) same++;
    const lineStart = logs.lastIndexOf("\n", same - 1) + 1;
    return { chunk: `${printed.endsWith("\n") ? "" : "\n"}${logs.slice(lineStart)}`, printed: logs };
}

async function streamBuildLogs(
    client: CloudClient,
    deploymentId: string,
    opts: {
        quiet?: boolean;
        timeoutMs?: number;
        projectId?: string;
        url?: string;
        /**
         * Print "Deployment succeeded" and the URL on success. On by default
         * (`cloud logs --follow`); `deploy` turns it off and prints its own
         * summary instead, which says the same and more.
         */
        announce?: boolean;
        /** The apps this deployment ships, named in the one-line failure. */
        failedApps?: string[];
        /**
         * Called once with the state the follow ended in (a terminal status, or
         * `timeout`) before anything else happens, a non-zero exit included.
         */
        onTerminal?: (status: string) => Promise<void>;
        /**
         * How to undo this deploy, printed under the verdict when it succeeded.
         * A deploy that has just gone live is the moment somebody finds out it
         * should not have, and "how do I go back" was a question with no answer
         * in sight.
         */
        undo?: string;
        /**
         * Where the deployment row lives: `deployments`, or a preview's
         * `preview-deployments`. See `PREVIEW_DEPLOYMENTS_COLLECTION`.
         */
        collection?: string;
        /**
         * A preview being followed. Its address is printed on success instead
         * of the project's, which is production's and did not change.
         */
        preview?: Preview;
    } = {}
): Promise<{ status: string; logs: string }> {
    const quiet = opts.quiet === true;
    const timeoutMs = opts.timeoutMs ?? POLL_TIMEOUT_MS;
    // Where the rest of this build's log is. Bare `corabase cloud logs` reads
    // production's newest deployment, never a preview's.
    const logsCommandHint = opts.preview
        ? `\`corabase cloud logs --preview ${opts.preview.name} -f\``
        : "`corabase cloud logs`";
    let printed = "";
    const started = Date.now();
    /** When the current run of failed status reads began. */
    let unreadableSince: number | undefined;
    const stopIfTimedOut = async (): Promise<void> => {
        if (Date.now() - started <= timeoutMs) return;
        await opts.onTerminal?.("timeout");
        if (!quiet) console.log("");
        fail(
            `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the build to finish.`,
            `The deployment may still be running — check ${logsCommandHint}.`,
            "timeout"
        );
    };

    for (;;) {
        let dep: Deployment | undefined;
        try {
            dep = (await client.data.table(opts.collection ?? "deployments").findById(deploymentId)) as Deployment | undefined;
            unreadableSince = undefined;
        } catch (e) {
            // A read that failed says nothing about the build. A control plane
            // mid-rollout answers a request or two with a 502, and a connection
            // drops; ending the follow there reported a deploy that went on to
            // succeed as a failure, through the exit code that is its verdict.
            // So those are read again, for a while. A refusal is not transient.
            if (!transientReadFailure(e)) reportError(e, "Failed to read deployment status");
            unreadableSince ??= Date.now();
            if (Date.now() - unreadableSince > UNREADABLE_STATUS_MS) {
                await opts.onTerminal?.("status_unreadable");
                fail(
                    `Could not read deployment ${deploymentId}'s status for over a minute: ` +
                        `${e instanceof Error ? e.message : String(e)}`,
                    `The deployment may still be running — check ${logsCommandHint}.`,
                    "status_unreadable"
                );
            }
            await stopIfTimedOut();
            await sleep(POLL_INTERVAL_MS);
            continue;
        }
        if (!dep) fail(`Deployment ${deploymentId} disappeared.`, undefined, "not_found");

        const next = nextLogChunk(printed, dep.logs ?? "");
        if (!quiet && next.chunk !== "") process.stdout.write(next.chunk);
        printed = next.printed;

        if (dep.status && dep.status !== "deploying") {
            await opts.onTerminal?.(dep.status);
            if (dep.status !== "success") {
                const logs = withoutHeartbeat(dep.logs ?? "");
                const line = failureLine({ apps: opts.failedApps ?? [], status: dep.status, deploymentId, logs });
                if (quiet) {
                    // The failure still has to be reportable, and in JSON mode
                    // the build log is the only place that says why.
                    printJson({
                        error: {
                            message: line,
                            code: "deploy_failed",
                            status: null,
                            deploymentId,
                            apps: opts.failedApps ?? [],
                            reason: failureReason(logs) ?? null,
                            hint: failureHint(deploymentId, opts.preview?.name),
                            logs
                        }
                    });
                    process.exit(1);
                }
                // One line that says which app and why, under the log it came
                // from — a person scrolling up through a build log to find the
                // reason was the whole failure report before.
                console.log("");
                console.log(chalk.bold.red(`  ✗ ${line}`));
                console.log(chalk.gray(`    ${failureHint(deploymentId, opts.preview?.name)}`));
                console.log("");
                process.exit(1);
            }
            if (!quiet && opts.announce !== false) {
                console.log("");
                if (opts.preview) {
                    console.log(chalk.bold.green("  ✓ Preview deployed"));
                    for (const line of previewLines(opts.preview)) console.log(`  ${line}`);
                    console.log("");
                    return { status: dep.status, logs: withoutHeartbeat(dep.logs ?? "") };
                }
                console.log(chalk.bold.green("  ✓ Deployment succeeded"));
                // The URL. A deploy that says only "succeeded" leaves the one
                // thing the whole command was for — the address the app now
                // answers on — to a second command (`cloud status`), and the
                // person who just watched a build finish has to go and ask.
                //
                // Best-effort and silent when it cannot be resolved: a URL is
                // not worth failing a successful deploy over, and a fabricated
                // host is worse than none.
                const url = await deployedUrl(client, opts);
                if (url) console.log(`  ${chalk.cyan(`https://${url}`)}`);
                if (opts.undo) console.log(chalk.gray(`  ${opts.undo}`));
                console.log("");
            }
            return { status: dep.status, logs: withoutHeartbeat(dep.logs ?? "") };
        }

        await stopIfTimedOut();
        await sleep(POLL_INTERVAL_MS);
    }
}

/**
 * Whether a failed status read is worth reading again: no answer at all (the
 * connection failed), or one saying the control plane could not answer now.
 * Anything else — a 401, a 403, a 404 — will say the same next time.
 */
function transientReadFailure(e: unknown): boolean {
    const status = typeof e === "object" && e !== null && "status" in e && typeof e.status === "number"
        ? e.status
        : undefined;
    // `0` is how the SDK reports a request that got no response at all.
    return status === undefined || status === 0 || status === 408 || status === 429 || status >= 500;
}

/** What `corabase cloud logs` parses. Its page pairs against this. */
export const LOGS_FLAGS = {
    "--runtime": Boolean,
    "--follow": Boolean,
    "-f": "--follow",
    "--since": String,
    "--tail": Number,
    "--previous": Boolean,
    "--grep": String,
    "--level": String,
    "--raw": Boolean,
    // Boolean, with the preview named by the one positional: `deploy --preview`
    // is a boolean too, and the dispatcher's value-flag list has to be one list
    // (`value-flags.test.ts`) — a value `--preview` would eat `deploy`'s app name.
    "--preview": Boolean
} as const;

/** The flags that read the running app's log, and mean nothing for a build log. */
const RUNTIME_ONLY_FLAGS = ["--since", "--tail", "--previous", "--grep", "--level", "--raw"] as const;

/**
 * How a terminal prints one runtime line: as it came with `--raw`, else read
 * ({@link renderLine}), naming the pod when the read spans several.
 */
function runtimeLinePrinter(raw: boolean): (rec: LogRecord, pods: number) => string {
    return raw ? (rec) => paintLine(rec) : (rec, pods) => renderLine(rec, { showPod: pods > 1 });
}

export async function logsCommand(rawArgs: string[], projectRef: string): Promise<void> {
    // Strict: `--folow` used to be dropped, so a caller that asked to follow
    // the log got one snapshot and an exit code.
    const { flags: args, positionals } = parseCloudArgs({
        spec: LOGS_FLAGS,
        rawArgs,
        commandWords: 2, // cloud logs
        command: "cloud logs",
        maxPositionals: 1 // the preview, after --preview
    });
    const previewRef = positionals[0];
    if (previewRef !== undefined && !args["--preview"]) {
        fail(
            `\`corabase cloud logs ${previewRef}\`: a name here is a preview's, and needs --preview.`,
            `\`corabase cloud logs --preview ${previewRef}\` reads that preview's log.`,
            "usage"
        );
    }

    // Checked before anything is read, so a typo is a usage error rather than
    // a log that silently ignored half of what was asked.
    if (!args["--runtime"]) {
        const stray = RUNTIME_ONLY_FLAGS.filter((f) => args[f] !== undefined);
        if (stray.length > 0) {
            fail(
                `${stray.join(", ")} ${stray.length === 1 ? "reads" : "read"} the running app's log; add --runtime.`,
                "`corabase cloud logs` alone is the build log.",
                "usage"
            );
        }
    }
    if (args["--previous"] && args["--follow"]) {
        fail(
            "--previous reads a container instance that has already stopped, so there is nothing to follow.",
            "Drop --follow, or --previous to follow the running instance.",
            "usage"
        );
    }
    const since = args["--since"] === undefined ? undefined : parseSinceFlag(args["--since"]);
    if (since === null) {
        fail(`--since must be a duration like 30s, 5m or 1h, or an RFC3339 time; received "${args["--since"]}".`, undefined, "usage");
    }
    let tail: TailLimit | undefined;
    if (args["--tail"] !== undefined) {
        if (!Number.isInteger(args["--tail"]) || args["--tail"] <= 0) {
            fail(`--tail must be a positive whole number of lines; received "${args["--tail"]}".`, undefined, "usage");
        }
        tail = resolveTail(args["--tail"], true);
    }
    const level = args["--level"] === undefined ? undefined : parseLevelFlag(args["--level"]);
    // Compiled now, so a broken pattern is refused before any request.
    const filter = recordFilter({ grep: args["--grep"], level });
    const filtered = args["--grep"] !== undefined || level !== undefined;

    const { client, url } = await requireClient(rawArgs);
    const projectId = await resolveProjectRef(projectRef, client);
    const preview = args["--preview"]
        ? await resolvePreviewRef(client, projectId, previewRef)
        : undefined;

    if (args["--runtime"]) {
        if (preview && preview.backend === "production") {
            fail(
                `Preview "${preview.name}" is a static app: it runs no server of its own and calls the production backend.`,
                `Its build log is \`corabase cloud logs --preview ${preview.name}\`; production's runtime log is \`corabase cloud logs --runtime\`.`,
                "preview_static"
            );
        }
        // A filtered read searches as far back as the control plane reaches
        // and keeps the newest `--tail` MATCHES per pod: the control plane can
        // only tail, so sending `--tail` as `tailLines` searched just the
        // newest N lines and missed every older match in the window. See
        // `filterThenTail`.
        const matchTail = tail?.requested ?? SERVER_DEFAULT_TAIL_LINES;
        const query: RuntimeLogsQuery = {
            ...(since ?? {}),
            ...(filtered ? { tailLines: SERVER_MAX_TAIL_LINES } : tail ? { tailLines: tail.applied } : {}),
            ...(args["--previous"] ? { previous: true } : {}),
            ...(preview ? { preview: preview.name } : {})
        };
        const subject = preview ? `preview ${preview.name}` : `project ${projectRef}`;
        // Filtered, `--tail` counts matches, which the line ceiling does not bound.
        if (tail?.note && !filtered) note(chalk.yellow(tail.note));
        if (args["--follow"]) {
            await followRuntime(client, projectId, {
                query,
                filter,
                subject,
                preview: preview?.name,
                raw: args["--raw"] === true,
                ...(filtered ? { initialTail: matchTail } : {})
            });
            return;
        }
        let page: RuntimeLogsPage;
        try {
            page = await fetchRuntimeLogsPage(client, projectId, query);
        } catch (e) {
            reportError(e, "Failed to fetch runtime logs");
        }
        // Unfiltered, every line the control plane returned is kept.
        const read = filterThenTail(page, filter, filtered ? matchTail : Number.MAX_SAFE_INTEGER);
        const records = read.records;
        const logs = filtered ? records.map((r) => r.raw).join("\n") : (page.logs ?? null);
        const print = runtimeLinePrinter(args["--raw"] === true);
        const podCount = Math.max((page.pods ?? []).length, new Set(records.map((r) => r.pod)).size);
        emit(
            () => {
                console.log("");
                console.log(chalk.bold(`  📄 Runtime logs — ${subject}`) + (args["--previous"] ? chalk.gray("  previous instance") : ""));
                console.log("");
                printRuntimePodStates(page, preview?.name);
                if (records.length > 0) for (const r of records) console.log(print(r, podCount));
                else console.log(chalk.gray(filtered && page.logs ? "  (no line matches)" : "  (no logs)"));
                console.log("");
                if (filtered && page.logs) {
                    const kept = read.returnedLines < read.matchedLines
                        ? `the newest ${matchTail} per pod of ${read.matchedLines} matching lines`
                        : `${read.matchedLines} matching line${read.matchedLines === 1 ? "" : "s"}`;
                    console.log(chalk.gray(`  ${kept}, from ${read.scannedLines} searched.`));
                    if (read.note) console.log(chalk.yellow(`  ${read.note}`));
                    console.log("");
                }
            },
            {
                runtime: true,
                preview: preview?.name ?? null,
                logs,
                // Filtered, each pod's `lines` is what this answer holds from
                // it; `scannedLines` and `matchedLines` say what was searched.
                pods: filtered ? read.pods : (page.pods ?? []),
                state: page.state ?? null,
                message: page.message ?? null,
                truncated: page.truncated === true,
                // Where a script resumes from: pass it back as --since.
                nextSinceTime: page.nextSinceTime ?? null,
                ...(filtered
                    ? {
                        filter: {
                            grep: args["--grep"] ?? null,
                            level: level ?? null,
                            // Matches kept per pod.
                            tail: matchTail,
                            scannedLines: read.scannedLines,
                            matchedLines: read.matchedLines,
                            returnedLines: read.returnedLines,
                            scanCapped: read.scanCapped,
                            note: read.note
                        }
                    }
                    : {})
            }
        );
        return;
    }

    if (preview) {
        await previewBuildLogs(client, preview, { follow: args["--follow"] === true, projectId, url });
        return;
    }

    // Build logs: latest deployment, optionally follow if still running.
    //
    // In JSON mode the page is one object, `{ deploymentId, status, logs }`: it
    // used to be the human page whatever the mode, so `cloud logs --json | jq`
    // failed on every run. The log is the build's, without the heartbeat line a
    // running build keeps rewriting at its end.
    try {
        const dep = (await latestDeployment(client, projectId)) as Deployment | undefined;
        if (!dep) {
            emit(
                () => {
                    console.log("");
                    console.log(chalk.gray("  No deployments yet for this project."));
                    console.log("");
                },
                { deploymentId: null,
status: null,
logs: null }
            );
            return;
        }

        const deploymentId = String(dep.id);
        if (args["--follow"] && dep.status === "deploying") {
            if (!isJsonMode()) {
                console.log("");
                console.log(chalk.bold(`  📄 Build logs — deployment ${dep.id}`) + `  ${colorStatus(dep.status)}`);
                console.log("");
            }
            // Hand off to the streamer, which prints from the top and tails live.
            const { status, logs } = await streamBuildLogs(client, deploymentId, { quiet: isJsonMode(),
projectId,
url });
            emit(() => {}, { deploymentId,
status,
logs });
            return;
        }

        const logs = dep.logs == null ? null : withoutHeartbeat(dep.logs);
        emit(
            () => {
                console.log("");
                console.log(chalk.bold(`  📄 Build logs — deployment ${dep.id}`) + `  ${colorStatus(dep.status)}`);
                console.log("");
                console.log(logs ?? chalk.gray("  (no logs)"));
                console.log("");
            },
            { deploymentId,
status: dep.status ?? null,
logs }
        );
    } catch (e) {
        reportError(e, "Failed to fetch build logs");
    }
}


/* ═══════════════════════════════════════════════════════════════
   cloud logs --preview / --runtime helpers
   ═══════════════════════════════════════════════════════════════ */

/**
 * The preview `--preview <ref>` names: by name, or by the id of the
 * deployment that built it (what a failed preview deploy prints). With no ref,
 * the project's only preview — and when there are several, their names.
 */
async function resolvePreviewRef(client: CloudClient, projectId: string, ref: string | undefined): Promise<Preview> {
    let res: unknown;
    try {
        res = await client.functions.invoke<unknown>(PREVIEWS_FUNCTION, undefined, { method: "GET", path: projectId });
    } catch (e) {
        if (isPreviewsUnavailable(e)) {
            fail("This control plane does not serve preview deployments.", undefined, "previews_unavailable");
        }
        reportError(e, "Failed to list previews");
    }
    const rows = typeof res === "object" && res !== null && "previews" in res && Array.isArray(res.previews) ? res.previews : [];
    const previews = rows.map(previewFrom).filter((p): p is Preview => p !== null);
    if (ref === undefined) {
        if (previews.length === 1) return previews[0];
        fail(
            previews.length === 0 ? "This project has no previews." : "Which preview? This project has several.",
            previews.length === 0
                ? "Make one with `corabase cloud deploy --preview`."
                : `Name one: ${previews.map((p) => `\`corabase cloud logs --preview ${p.name}\``).join(", ")}.`,
            previews.length === 0 ? "not_found" : "usage"
        );
    }
    const wanted = ref.trim();
    const found = previews.find((p) => p.name === wanted.toLowerCase()) ?? previews.find((p) => p.deploymentId === wanted);
    if (!found) {
        fail(
            `No preview named "${wanted}" on this project.`,
            previews.length > 0
                ? `Its previews: ${previews.map((p) => p.name).join(", ")}.`
                : "It has none. Make one with `corabase cloud deploy --preview`.",
            "not_found"
        );
    }
    return found;
}

/** A preview's build log: printed, or followed while it is still building. */
async function previewBuildLogs(
    client: CloudClient,
    preview: Preview,
    opts: { follow: boolean; projectId: string; url: string }
): Promise<void> {
    if (!preview.deploymentId) {
        fail(`Preview "${preview.name}" has no deployment yet.`, undefined, "not_found");
    }
    const deploymentId = preview.deploymentId;
    try {
        const dep = (await client.data.table(PREVIEW_DEPLOYMENTS_COLLECTION).findById(deploymentId)) as Deployment | undefined;
        if (!dep) fail(`Preview "${preview.name}"'s deployment ${deploymentId} is gone.`, undefined, "not_found");
        const heading = (): void => {
            console.log("");
            console.log(chalk.bold(`  📄 Build logs — preview ${preview.name}, deployment ${deploymentId}`) + `  ${colorStatus(dep.status)}`);
            console.log("");
        };
        if (opts.follow && dep.status === "deploying") {
            if (!isJsonMode()) heading();
            const { status, logs } = await streamBuildLogs(client, deploymentId, {
                quiet: isJsonMode(),
                projectId: opts.projectId,
                url: opts.url,
                collection: PREVIEW_DEPLOYMENTS_COLLECTION,
                preview
            });
            emit(() => {}, { preview: preview.name, deploymentId, status, logs });
            return;
        }
        const logs = dep.logs == null ? null : withoutHeartbeat(dep.logs);
        emit(
            () => {
                heading();
                console.log(logs ?? chalk.gray("  (no logs)"));
                console.log("");
            },
            { preview: preview.name, deploymentId, status: dep.status ?? null, logs }
        );
    } catch (e) {
        reportError(e, "Failed to fetch the preview's build log");
    }
}

/** The pods that are not plainly running, and what to do about each. */
function printRuntimePodStates(page: RuntimeLogsPage, preview?: string): void {
    if (page.state === "no_pods") {
        console.log(chalk.yellow(`  ${page.message ?? "No pods are running for this project."}`));
        console.log("");
        return;
    }
    if (page.state === "error" && page.message) {
        console.log(chalk.red(`  ${page.message}`));
        console.log("");
        return;
    }
    let any = false;
    for (const p of page.pods ?? []) {
        if (p.state === "ok") continue;
        any = true;
        const line = describeEvent({ event: "pod_state", pod: p.pod, state: p.state, message: p.message ?? null }, { preview });
        if (line) console.log(chalk.yellow(`  ${line}`));
    }
    if (any) console.log("");
}

/** Resolve after `ms`, or at once when `signal` aborts. Never keeps the process alive past an abort. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * `cloud logs --runtime --follow`: poll until Ctrl-C, then exit 0.
 *
 * In JSON mode stdout is NDJSON — one compact object per line, `{"type":"line",
 * "ts","pod","text","level"}` for a log line and `{"type":"event","event",…}` for a pod
 * starting, restarting or going, a reconnect — so a reader can act on each as
 * it arrives. On a terminal the events are narration, on stderr.
 */
async function followRuntime(
    client: CloudClient,
    projectId: string,
    opts: {
        query: RuntimeLogsQuery;
        filter: (rec: LogRecord) => boolean;
        subject: string;
        preview?: string;
        /** Print lines as they came (`--raw`) instead of read. */
        raw: boolean;
        /** Filtered: the matches per pod the first poll prints. */
        initialTail?: number;
    }
): Promise<void> {
    const json = isJsonMode();
    const print = runtimeLinePrinter(opts.raw);
    const controller = new AbortController();
    const onSigint = (): void => controller.abort();
    // `once`: a second Ctrl-C while a request is in flight kills the process
    // the ordinary way instead of queueing another stop.
    process.once("SIGINT", onSigint);

    const sink: FollowSink = json
        ? {
            line: (r) => process.stdout.write(`${JSON.stringify({ type: "line", ts: r.ts, pod: r.pod, text: r.text, level: lineLevel(r.text) })}\n`),
            event: (e) => process.stdout.write(`${JSON.stringify({ type: "event", ...e })}\n`)
        }
        : {
            line: (r, ctx) => console.log(print(r, ctx.pods)),
            event: (e) => {
                const text = describeEvent(e, { preview: opts.preview });
                if (text) note(chalk.gray(text), "");
            }
        };

    if (!json) {
        console.log("");
        console.log(chalk.bold(`  📄 Runtime logs — ${opts.subject}`) + chalk.gray("  following, Ctrl-C to stop"));
        console.log("");
    }
    try {
        await followRuntimeLogs(
            {
                fetch: (q) => fetchRuntimeLogsPage(client, projectId, q),
                sleep: abortableSleep,
                signal: controller.signal,
                sink,
                now: () => performance.now(),
                isTransient: transientReadFailure
            },
            { initial: opts.query, filter: opts.filter, ...(opts.initialTail !== undefined ? { initialTail: opts.initialTail } : {}) }
        );
    } catch (e) {
        reportError(e, "Failed to follow runtime logs");
    } finally {
        process.removeListener("SIGINT", onSigint);
    }
    if (!json) note(chalk.gray("Stopped."), "");
}

