/**
 * CLI command: corabase build [app...]
 *
 * Builds the apps a repository declares in `corabase.json`.
 *
 * For a `backend` app this produces a **bundle** — compiled tables,
 * functions and schema plus a manifest — which is the artifact the runtime
 * loads. For `static` and bundled `admin` apps it runs the declared build
 * command and reports where the output landed.
 *
 * A project with no manifest, or one whose backend has been ejected to its own
 * entrypoint, falls back to the previous behaviour: run every workspace's own
 * `build` script. Nothing that built before stops building.
 */
import fs from "fs";
import path from "path";
import chalk from "chalk";
import { execa } from "execa";
import type { RebaseAppConfig, RebaseStaticAppConfig } from "@corabase/types";
import { requireProjectRoot } from "../utils/project";
import { assertBackendGuarded } from "../utils/backend-guard";
import { parseCommandArgs, UsageError, wantsHelp } from "../utils/args";
import { detectPackageManager, getPMCommands, type PMCommands } from "../utils/package-manager";
import { cliVersion } from "../utils/version";
import { toolStdio } from "../utils/tool-stdio";
import {
    buildableApps,
    findBackendApp,
    formatAppAddress,
    loadManifest,
    ManifestError,
    resolveBackendPaths,
    staticAppAddress
} from "../manifest";
import { legacyCollectionsDir, legacyLayoutRefusal } from "../utils/legacy-layout";
import {
    buildBundle,
    buildStaticBundle,
    detectFrameworkDepDrift,
    DEFAULT_BUNDLE_DIR,
    UNVENDORED_COST,
    unvendoredReason,
    VENDOR_SIZE_WARN_BYTES
} from "../bundle";
import { assertBuiltForPath, foldFrontendIntoBundle, staticBuildEnv } from "../fold-static";
import { deriveOptionsFor, deriveResourceGraph, RESOURCE_GRAPH_FILENAME, writeResourceGraphFile } from "../resources/derive";

function printHelp(): void {
    console.log(`
${chalk.bold("corabase build")} — build the apps declared in corabase.json

${chalk.bold("Usage")}
  corabase build [app...]        Build the named apps (default: all)

${chalk.bold("Options")}
  --output, --out <dir>        Bundle output directory (default: ${DEFAULT_BUNDLE_DIR});
                               one app at a time
  --skip-type-check            Compile without type checking (faster; use for iteration only)
  --skip-schema                Do not regenerate the database schema from the tables
  --no-static                  Do not fold the frontend into the backend bundle (each
                               static app still gets its own bundle)
  --skip-static-build          Fold the frontend as already built, without running its
                               build command — for CI that built it in an earlier step
  --no-vendor                  Do not install dependencies into the bundle (they
                               install on every pod start instead, ~40-60s slower)
  --vendor                     Install them whatever the tree's size — for a
                               deploy that builds from source and never uploads it
  --workspace                  Run every workspace's own build script instead
  -h, --help                   Show this help

${chalk.bold("Examples")}
  corabase build                 Build every app in this repository
  corabase build backend         Build only the backend bundle
  corabase build web             Build only the "web" static app
`.trim());
}

/**
 * The two commands that turn a custom-runtime app into an image.
 *
 * Exported for the test, because the failure this replaced was in the printed
 * text and nowhere else. It said:
 *
 *     docker build -f backend/Dockerfile .
 *
 * for every custom backend, and the `.` was a guess — `context` was validated,
 * stored on the config, and read by nothing. For the reference project that
 * guess is wrong: `app/backend/Dockerfile` opens by copying `pnpm-lock.yaml`
 * and `pnpm-workspace.yaml`, which live at the monorepo root, so the command
 * `corabase build` handed you died on its first instruction. The deploy that
 * actually works, `infra/cloudbuild.yaml`, has always said
 * `-f app/backend/Dockerfile .` from the root.
 *
 * `dockerfile` is relative to `corabase.json`; `context` is too, and may point
 * above it. Docker resolves `-f` against the working directory, not the
 * context, so the path has to be re-expressed against wherever the command
 * runs — which is what the old line never did and is the whole reason it
 * could not be right for both.
 */
