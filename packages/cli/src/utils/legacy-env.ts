/**
 * Environment variable names from before the rename to Corabase (2026-11-30).
 *
 * The same rule as `@corabase/server`'s `aliasLegacyEnvironment`, for records
 * the CLI reads itself — a project's `.env`, an environment it hands to a
 * child — without loading the server package to get it: each `REBASE_X` fills
 * `CORABASE_X` when that is unset, and the new name wins when both are set.
 * The shell environment is already copied by `bin/rebase.js`.
 */

export const LEGACY_ENV_PREFIX = "REBASE_";
export const ENV_PREFIX = "CORABASE_";

/**
 * A copy of `env` with each `REBASE_X` also under `CORABASE_X` where that is
 * unset. The record passed in is not changed.
 */
export function withLegacyEnvNames<T extends string | undefined>(env: Record<string, T>): Record<string, T> {
    const result: Record<string, T> = { ...env };
    for (const [key, value] of Object.entries(env)) {
        if (!key.startsWith(LEGACY_ENV_PREFIX)) continue;
        const next = ENV_PREFIX + key.slice(LEGACY_ENV_PREFIX.length);
        if (result[next] === undefined) result[next] = value;
    }
    return result;
}

/** `CORABASE_X` spelled as before the rename (`REBASE_X`), or undefined for a name that was not renamed. */
export function legacyEnvName(name: string): string | undefined {
    return name.startsWith(ENV_PREFIX) ? LEGACY_ENV_PREFIX + name.slice(ENV_PREFIX.length) : undefined;
}
