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

/**
 * Copy each `REBASE_*` variable to its `CORABASE_*` name when that is unset.
 * Returns the names it filled. Safe to call more than once.
 */
export function aliasLegacyEnvironment(env: Record<string, string | undefined> = processEnv()): string[] {
    const filled: string[] = [];
    for (const key of Object.keys(env)) {
        if (!key.startsWith(LEGACY_ENV_PREFIX)) continue;
        const next = ENV_PREFIX + key.slice(LEGACY_ENV_PREFIX.length);
        if (env[next] !== undefined) continue;
        env[next] = env[key];
        filled.push(next);
    }
    return filled;
}

function processEnv(): Record<string, string | undefined> {
    return typeof process === "object" && process?.env ? process.env : {};
}

aliasLegacyEnvironment();