export function dockerBuildHint(
    projectRoot: string,
    name: string,
    app: { dockerfile?: string; context?: string },
    pm: PMCommands = getPMCommands(detectPackageManager(projectRoot))
): string[] {
    const dockerfile = app.dockerfile ?? "Dockerfile";
    const context = app.context ?? ".";
    const contextDir = path.resolve(projectRoot, context);
    const fromContext = path.relative(contextDir, path.resolve(projectRoot, dockerfile));

    const build = `${chalk.cyan(pm.runWorkspace(name, "build").join(" "))}`;

    // A Dockerfile outside its own context is legal to `docker build` but means
    // nothing it copies is reachable, so there is no command to offer. Say what
    // is wrong instead of printing one that cannot work.
    if (fromContext.startsWith("..")) {
        return [
            chalk.dim(`    ${build}`),
            chalk.yellow(`    ⚠ ${dockerfile} is outside the build context (${context}) — nothing it COPYs is reachable.`),
            chalk.dim(`      Widen "context" in corabase.json, or move the Dockerfile inside it.`)
        ];
    }

    const docker = chalk.cyan(`docker build -f ${fromContext} .`);
    return context === "."
        ? [chalk.dim(`    ${build}  then  ${docker}`)]
        : [chalk.dim(`    ${build}`), chalk.dim(`    ${chalk.cyan(`cd ${context}`)} && ${docker}`)];
}

