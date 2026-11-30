/**
 * Deployment lifecycle: `corabase cloud deployments list`, `rollback`, `cancel`.
 *
 * The rollback rule is the load-bearing part. A rollback is only honoured for a
 * SUCCESSFUL deploy that recorded an artefact — an `imageUrl` from a custom
 * build, or a `bundleId` from a managed deploy; anything else 409s
 * `deploy_not_rollbackable` server-side. So this module never offers — and
 * refuses to invoke — a rollback the server would reject, exactly mirroring the
 * console's `isRollbackable`.
 */
import chalk from "chalk";
import {
    requireClient,
    requireProject,
    displayProjectRef,
    parseCloudArgs,
    emit,
    confirmDestructive,
    colorStatus,
    keyValues,
    success,
    fail,
    reportError,
    type CloudClient,
    cloudRows,
    cloudRow
} from "./context";

/** A deployment row, as the data API hands it back (camel or snake columns). */
export interface DeploymentRow {
    id: string | number;
    status?: string;
    createdAt?: string | Date;
    created_at?: string | Date;
    finishedAt?: string | Date;
    finished_at?: string | Date;
    imageUrl?: string;
    image_url?: string;
    bundleId?: string;
    bundle_id?: string;
    rollbackOf?: string;
    rollback_of?: string;
    triggeredBy?: string;
    triggered_by?: string;
    triggerSource?: string;
    trigger_source?: string;
    triggeredByUserId?: string;
    triggered_by_user_id?: string;
    gitCommitHash?: string;
    gitCommitMessage?: string;
    deployMessage?: string;
    deploy_message?: string;
    frameworkVersion?: string;
    framework_version?: string;
}

function str(dep: DeploymentRow, camel: keyof DeploymentRow, snake: keyof DeploymentRow): string | null {
    const raw = (dep[camel] ?? dep[snake]) as unknown;
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}

function isoOf(dep: DeploymentRow, camel: keyof DeploymentRow, snake: keyof DeploymentRow): string | null {
    const raw = (dep[camel] ?? dep[snake]) as unknown;
    if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw.toISOString();
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}

function deploymentImage(dep: DeploymentRow): string | null {
    return str(dep, "imageUrl", "image_url");
}

/**
 * The bundle a managed deploy shipped, or null.
 *
 * A managed deploy publishes no image — the platform image is the platform's
 * half of the runtime — so this is the artefact a rollback restores there.
 */
function deploymentBundle(dep: DeploymentRow): string | null {
    return str(dep, "bundleId", "bundle_id");
}

/**
 * The backend's rule EXACTLY (`rollbackTargetOf`): a rollback is honoured only
 * for a successful deploy that recorded an image or a bundle. Any other row
 * 409s `deploy_not_rollbackable`.
 *
 * The bundle half was missing, and it took the whole managed tier with it: a
 * managed deploy records no image, so `corabase cloud rollback` refused every
 * managed project before it even asked the server.
 */
export function isRollbackable(dep: DeploymentRow): boolean {
    return dep.status === "success" && (deploymentImage(dep) !== null || deploymentBundle(dep) !== null);
}

/** The image or bundle a deploy shipped, as one comparable value. */
function artefactOf(dep: DeploymentRow): string {
    const image = deploymentImage(dep);
    return image !== null ? `image:${image}` : `bundle:${deploymentBundle(dep) ?? ""}`;
}

/** What a rollback needs, said the way a refusal should say it. */
const ROLLBACKABLE_RULE = "needs a successful deploy that recorded an image or a bundle";

/** finishedAt − createdAt in ms, or null (still running / missing / skewed). */
export function deploymentDurationMs(dep: DeploymentRow): number | null {
    const created = isoOf(dep, "createdAt", "created_at");
    const finished = isoOf(dep, "finishedAt", "finished_at");
    if (!created || !finished) return null;
    const a = new Date(created).getTime();
    const b = new Date(finished).getTime();
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    const ms = b - a;
    return ms >= 0 ? ms : null;
}

function formatDuration(ms: number): string {
    const totalSec = Math.max(0, Math.round(ms / 1000));
    if (totalSec < 60) return `${totalSec}s`;
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
    const h = Math.floor(m / 60);
    const mm = m % 60;
    return mm ? `${h}h ${mm}m` : `${h}h`;
}

