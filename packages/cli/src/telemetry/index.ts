import { ensureMachineId, ensureProjectId, readConfig, writeConfig } from "./identity";
import { buildEvent, TelemetryEvent, TelemetryEventName } from "./payload";
import { readProjectPolicy } from "./project";
import { parseEnvBoolean } from "@corabase/types";

export { TELEMETRY_SCHEMA_VERSION, bucket, durationBucket, errorClass, buildEvent, sanitize } from "./payload";
export type { TelemetryEvent, TelemetryEventName, TelemetryValue } from "./payload";
export { configPath, readConfig, writeConfig } from "./identity";
export type { TelemetryConfig } from "./identity";
export { readProjectPolicy } from "./project";
export type { ProjectTelemetryPolicy } from "./project";

/**
 * Where events go. Overridable so a fork can point at its own collector, and so
 * the tests never touch the network.
 */
export const DEFAULT_TELEMETRY_ENDPOINT = "https://app.corabase.dev/api/functions/telemetry";

export function endpoint(): string {
    return process.env.CORABASE_TELEMETRY_ENDPOINT?.trim() || DEFAULT_TELEMETRY_ENDPOINT;
}

/**
 * Set to anything but a spelled no.
 *
 * The conventions behind these variables make presence the signal —
 * `CI=woodpecker` is a CI run, `DO_NOT_TRACK=please` is an answer — so a value
 * the parser does not recognise still counts, and the refusal holds. Only the
 * platform's spellings of no turn one off. It was `!== "0"` for two of them and
 * `!== "false"` for `CI`, so `CI=0` read as a runner.
 */
function setAndNotNo(value: string | undefined): boolean {
    return value !== undefined && value.trim() !== "" && parseEnvBoolean(value) !== false;
}

/** Why nothing would be sent right now, or `null` when it would. */
export type SuppressionReason =
    | "not_asked"
    | "declined"
    | "do_not_track"
    | "rebase_telemetry_disabled"
    | "ci"
    | "project_opt_out";

/**
 * The one function that decides whether anything leaves the machine.
 *
 * Every path is a refusal except the last, which is the point: consent is
 * opt-in, so the default answer at every branch — never asked, unreadable
 * config, a set env var, a CI runner — is no.
 *
 * `DO_NOT_TRACK` is honoured because it is the cross-tool convention
 * (consoledonottrack.com); a user who has set it globally has already answered
 * this question and should not be asked again by us.
 *
 * `CI` is refused for a different reason: a build runner is not a person, and
 * counting one is both useless and misleading. A single pipeline re-running on
 * every push would otherwise outweigh every real developer in the data.
 *
 * A project's own `"telemetry": false` is checked *before* the machine setting,
 * because it has to beat an individual opt-in to be worth anything — see
 * project.ts on why the reverse is refused.
 */
export function suppressionReason(
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd()
): SuppressionReason | null {
    if (setAndNotNo(env.DO_NOT_TRACK)) return "do_not_track";
    if (setAndNotNo(env.CORABASE_TELEMETRY_DISABLED)) return "rebase_telemetry_disabled";
    if (setAndNotNo(env.CI)) return "ci";
    if (readProjectPolicy(cwd) === "opt_out") return "project_opt_out";

    const config = readConfig();
    if (config.enabled === undefined) return "not_asked";
    if (!config.enabled) return "declined";
    return null;
}

export function isEnabled(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): boolean {
    return suppressionReason(env, cwd) === null;
}

/**
 * Record the user's answer. `false` is final — nothing prompts again.
 *
 * Returns whether the choice could actually be persisted. A read-only or full
 * home directory makes `writeConfig` throw, and the direction of that failure
 * matters enormously: someone turning sharing **off** who sees a stack trace,
 * or worse sees nothing, is left sharing. The caller is expected to say so and
 * point at `CORABASE_TELEMETRY_DISABLED`, which needs no disk.
 */
export function setConsent(enabled: boolean): boolean {
    const config = readConfig();
    try {
        writeConfig({
            ...config,
            enabled,
            decidedAt: new Date().toISOString(),
            // An id is minted only on acceptance. Generating one at decline
            // time would create the very record the user just refused.
            machineId: enabled ? (config.machineId ?? undefined) : undefined
        });
        if (enabled) ensureMachineId();
        return true;
    } catch {
        return false;
    }
}

/**
 * Build the event that *would* be sent, without sending it.
 *
 * This is what `corabase telemetry show` prints, and it is deliberately the same
 * function the sender uses — a preview assembled by separate code is a promise
 * that drifts. Returns `null` when nothing would be sent, so the command can
 * say why instead of showing a payload that is never going anywhere.
 */
export function previewEvent(
    event: TelemetryEventName,
    properties: Record<string, unknown> = {},
    projectRoot?: string
): TelemetryEvent | null {
    const config = readConfig();
    if (!config.machineId) return null;
    return buildEvent(event, properties, {
        machineId: config.machineId,
        projectId: projectRoot ? ensureProjectId(projectRoot) : undefined
    });
}

/**
 * Send one event, or quietly do nothing.
 *
 * Three properties this must hold, in order of importance:
 *
 *  1. **It never throws.** Telemetry failing is not a reason for `corabase dev`
 *     to fail. Every error is swallowed.
 *  2. **It never blocks meaningfully.** A two-second ceiling, after which the
 *     command carries on regardless — a collector having a bad day must not
 *     become the CLI hanging.
 *  3. **It never sends without consent.** Enforced here rather than at the call
 *     sites, so a new call site cannot get it wrong.
 */
export async function recordEvent(
    event: TelemetryEventName,
    properties: Record<string, unknown> = {},
    options: { projectRoot?: string; timeoutMs?: number } = {}
): Promise<void> {
    try {
        // The project's own policy is read relative to the project being acted
        // on, not the shell's cwd — `corabase dev` run from a subdirectory must
        // still see its own repository's opt-out.
        if (!isEnabled(process.env, options.projectRoot ?? process.cwd())) return;

        const machineId = ensureMachineId();
        const projectId = options.projectRoot ? ensureProjectId(options.projectRoot) : undefined;
        const payload = buildEvent(event, properties, { machineId,
projectId });

        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 2000);
        try {
            await fetch(endpoint(), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
                signal: abort.signal
            });
        } finally {
            clearTimeout(timer);
        }
    } catch {
        // Deliberately silent. A warning here would be worse than useless: it
        // draws attention to a subsystem the user opted into and cannot act on,
        // in the middle of output they were actually reading.
    }
}