export async function buildCommand(rawArgs: string[] = []): Promise<void> {
    if (wantsHelp(rawArgs)) {
        printHelp();
        return;
    }

    const { flags: args, positionals: requested } = parseCommandArgs({
        spec: {
            "--output": String,
            // `--out` kept as an accepted alias. `generate-sdk` has always
            // spelled this `--output`, and two names for one concept across one
            // CLI is a thing you have to remember rather than know. `--output`
            // is canonical now; `--out` still works so no script breaks.
            "--out": "--output",
            "--skip-type-check": Boolean,
            /* Do not install the declared dependencies into the bundle. The
               bundle still works — it installs them at boot, as every bundle did
               before vendoring existed — so this is for a build that must not
               shell out to npm, not for a smaller artifact. */
            "--no-vendor": Boolean,
            /* Keep the installed tree whatever its size. The size ceiling
               protects an upload that a source-built deploy never performs, so
               that path needs a way to say so. */
            "--vendor": Boolean,
            "--skip-schema": Boolean,
            /* Do not fold the frontend into the backend bundle. For a project
               that publishes its frontend elsewhere and does not want the assets
               travelling with its API. */
            "--no-static": Boolean,
            /* Fold assets that are already built, without re-running the app's
               build command — for a CI job that built the frontend in an earlier
               step. */
            "--skip-static-build": Boolean,
            "--workspace": Boolean
        },
        rawArgs,
        commandWords: 1,
        command: "build"
    });

    const projectRoot = requireProjectRoot();

    if (args["--workspace"]) {
        await runWorkspaceBuilds(projectRoot);
        return;
    }

    let loaded;
    try {
        loaded = loadManifest(projectRoot);
    } catch (err) {
        if (err instanceof ManifestError) {
            console.error(chalk.red(`✗ ${err.message}`));
            for (const issue of err.issues) {
                console.error(chalk.red(`    ${issue.path ? `${issue.path}: ` : ""}${issue.message}`));
            }
            process.exit(1);
        }
        throw err;
    }

    const { manifest, source } = loaded;

    let targets = buildableApps(manifest);
    if (requested.length > 0) {
        const known = new Set(targets.map(t => t.name));
        const unknown = requested.filter(name => !known.has(name));
        if (unknown.length > 0) {
            console.error(chalk.red(`✗ Unknown app(s): ${unknown.join(", ")}`));
            console.error(chalk.dim(`  This repository declares: ${targets.map(t => t.name).join(", ") || "(none)"}`));
            process.exit(1);
        }
        targets = targets.filter(t => requested.includes(t.name));
    }

    if (targets.length === 0) {
        console.log(chalk.yellow("No buildable apps declared. Nothing to do."));
        return;
    }

    // An ejected backend owns its own build; the workspace scripts are the only
    // thing that knows how to run it.
    const backend = findBackendApp(manifest);
    if (!backend && source === "synthesized") {
        console.log(chalk.dim("No corabase.json found — building workspace packages.\n"));
        await refuseUnguardedFrontend(projectRoot);
        await runWorkspaceBuilds(projectRoot);
        return;
    }

    // `--output` names one bundle directory, resolved from where it was typed.
    // It is refused for a build that produces several bundles rather than
    // handed to each: every bundle build empties its directory first, so the
    // last app built deleted the others' and the build still reported success.
    const output = args["--output"] ? path.resolve(process.cwd(), args["--output"]) : undefined;
    const bundled = targets.filter(({ app }) =>
        (app.type === "backend" && app.runtime !== "custom") ||
        (app.type === "static" && Boolean(app.build) && Boolean(app.output)));
    if (output && bundled.length > 1) {
        throw new UsageError(
            `--output names one bundle directory, and this build produces ${bundled.length}: ` +
            `${bundled.map(t => t.name).join(", ")}. Build one app into it: ` +
            `corabase build ${bundled[0].name} --output ${args["--output"]}`
        );
    }

    // Before the frontend guard and everything else: on a project still on
    // config/collections every later check fails for a reason that is not the
    // one to fix, and none of them names the command that fixes it.
    for (const { app } of targets) {
        if (app.type !== "backend" || app.runtime === "custom") continue;
        const tablesDir = resolveBackendPaths(app, projectRoot).tables;
        const legacy = legacyCollectionsDir(projectRoot, tablesDir);
        if (!legacy) continue;
        const refusal = legacyLayoutRefusal(legacy, tablesDir);
        console.error(chalk.red(`✗ ${refusal.message}`));
        console.error(chalk.dim(`  ${refusal.hint}`));
        process.exit(1);
    }

    console.log(`${chalk.bold("Corabase")} — building ${targets.length} app(s)\n`);

    await refuseUnguardedFrontend(projectRoot);

    // Each static app is built once per run, whichever consumer gets to it
    // first: folding into the backend bundle, or its own static bundle.
    const builtApps = new Set<string>();

    for (const { name, app } of targets) {
        console.log(chalk.cyan(`▸ ${name}`) + chalk.dim(` (${app.type})`));

        if (app.type === "backend" && app.runtime === "custom") {
            // An ejected backend's artifact is an IMAGE, not a bundle. Building
            // one anyway produced a `dist-bundle/` the project never deploys,
            // which is worse than doing nothing: it looks like the thing that
            // ships. The workspace's own `build` script compiles this app, and
            // the Dockerfile turns it into the image.
            console.log(chalk.dim("  custom runtime — this project builds its own image, not a bundle"));
            for (const line of dockerBuildHint(projectRoot, name, app)) console.log(line);
            console.log("");
            continue;
        }

        if (app.type === "backend") {
            // Derived per backend app, because each has its own config
            // directory. Issues are fatal here rather than reported: a bundle
            // whose manifest is missing a bucket the code declares would deploy
            // into a tenant with nothing provisioned for it, and the first sign
            // would be uploads failing in production.
            const { graph: resourceGraph, issues } = await deriveResourceGraph(deriveOptionsFor(projectRoot, app));
            if (issues.length > 0) {
                console.error(chalk.red(`\n  ✗ ${issues.length} problem(s) in the declared resources:\n`));
                for (const issue of issues) console.error(`    ${chalk.bold(issue.path)}  ${issue.message}`);
                console.error("");
                process.exitCode = 1;
                return;
            }
            // Written alongside the bundle so the repository records what this
            // project needs. `corabase resources --check` is what keeps it honest.
            // Committed, so a change to it is said: the first build of a
            // scaffold otherwise left it untracked with no word on what it is.
            if (writeResourceGraphFile(projectRoot, resourceGraph).changed) {
                console.log(chalk.dim(`  ${RESOURCE_GRAPH_FILENAME} updated — commit it: it records what this project needs from a host`));
            }

            /* The framework pins, read before the build and reported after it.
               Ranges no single version satisfies are refused by `buildBundle`
               itself, before it builds anything, for every command that builds
               a bundle. */
            const drift = detectFrameworkDepDrift(projectRoot, cliVersion());

            const result = await buildBundle({
                projectRoot,
                appName: name,
                app,
                outDir: output,
                runtimeRange: manifest.corabase,
                resources: resourceGraph,
                skipTypeCheck: args["--skip-type-check"],
                skipSchema: args["--skip-schema"],
                vendor: args["--no-vendor"] ? false : (args["--vendor"] ? true : undefined)
            });
            const rel = path.relative(projectRoot, result.outDir);
            console.log(chalk.green(`  ✓ bundle → ${rel}/`));
            // A headless build has no schema version — the API is introspected
            // from the live database at boot — and interpolating it anyway left
            // the summary ending in a dangling `schema `, which reads as a value
            // that failed to render rather than one that does not exist.
            const schemaVersion = result.manifest.schemaVersion;
            console.log(chalk.dim(
                `    ${result.tableCount} table(s)${schemaVersion ? `, schema ${schemaVersion}` : ""}`
            ));
            /* Say what the bundle's cold start will be, at the one moment
               anyone is listening.

               A vendored bundle starts in about five seconds; one that installs
               at boot takes forty to sixty, on EVERY pod start — an eviction, a
               node failure, an OOM, a runtime rollout. That is not a build
               detail, it is what each of those events costs in downtime, and it
               is invisible until an incident unless it is said here. */
            const unvendored = unvendoredReason(result);
            if (result.vendor.vendored) {
                console.log(chalk.dim(`    dependencies installed into the bundle (${result.vendor.target?.os}/${result.vendor.target?.cpu})`));
                if ((result.vendor.bytes ?? 0) > VENDOR_SIZE_WARN_BYTES) {
                    const mb = Math.round((result.vendor.bytes ?? 0) / (1024 * 1024));
                    /* The limit is on the *compressed* upload and this is the
                       tree on disk, so a number above 1024 does not mean the
                       upload fails — but "1600 MB, close to the 1 GB limit"
                       reads as nonsense and got ignored for exactly that
                       reason. Say which quantity is which. */
                    console.log(chalk.yellow(
                        `    ⚠ the installed tree is ${mb} MB on disk — enough to risk the control plane's 1 GB ` +
                        "limit on the compressed upload"));
                    console.log(chalk.dim("      Shrink the declared dependencies, or rebuild with --no-vendor."));
                }
            } else if (unvendored) {
                console.log(chalk.yellow(`    ⚠ dependencies not bundled: ${unvendored}`));
                console.log(chalk.dim(`      ${UNVENDORED_COST}`));
            } else {
                console.log(chalk.dim("    no dependencies to install — nothing to bundle"));
            }

            if (result.manifest.hooks.native) {
                const names = (result.manifest.hooks.nativeModules ?? []).map(m => m.name).join(", ");
                console.log(chalk.yellow(`    ⚠ native dependencies detected: ${names}`));
                console.log(chalk.dim("      These cannot run on the managed runtime. See `corabase doctor`."));
            }

            /* Framework pins older than this CLI.

               Warned here because this is the only moment anyone can be told.
               Locally every `@corabase/*` resolves through pnpm's workspace and
               `link:` overrides to the checkout, so the version strings in
               package.json are never exercised — the project runs fine on a
               developer's machine while declaring something years old. Those
               strings are first honoured when the runtime npm-installs them in
               the cloud, and by then the symptom is a tenant that boots and then
               misbehaves against its database.

               A warning rather than a hard failure: the CLI cannot know that a
               newer package has actually been published, and refusing to build
               over a guess would be worse than saying it out loud. (`drift` was
               read before the build, above.) */
            if (drift.behind.length > 0) {
                console.log(chalk.yellow(`    ⚠ framework dependencies older than this CLI (${cliVersion()}):`));
                for (const dep of drift.behind) {
                    console.log(chalk.dim(`      ${dep.name}@${dep.range}  (${dep.file})`));
                }
                console.log(chalk.dim("      The image supplies the server, but your bundle supplies the database"));
                console.log(chalk.dim("      driver — a newer runtime does not update it."));
                console.log(chalk.dim(`      Run \`${upgradeToThisCli()}\`, then rebuild.`));
            } else if (drift.disagreeing.length > 0) {
                console.log(chalk.yellow(`    ⚠ mixed @corabase versions declared: ${drift.disagreeing.join(", ")}`));
                console.log(chalk.dim("      These are published together and expect to run together."));
                console.log(chalk.dim(`      Run \`${upgradeToThisCli()}\` to pin them alike, then rebuild.`));
            }

            /* Fold the project's static apps into the backend bundle, so ONE
               runtime serves the site at `/`, the admin at `/admin` and the API
               at `/api` — the shape the scaffolded template produces and the
               shape a custom container already had.

               Without this, moving a project to the managed runtime silently
               removed its website: the API answered perfectly and every page
               404'd, because the managed pod runs the backend bundle and nothing
               else. Parity with the container being replaced is the only honest
               baseline for calling managed a drop-in.

               `--no-static` opts out, for a project that publishes its frontend
               somewhere else and does not want the assets in its bundle. */
            if (!args["--no-static"]) {
                const folded = await foldFrontendIntoBundle({
                    projectRoot,
                    manifest,
                    bundleDir: result.outDir,
                    skipBuild: args["--skip-static-build"] === true,
                    builtApps,
                    log: (m) => console.log(m)
                }).catch((err: unknown) => {
                    console.error(chalk.red(`    ✗ ${err instanceof Error ? err.message : String(err)}`));
                    process.exit(1);
                });
                for (const outcome of folded ?? []) {
                    console.log(
                        chalk.green(`    ✓ ${outcome.appName} folded in`) +
                        chalk.dim(` (${outcome.fileCount} file(s) → served at ${formatAppAddress(outcome)})`)
                    );
                }
            }
        } else if (app.type === "static") {
            await buildAssetApp(projectRoot, name, app, manifest.corabase, output, { builtApps }).catch((err: unknown) => {
                console.error(chalk.red(`  ✗ ${err instanceof Error ? err.message : String(err)}`));
                process.exit(1);
            });
        }

        console.log("");
    }

    console.log(chalk.green("✓ Build complete."));
}

