/**
 * Deploying a project as a managed **bundle** rather than a source build.
 *
 * `corabase cloud deploy --bundle` builds the bundle, tars it, uploads it to the
 * control plane's bundle endpoint, and triggers a deploy carrying the bundle id
 * and its generated manifest. The control plane resolves a runtime from the
 * manifest's range and runs the platform image with this bundle — the managed
 * path. A project not in managed mode, or one whose bundle fails intake, is told
 * so by the control plane; this side just packages and hands it over.
 *
 * The pieces here are separated from the network calls so they can be tested: the
 * manifest read, the tar packaging, and the request body assembly are pure enough
 * to check without a control plane.
 */
import fs from "fs";
import path from "path";
import { spawn, execFileSync } from "child_process";
import type { RebaseBundleManifest } from "@corabase/types";
import type { RebuildSource } from "./rebuild-source";
import { toolStdio } from "../../utils/tool-stdio";

/** Read and shallow-validate a built bundle's manifest. */
export function readBundleManifest(bundleDir: string): RebaseBundleManifest {
    const manifestPath = path.join(bundleDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
        throw new Error(
            `No manifest.json in ${bundleDir}. Run \`corabase build\` first.`
        );
    }
    let manifest: RebaseBundleManifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as RebaseBundleManifest;
    } catch (err) {
        throw new Error(`${manifestPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (typeof manifest.bundleFormat !== "number" || !manifest.runtime?.range) {
        throw new Error(`${manifestPath} is not a valid bundle manifest.`);
    }
    return manifest;
}

/**
 * The control plane's cap on an uploaded bundle: its `MAX_BUNDLE_BYTES`, which
 * it checks before reading the body.
 */
export const MAX_BUNDLE_UPLOAD_BYTES = 1024 * 1024 * 1024;

/**
 * Tar a built bundle into a gzipped archive.
 *
 * `node_modules` goes in only with `withModules`: a tree the build vendored for
 * the runtime's platform is the point of vendoring, while one installed into a
 * prebuilt bundle by hand was installed for whatever machine ran it.
 */
export function packBundle(bundleDir: string, outPath: string, options: { withModules?: boolean } = {}): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(
            "tar",
            // `--no-xattrs` (plus COPYFILE_DISABLE) keeps macOS from writing
            // `LIBARCHIVE.xattr.com.apple.provenance` headers into the archive,
            // which GNU tar on the runtime image then warns about once per file.
            // Harmless, but it buries real extraction errors in noise.
            ["-czf", outPath, "--no-xattrs", ...(options.withModules ? [] : ["--exclude", "node_modules"]), "-C", bundleDir, "."],
            // Only a deploy packs a bundle, and a deploy's stdout may be its JSON result.
            { stdio: toolStdio(true),
env: { ...process.env,
COPYFILE_DISABLE: "1" } }
        );
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}`))));
    });
}

/**
 * Pack a bundle for upload, with the dependency tree the build vendored for it.
 *
 * Vendoring is what lets a pod untar and boot rather than spending 35-55s of
 * every start in `npm install`, which is the bulk of a new instance's time to
 * ready. The control plane streams an archive in both directions, so its size
 * costs that process nothing.
 *
 * A vendored tree that takes the archive over the cap is left out rather than
 * failing the deploy: a bundle without its dependencies still boots, only more
 * slowly. `modulesLeftOut` says that happened.
 */
export async function packBundleForUpload(
    bundleDir: string,
    outPath: string,
    manifest: RebaseBundleManifest,
    maxBytes: number = MAX_BUNDLE_UPLOAD_BYTES
): Promise<{ bytes: number; modulesLeftOut: boolean }> {
    if (manifest.deps?.vendored === true) {
        await packBundle(bundleDir, outPath, { withModules: true });
        const bytes = fs.statSync(outPath).size;
        if (bytes <= maxBytes) return { bytes, modulesLeftOut: false };
        fs.rmSync(outPath, { force: true });
        await packBundle(bundleDir, outPath, { withModules: false });
        return { bytes: refuseOverCap(outPath, maxBytes), modulesLeftOut: true };
    }
    await packBundle(bundleDir, outPath, { withModules: false });
    return { bytes: refuseOverCap(outPath, maxBytes), modulesLeftOut: false };
}

/** The archive's size, or a refusal naming the limit: nothing can be left out of it now. */
function refuseOverCap(archive: string, maxBytes: number): number {
    const bytes = fs.statSync(archive).size;
    if (bytes > maxBytes) {
        throw new Error(
            `The bundle is ${(bytes / 1024 / 1024).toFixed(1)} MB without its dependencies, over the ` +
            `${Math.round(maxBytes / 1024 / 1024)} MB upload limit.`
        );
    }
    return bytes;
}