const TRIGGERED_BY = ["user", "automation", "unknown"] as const;
const TRIGGER_SOURCES = ["console", "cli", "webhook", "unknown"] as const;

export function triggerInfo(dep: DeploymentRow): { by: string; source: string; userId: string } {
    const byRaw = (dep.triggeredBy ?? dep.triggered_by) as unknown;
    const srcRaw = (dep.triggerSource ?? dep.trigger_source) as unknown;
    const by = typeof byRaw === "string" && (TRIGGERED_BY as readonly string[]).includes(byRaw) ? byRaw : "unknown";
    const source =
        typeof srcRaw === "string" && (TRIGGER_SOURCES as readonly string[]).includes(srcRaw) ? srcRaw : "unknown";
    return { by,
source,
userId: str(dep, "triggeredByUserId", "triggered_by_user_id") ?? "" };
}

/** Shape one deployment row into the stable JSON view the CLI publishes. */
export function deploymentView(dep: DeploymentRow): Record<string, unknown> {
    const durationMs = deploymentDurationMs(dep);
    return {
        id: String(dep.id),
        status: dep.status ?? null,
        createdAt: isoOf(dep, "createdAt", "created_at"),
        finishedAt: isoOf(dep, "finishedAt", "finished_at"),
        durationMs,
        image: deploymentImage(dep),
        // Published beside `image` rather than folded into it: they are
        // different artefacts from different halves of the platform, and a
        // script that pinned one would silently match the other.
        bundle: deploymentBundle(dep),
        rollbackOf: str(dep, "rollbackOf", "rollback_of"),
        isRollback: str(dep, "rollbackOf", "rollback_of") !== null,
        rollbackable: isRollbackable(dep),
        trigger: triggerInfo(dep),
        // The caller's own label for this deploy, and the framework THIS BUNDLE
        // installed. Without them a `--source` project's history is N rows
        // carrying an identical placeholder commit message, distinguishable only
        // by timestamp — which is not enough to answer "did mine go out?".
        //
        // Published as `builtAgainst` — the manifest field it comes from
        // (`runtime.builtAgainst`, read off the installed `@corabase/server`) —
        // and NOT as `frameworkVersion`, which is what `cloud status` calls the
        // framework the runtime IMAGE ships. The two are routinely different:
        // the image supplies the server, the bundle supplies the driver. Under
        // one name they read as the control plane disagreeing with itself, and
        // that is how this was reported as a bug.
        message: str(dep, "deployMessage", "deploy_message"),
        builtAgainst: str(dep, "frameworkVersion", "framework_version"),
        commit: {
            hash: str(dep, "gitCommitHash", "gitCommitHash"),
            message: str(dep, "gitCommitMessage", "gitCommitMessage")
        }
    };
}

/** What `POST /api/functions/deploy/cancel` answers. */
export interface CancelResponse {
    success: boolean;
    /**
     * The deployment that was cancelled — `null` when there was none.
     *
     * Nullable because "nothing was in flight" is a real, successful outcome
     * and not an error: a project's `status` column can claim `deploying` while
     * no deployment row backs the claim, and cancelling is what clears it.
     */
    deploymentId: string | null;
    buildJobDeleted: boolean;
    /** The request cleared a stuck `deploying` claim rather than stopping a build. */
    unstranded?: boolean;
    /** The status the project settled on when it did. */
    projectStatus?: string | null;
}

/**
 * What `corabase cloud cancel` says it did.
 *
 * Split out of the command because there are now two outcomes behind one
 * `success: true`, and only one of them is "a build was stopped". The control
 * plane learned to clear a project stranded at `deploying` with no deployment
 * row behind it — the state `prospector` was wedged in for five days — and it
 * reports that through this same endpoint. An unbranched caller printed
 * "Cancelled deployment null" for it, which reads as a bug in the thing that
 * had just fixed the bug.
 *
 * The ABSENT ID is what decides, not the `unstranded` flag: the flag is the
 * server being explicit, and it is the newer half of the contract. Branching on
 * the id means a client that meets a control plane which grew the behaviour
 * without the flag still says something true.
 */