/**
 * Build a static app and package it into a static bundle.
 *
 * Runs the app's own build command, checks it produced the declared output, then
 * packages that output into a `static`-kind bundle — the same deployable shape as
 * a backend bundle, so a frontend or admin app deploys through the identical
 * path and runs on the identical image, just serving files instead of an API.
 *
 * Throws when the build fails or produces nothing usable, so the caller answers
 * in its own way: `corabase build` with a red line, `corabase cloud deploy --json`
 * with its JSON error.
 */
export async function buildAssetApp(
    projectRoot: string,
    name: string,
    app: RebaseAppConfig,
    runtimeRange: string,
    outOverride?: string,
    /**
     * `quietStdout`: every line, the build command's included, goes to stderr. See `toolStdio`.
     * `builtApps`: the static apps already built in this run (see `FoldOptions.builtApps`).
     */
    options: { quietStdout?: boolean; builtApps?: Set<string> } = {}
): Promise<string | undefined> {
    const asset = app as RebaseStaticAppConfig;
    // The path part is what the app is built for and mounted at; the hostname,
    // when `path` names one, only travels in the bundle.
    const address = staticAppAddress(name, asset);
    const basePath = address.path;
    const say = (line: string): void => {
        if (options.quietStdout) console.error(line);
        else console.log(line);
    };

    if (!asset.build) {
        say(chalk.dim("  no build command declared — skipping"));
        return undefined;
    }

    if (options.builtApps?.has(name)) {
        say(chalk.dim("  built once already in this run — packaging that output"));
    } else {
        try {
            await execa(asset.build, {
                cwd: projectRoot,
                stdio: toolStdio(options.quietStdout),
                shell: true,
                env: staticBuildEnv(basePath, name)
            });
        } catch {
            throw new Error(`build command failed for "${name}"`);
        }
        options.builtApps?.add(name);
    }

    if (!asset.output) {
        say(chalk.yellow("  no output directory declared — built, but nothing to bundle"));
        return undefined;
    }

    const outputPath = path.join(projectRoot, asset.output);
    if (!fs.existsSync(outputPath)) {
        // The command exited 0 but produced nothing where the manifest says it
        // should. Bundling that would ship an empty site.
        throw new Error(`declared output "${asset.output}" does not exist after building`);
    }

    // The assets were built for `basePath`; refusing here is the difference
    // between a build error and a blank page nobody can diagnose.
    const indexHtml = path.join(outputPath, "index.html");
    if (fs.existsSync(indexHtml)) {
        assertBuiltForPath(fs.readFileSync(indexHtml, "utf8"), basePath, name);
    }

    // Per-app bundle directory, so a project's several static apps do not clobber
    // one another or the backend's `dist-bundle`.
    const outDir = outOverride
        ? path.resolve(process.cwd(), outOverride)
        : path.join(projectRoot, `dist-bundle-${name}`);
    const result = buildStaticBundle({
        projectRoot,
        appName: name,
        assetsDir: outputPath,
        outDir,
        runtimeRange,
        path: basePath,
        host: address.host,
        spa: asset.spa ?? true,
        cms: asset.cms,
        routes: asset.routes,
        frameAncestors: asset.frameAncestors,
        redirects: asset.redirects,
        cleanUrls: asset.cleanUrls
    });
    const rel = path.relative(projectRoot, result.outDir);
    say(
        chalk.green(`  ✓ static bundle → ${rel}/`) +
        chalk.dim(` (${result.fileCount} file(s) → served at ${formatAppAddress(address)})`)
    );
    return result.outDir;
}

