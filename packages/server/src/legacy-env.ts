/**
 * Environment variables before the rename to Corabase (2026-11-30).
 *
 * Every variable Corabase reads is spelled `CORABASE_*`. A deployment, an
 * `.env` file or a Cloud project set up before the rename says `REBASE_*`, and
 * must keep working without an edit: so each `REBASE_X` is copied to
 * `CORABASE_X` when `CORABASE_X` is not set. The new name wins when both are.
 *
 * Imported first by the package entry (`index.ts`), so it runs before any
 * module that reads a variable at import time. The CLI binary and the container
 * entrypoint carry the same few lines, because they run before this package is
 * loaded.
 */

export const LEGACY_ENV_PREFIX = "REBASE_";
export const ENV_PREFIX = "CORABASE_";

/** What each `CORABASE_X` was set to by the copy, so a later copy can tell its own value from one the deployment set. */
const copied = new Map<string, string | undefined>();

/**
 * Copy each `REBASE_*` variable to its `CORABASE_*` name when that is unset.
 * Returns the names it filled. Safe to call more than once.
 *
 * Called again when a backend is built, not only at import: imports are
 * hoisted, so code that sets `process.env.REBASE_X` after importing the
 * package ran after the first copy, and its value never reached `CORABASE_X`
 * (medicalmotion's `REBASE_MIGRATE_ON_BOOT=none`). A value this function copied
 * earlier is refreshed (or removed with its source); one the deployment set
 * itself is never touched — the new name wins — and
 * {@link legacyEnvironmentConflicts} reports it instead.
 */
export function aliasLegacyEnvironment(env: Record<string, string | undefined> = processEnv()): string[] {
    const filled: string[] = [];
    for (const [next, value] of copied) {
        const key = LEGACY_ENV_PREFIX + next.slice(ENV_PREFIX.length);
        if (env[next] === value && env[key] === undefined) {
            delete env[next];
            copied.delete(next);
        }
    }
    for (const key of Object.keys(env)) {
        if (!key.startsWith(LEGACY_ENV_PREFIX)) continue;
        const next = ENV_PREFIX + key.slice(LEGACY_ENV_PREFIX.length);
        const ours = copied.has(next) && env[next] === copied.get(next);
        if (env[next] !== undefined && !ours) continue;
        if (env[next] === env[key]) continue;
        env[next] = env[key];
        copied.set(next, env[key]);
        filled.push(next);
    }
    return filled;
}

/**
 * The variables set under both names to different values, which the copy
 * leaves alone because the `CORABASE_*` one wins. Names only: a value may be a
 * secret.
 */
export function legacyEnvironmentConflicts(env: Record<string, string | undefined> = processEnv()): Array<{ legacy: string; current: string }> {
    const conflicts: Array<{ legacy: string; current: string }> = [];
    for (const key of Object.keys(env)) {
        if (!key.startsWith(LEGACY_ENV_PREFIX)) continue;
        const next = ENV_PREFIX + key.slice(LEGACY_ENV_PREFIX.length);
        if (env[next] !== undefined && env[key] !== undefined && env[next] !== env[key]) conflicts.push({ legacy: key, current: next });
    }
    return conflicts.sort((a, b) => a.legacy.localeCompare(b.legacy));
}

function processEnv(): Record<string, string | undefined> {
    return typeof process === "object" && process?.env ? process.env : {};
}

aliasLegacyEnvironment();