/**
 * Assemble the deploy-trigger body for a bundle deploy.
 *
 * The manifest travels with the trigger so the control plane can validate intake
 * without unpacking the uploaded archive first — a rejection (native deps, no
 * matching runtime) is then a fast, cheap answer.
 */
/** The commit a bundle was built from, as far as the working directory knows. */
export interface BundleCommit {
    hash: string;
    message: string;
}

/**
 * The commit HEAD is on, read here because here is the only place it exists.
 *
 * A bundle deploy has no repository anywhere near the control plane: the CLI
 * builds a tarball and uploads it, so the three paths `deploy.ts` documents for
 * learning a commit — clone, `ls-remote`, or "there is no repo at all" — all
 * resolve to the third. Every bundle deployment therefore recorded an empty
 * hash, which is 291 of the 305 rows in production: a Deployments list where
 * almost nothing says what it shipped.
 *
 * But the CLI is standing IN the repository. `git -C <dir> log -1` answers
 * exactly, message included — the one thing even the git-build path cannot get
 * from `ls-remote`.
 *
 * Returns null rather than guessing, for every reason it can fail: no git, not a
 * repository, no commits yet. The server records what it is given and nothing
 * more, so null here stays `UNKNOWN_COMMIT_HASH` there.
 *
 * A dirty tree is NOT reported as a different commit. The bundle may contain
 * uncommitted work, and the honest statement about that is "built from a tree at
 * <hash>", not a fabricated identifier — the same rule the rest of this file
 * follows about inventing values.
 */
export function bundleCommit(cwd: string, run: (args: string[]) => string = gitIn(cwd)): BundleCommit | null {
    try {
        const hash = run(["rev-parse", "--short=7", "HEAD"]).trim();
        if (!/^[0-9a-f]{7,40}$/.test(hash)) return null;
        // `%s` is the subject alone. A full body would put newlines into a
        // single-line column that the console renders in a table row.
        const message = run(["log", "-1", "--pretty=%s"]).trim();
        return { hash, message };
    } catch {
        return null;
    }
}