/**
 * The `corabase upgrade` line the drift warnings print.
 *
 * Aimed at this CLI's own version, because that is what the warning measured
 * against: "older than this CLI" is answered by moving to exactly this CLI, not
 * to whatever `latest` happens to be — which, on a canary, is older still.
 */
function upgradeToThisCli(): string {
    const version = cliVersion();
    return version === "unknown" ? "corabase upgrade" : `corabase upgrade --to ${version}`;
}

/**
 * Refuse to build a frontend whose Vite config lacks `rebaseBackendGuard()`.
 *
 * The CLI runs each app's own build command rather than driving Vite, so it
 * cannot add the guard to the build; it refuses to run the build without it.
 * Without the guard nothing stops a value import of `backend/` from shipping
 * server hooks to the browser (`utils/backend-guard.ts`).
 */
async function refuseUnguardedFrontend(projectRoot: string): Promise<void> {
    try {
        await assertBackendGuarded(projectRoot);
    } catch (err) {
        console.error(chalk.red(`✗ ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
    }
}

/** The pre-manifest behaviour: build every workspace package. */
async function runWorkspaceBuilds(projectRoot: string): Promise<void> {
    const pm = detectPackageManager(projectRoot);
    const cmds = getPMCommands(pm);
    const buildCmd = cmds.runAll("build");

    console.log(`${chalk.bold("Corabase")} — Building all workspaces with ${chalk.cyan(pm)}...\n`);

    try {
        await execa(buildCmd[0], buildCmd.slice(1), {
            cwd: projectRoot,
            stdio: "inherit"
        });
    } catch {
        console.error(chalk.red("\n✗ Build failed."));
        process.exit(1);
    }
}