export function cancelView(res: CancelResponse): {
    /** The headline, for `success()`. */
    headline: string;
    /** Dimmed follow-ups, printed under it. */
    notes: string[];
    /** The stable JSON view, which is what a piped run gets. */
    json: Record<string, unknown>;
} {
    const deploymentId = res.deploymentId ? String(res.deploymentId) : null;
    const projectStatus =
        typeof res.projectStatus === "string" && res.projectStatus.length > 0 ? res.projectStatus : null;

    if (!deploymentId) {
        return {
            headline:
                "No deploy was in flight — cleared this project's stuck 'deploying' status" +
                (projectStatus ? ` (now ${chalk.bold(projectStatus)})` : ""),
            notes: ["Its status claimed a deploy that no deployment backed. Redeploy is available again."],
            json: { success: true,
deploymentId: null,
buildJobDeleted: false,
unstranded: true,
projectStatus }
        };
    }

    return {
        headline: `Cancelled deployment ${chalk.bold(deploymentId)}`,
        notes: res.buildJobDeleted ? ["The build job was deleted."] : [],
        json: { success: true,
deploymentId,
buildJobDeleted: Boolean(res.buildJobDeleted),
unstranded: Boolean(res.unstranded),
projectStatus }
    };
}

async function fetchDeployments(client: CloudClient, projectId: string, limit = 100): Promise<DeploymentRow[]> {
    const res = await client.data.table("deployments").find({
        where: { project: ["==", projectId] },
        orderBy: ["createdAt", "desc"],
        limit
    });
    return cloudRows<DeploymentRow>(res.data);
}

/**
 * Rows shown when `--limit` is not given.
 *
 * History is unbounded and grows one row per deploy, so "all of it" is the
 * wrong default in both directions: a wall of near-identical lines in a
 * terminal, and — since JSON mode is entered automatically for any non-TTY
 * stdout — a project's entire history dumped at anything that pipes the
 * command. Recent deploys are what the question is almost always about.
 */
export const DEFAULT_DEPLOYMENTS_LIMIT = 20;

/** Hard ceiling on `--limit`, matching the backend's own page size. */
const MAX_DEPLOYMENTS_LIMIT = 100;

/** `--limit N`, bounded. A garbage value is a refusal, never a silent default. */
export function parseDeploymentsLimit(raw: number | undefined): number {
    if (raw === undefined) return DEFAULT_DEPLOYMENTS_LIMIT;
    if (!Number.isInteger(raw) || raw < 1 || raw > MAX_DEPLOYMENTS_LIMIT) {
        fail(`--limit must be a whole number between 1 and ${MAX_DEPLOYMENTS_LIMIT}.`, undefined, "usage");
    }
    return raw;
}

export async function deploymentsListCommand(rawArgs: string[]): Promise<void> {
    // `--limit` is validated below and a typo of it must not silently fall back
    // to the default page — the refusal is the whole point of the bound.
    const { flags: args } = parseCloudArgs({
        spec: { "--limit": Number,
"--all": Boolean },
        rawArgs,
        commandWords: 2, // cloud deployments
        command: "cloud deployments list",
        maxPositionals: 1 // the `list` action word, when written out
    });
    const limit = args["--all"] ? MAX_DEPLOYMENTS_LIMIT : parseDeploymentsLimit(args["--limit"]);
    const { client } = await requireClient(rawArgs);
    const projectId = await requireProject(rawArgs, client);
    const projectRef = displayProjectRef(rawArgs);
    try {
        const rows = await fetchDeployments(client, projectId, limit);
        const views = rows.map(deploymentView);
        // Never let a truncated list read as a complete one. `truncated` is in
        // the JSON for the same reason the note is in the human output.
        const truncated = views.length === limit;
        emit(
            () => {
                console.log("");
                console.log(chalk.bold(`  🚀 Deployments — project ${projectRef}`));
                console.log("");
                if (!views.length) {
                    console.log(chalk.gray("  No deployments yet. Deploy with `corabase cloud deploy`."));
                    console.log("");
                    return;
                }
                for (const v of views) {
                    const dur = v.durationMs !== null ? formatDuration(v.durationMs as number) : chalk.gray("running");
                    const trig = (v.trigger as { source: string }).source;
                    const roll = v.rollbackable ? chalk.green(" ↺ rollbackable") : "";
                    console.log(
                        `  ${chalk.gray(`[${v.id}]`)} ${colorStatus(v.status as string)}  ${chalk.gray(String(v.createdAt ?? "—"))}  ${dur}  ${chalk.gray(trig)}${roll}`
                    );
                    // The label and the framework this bundle was built against
                    // are what make one row distinguishable from the next;
                    // indented under it so the status line stays scannable when
                    // they are absent. Spelled "built against" so it cannot be
                    // read as the framework `cloud status` reports, which is the
                    // image's.
                    const label = [v.message, v.builtAgainst ? `built against @corabase/* ${v.builtAgainst}` : null]
                        .filter(Boolean)
                        .join("  ·  ");
                    if (label) console.log(`      ${chalk.gray(label)}`);
                }
                if (truncated) {
                    console.log("");
                    console.log(chalk.gray(`  Showing the ${limit} most recent. Use \`--limit N\` or \`--all\` for more.`));
                }
                console.log("");
            },
            { projectId,
limit,
truncated,
deployments: views }
        );
    } catch (e) {
        reportError(e, "Failed to list deployments");
    }
}