/** `git -C <cwd> …`, as a function, so `bundleCommit` is testable without a repo. */
function gitIn(cwd: string): (args: string[]) => string {
    return (args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

export function bundleDeployBody(input: {
    projectId: string;
    bundleId: string;
    manifest: RebaseBundleManifest;
    app?: string;
    message?: string;
    /**
     * Every app this repository declares in `corabase.json`, so the platform can
     * register the whole set rather than only the one being deployed.
     */
    declaredApps?: DeclaredApp[];
    /**
     * What HEAD said when this bundle was built, or null outside a repository.
     *
     * Omitted from the body entirely when null — an absent field and an empty
     * one are the same to the server, and sending `""` would make "we did not
     * look" indistinguishable from "we looked and there was nothing".
     */
    commit?: BundleCommit | null;
    /**
     * The source this bundle was built from, uploaded so a platform upgrade can
     * rebuild it on a newer release. Omitted when none was uploaded — `--no-source`,
     * a static app, or an upload that failed — never sent empty.
     */
    rebuildSource?: RebuildSource | null;
    /** `--allow-downgrade`: deploy a bundle built on an older release than the project runs. */
    allowFrameworkDowngrade?: boolean;
}): Record<string, unknown> {
    return {
        projectId: input.projectId,
        bundleId: input.bundleId,
        bundleManifest: input.manifest,
        app: input.app ?? input.manifest.app ?? "backend",
        client: "cli",
        frameworkVersion: input.manifest.runtime?.builtAgainst,
        ...(input.declaredApps?.length ? { declaredApps: input.declaredApps } : {}),
        ...(input.message ? { message: input.message } : {}),
        ...(input.commit
            ? { gitCommitHash: input.commit.hash, gitCommitMessage: input.commit.message }
            : {}),
        ...(input.rebuildSource
            ? {
                rebuildSource: {
                    sourceId: input.rebuildSource.sourceId,
                    projectPath: input.rebuildSource.projectPath,
                    buildEnv: input.rebuildSource.buildEnv
                }
            }
            : {}),
        ...(input.allowFrameworkDowngrade ? { allowFrameworkDowngrade: true } : {})
    };
}

/** An app as `corabase.json` declares it, reduced to what the registry stores. */
export interface DeclaredApp {
    name: string;
    type: string;
}

/**
 * The apps a project manifest declares.
 *
 * A deploy only ever ships ONE app's bundle, so the trigger alone could never
 * tell the platform that the repository also contains a web frontend and an
 * admin panel — and the Apps page, whose whole job is to show the set, listed a
 * single entry called "backend". Sending the declared set fixes that without
 * pretending the others are deployed: the platform registers them, and their
 * status says what is actually true.
 */
export function declaredAppsFrom(manifest: { apps?: Record<string, { type?: string }> } | null | undefined): DeclaredApp[] {
    const apps = manifest?.apps;
    if (!apps || typeof apps !== "object") return [];
    return Object.entries(apps)
        .filter(([name]) => name.trim().length > 0)
        // Two types, and the control plane accepts exactly those — anything else
        // is a registration it would reject, which shows up as deploy noise
        // rather than as the manifest error it actually is. `backend` is the
        // narrow case; everything a repository declares that is not the backend
        // is served as files.
        .map(([name, value]) => ({ name,
type: value?.type === "backend" ? "backend" : "static" }));
}

/** Upload a bundle archive; returns the control-plane bundle id. */
export async function uploadBundle(
    url: string,
    token: string,
    projectId: string,
    tarPath: string
): Promise<string> {
    const res = await fetch(
        `${url}/api/functions/deploy/bundle/upload?projectId=${encodeURIComponent(projectId)}`,
        {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`,
"Content-Type": "application/gzip" },
            // Read from disk as it is sent: the archive can be far larger than
            // anything worth holding in memory, and a Blob still declares its
            // length, which the control plane checks before reading a byte.
            body: await fs.openAsBlob(tarPath)
        }
    );
    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Bundle upload failed (${res.status}): ${body || res.statusText}`);
    }
    const data = (await res.json()) as { bundleId?: string };
    if (!data.bundleId) throw new Error("Bundle upload endpoint did not return a bundle id.");
    return data.bundleId;
}

/** One DNS record a hostname needs, as the control plane lists it. */
export interface DeployHostRecord {
    type: string;
    name: string;
    values: string[];
}

/**
 * A hostname an app in this deploy is declared on, as the deploy found it.
 *
 * The control plane registers each one on the project as it deploys — an app
 * whose `path` is `https://admin.example.com` needs that host on the project
 * before anything can route it — and a new one starts `pending`, because it is
 * served only once its DNS is published and verified. `records` is what to
 * publish, present for a pending host.
 */
export interface DeployHost {
    host: string;
    status: "verified" | "pending";
    records?: DeployHostRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordFrom(value: unknown): DeployHostRecord | null {
    if (!isRecord(value) || typeof value.type !== "string" || typeof value.name !== "string") return null;
    const values = Array.isArray(value.values) ? value.values.filter((v): v is string => typeof v === "string") : [];
    return values.length > 0 ? { type: value.type, name: value.name, values } : null;
}

/**
 * The `hosts` a deploy response carries, read defensively.
 *
 * `undefined` when there is no such field, which is what a control plane that
 * predates host-routed apps answers: the caller then leaves `hosts` out of its
 * own output rather than reporting an empty set nobody looked for. An entry
 * with no hostname is dropped, and any status but `verified` is pending — the
 * same rule `cloud domains` reads rows by, because an unreadable status must
 * not print as live.
 */
export function deployHostsFrom(response: unknown): DeployHost[] | undefined {
    if (!isRecord(response) || !Array.isArray(response.hosts)) return undefined;
    const hosts: DeployHost[] = [];
    for (const entry of response.hosts) {
        if (!isRecord(entry) || typeof entry.host !== "string" || entry.host === "") continue;
        const records = Array.isArray(entry.records)
            ? entry.records.map(recordFrom).filter((r): r is DeployHostRecord => r !== null)
            : [];
        hosts.push({
            host: entry.host,
            status: entry.status === "verified" ? "verified" : "pending",
            ...(records.length > 0 ? { records } : {})
        });
    }
    return hosts;
}

/**
 * What to tell somebody whose deploy declared a hostname that is not live yet.
 *
 * A deploy that succeeds with an app on a hostname nobody can reach reads as a
 * broken deploy, so each pending host gets its own block: that it is registered
 * but waiting, the records to create, and the command that finishes the job.
 * The records come from the control plane, never composed here — A or CNAME
 * depends on apex-vs-subdomain and on the ingress behind the project, which
 * the CLI cannot know. Plain text: the caller colours it.
 */
export function pendingHostNotices(hosts: DeployHost[]): Array<{ headline: string; details: string[] }> {
    return hosts
        .filter(host => host.status !== "verified")
        .map(({ host, records }) => ({
            headline: `${host} is registered on this project, but not served until its DNS is verified.`,
            details: [
                ...(records?.length
                    ? [
                        "Create these records with your DNS provider:",
                        ...records.map(record => `  ${record.type}  ${record.name}  →  ${record.values.join(", ")}`)
                    ]
                    : ["See the records it needs with `corabase cloud domains list`."]),
                `Then run \`corabase cloud domains verify ${host}\`.`
            ]
        }));
}