/**
 * The deployment id `rollback`/`cancel` was given, if any.
 *
 * Both take an optional id, which is what made the old operand filter so easy
 * to trip: `corabase cloud rollback -p acme` — the documented way to act on an
 * unlinked project — read `--project`'s value as the id and refused with
 * "Deployment acme not found", and `cancel -p acme` sent "acme" to the server
 * as the deployment to cancel. Strict parsing consumes the flag with its value,
 * so an id given as a flag value is never mistaken for an argument.
 */
export function resolveDeploymentIdArg(rawArgs: string[], command: string) {
    const { flags, positionals } = parseCloudArgs({
        spec: {},
        rawArgs,
        commandWords: 2, // cloud <rollback|cancel>
        command,
        maxPositionals: 1
    });
    return { flags,
id: positionals[0] };
}

/**
 * One deployment by id, when it belongs to `projectId`; undefined otherwise.
 *
 * A read that fails is "not found" too: the caller's refusal says so, and the
 * control plane checks the same ownership again before rolling back.
 */
async function deploymentOfProject(
    client: CloudClient,
    deploymentId: string,
    projectId: string
): Promise<DeploymentRow | undefined> {
    let row: Record<string, unknown> | undefined;
    try {
        row = (await client.data.table("deployments").findById(deploymentId)) as Record<string, unknown> | undefined;
    } catch {
        return undefined;
    }
    if (!row) return undefined;
    const owner = row.project ?? row.projectId ?? row.project_id;
    const ownerId = typeof owner === "object" && owner !== null && "id" in owner ? owner.id : owner;
    if (ownerId !== undefined && ownerId !== null && String(ownerId) !== projectId) return undefined;
    return cloudRow<DeploymentRow>(row);
}

export async function rollbackCommand(rawArgs: string[]): Promise<void> {
    // `rollback [deploymentId]` — the id, when given, is the only argument.
    const { flags: args, id: explicitId } = resolveDeploymentIdArg(rawArgs, "cloud rollback");
    const { client } = await requireClient(rawArgs);
    const projectId = await requireProject(rawArgs, client);
    const projectRef = displayProjectRef(rawArgs);

    // Fetch history — the only step here that can fail with a server error.
    let rows: DeploymentRow[];
    try {
        rows = await fetchDeployments(client, projectId);
    } catch (e) {
        reportError(e, "Failed to read deployment history");
    }
    if (!rows!.length) fail("No deployments to roll back to.", undefined, "no_deployments");

    // Select + validate the target OUTSIDE any catch — a refusal here is a
    // deliberate exit, never a server error to re-wrap.
    let target: DeploymentRow | undefined;
    if (explicitId) {
        // The page is the newest 100. An id named outright may be older, so it
        // is read on its own before it is called missing.
        target = rows!.find((d) => String(d.id) === explicitId) ?? await deploymentOfProject(client, explicitId, projectId);
        if (!target) fail(`Deployment ${explicitId} not found for project ${projectRef}.`, undefined, "not_found");
        // Refuse locally rather than let the server 409 — this is the safety
        // contract, mirrored from the backend's rollback rule.
        if (!isRollbackable(target!)) {
            fail(
                `Deployment ${explicitId} is not rollbackable (${ROLLBACKABLE_RULE}).`,
                "List candidates with `corabase cloud deployments list`.",
                "deploy_not_rollbackable"
            );
        }
    } else {
        const rollbackable = rows!.filter(isRollbackable);
        if (!rollbackable.length) {
            fail(
                `No rollbackable deployment found (${ROLLBACKABLE_RULE}).`,
                "List history with `corabase cloud deployments list`.",
                "deploy_not_rollbackable"
            );
        }
        const newest = rows![0];
        // A static app deployed on its own succeeded and recorded no bundle:
        // the backend serving now is the newest rollbackable deploy, and
        // re-deploying it changes nothing. What changed cannot be rolled back.
        if (newest.status === "success" && !isRollbackable(newest)) {
            fail(
                `The newest deployment, ${newest.id}, published a static app on its own, which cannot be rolled back yet; ` +
                `the backend deployment ${rollbackable[0].id} is the one serving now.`,
                "Deploy the last good version of the app again, or name the deployment to roll back to: `corabase cloud rollback <id>`.",
                "deploy_not_rollbackable"
            );
        }
        // Prefer the previous good artefact when the newest deploy is itself
        // good — rolling back to what is live, or to an earlier deploy of the
        // same image or bundle, is a no-op; otherwise (the newest failed) the
        // most recent good one.
        if (String(rollbackable[0].id) === String(newest.id)) {
            const live = artefactOf(newest);
            target = rollbackable.find((d) => artefactOf(d) !== live);
            if (!target) {
                fail(
                    `Deployment ${newest.id} is live, and no earlier deployment shipped something else to roll back to.`,
                    "A rollback needs a project that has deployed successfully at least twice. List history with `corabase cloud deployments list`.",
                    "deploy_not_rollbackable"
                );
            }
        } else {
            target = rollbackable[0];
        }
    }

    await confirmDestructive({
        yes: Boolean(args["--yes"]),
        prompt: `Roll project ${projectRef} back to deployment ${target!.id}? This starts a new deployment.`
    });

    try {
        const res = await client.functions.invoke<{
            success: boolean;
            deployment: { id: string };
            rolledBackTo: string;
            // Exactly one is non-null, and which one says whether a custom
            // build's image or a managed deploy's bundle is being restored.
            imageUrl: string | null;
            bundleId: string | null;
        }>("deploy", { projectId,
deploymentId: String(target!.id),
client: "cli" }, { path: "rollback" });

        emit(
            () => {
                success(`Rolling back to deployment ${chalk.bold(String(target!.id))}`);
                keyValues([
                    ["New deployment", res.deployment?.id ? String(res.deployment.id) : undefined],
                    ["Rolled back to", res.rolledBackTo],
                    // Only the one that applies. Printing "Image: —" at somebody
                    // who has never had an image is the same wrong answer the
                    // refusal used to give.
                    ["Image", res.imageUrl ?? undefined],
                    ["Bundle", res.bundleId ?? undefined]
                ]);
                console.log(chalk.gray("  Follow it with `corabase cloud logs -f`."));
                console.log("");
            },
            {
                success: true,
                deploymentId: res.deployment?.id ?? null,
                rolledBackTo: res.rolledBackTo,
                imageUrl: res.imageUrl ?? null,
                bundleId: res.bundleId ?? null
            }
        );
    } catch (e) {
        reportError(e, "Failed to roll back");
    }
}

export async function cancelCommand(rawArgs: string[]): Promise<void> {
    const { flags: args, id: explicitId } = resolveDeploymentIdArg(rawArgs, "cloud cancel");
    const { client } = await requireClient(rawArgs);
    const projectId = await requireProject(rawArgs, client);
    const projectRef = displayProjectRef(rawArgs);

    await confirmDestructive({
        yes: Boolean(args["--yes"]),
        prompt: `Cancel the in-flight build for project ${projectRef}?`
    });

    try {
        const res = await client.functions.invoke<CancelResponse>(
            "deploy",
            explicitId ? { projectId,
deploymentId: explicitId } : { projectId },
            { path: "cancel" }
        );
        const view = cancelView(res);
        emit(
            () => {
                success(view.headline);
                for (const note of view.notes) console.log(chalk.gray(`  ${note}`));
                console.log("");
            },
            view.json
        );
    } catch (e) {
        const err = e as { status?: number };
        if (err?.status === 404) {
            fail("No deployment in progress to cancel.", undefined, "not_found");
        }
        reportError(e, "Failed to cancel deployment");
    }
}
