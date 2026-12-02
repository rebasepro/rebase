import { z } from "zod";
import * as crypto from "crypto";
import { logger } from "./utils/logger";
import { openDevSecretStore, shouldCacheDevSecrets, DEV_SECRETS_FILENAME } from "./dev-secrets";
import { aliasLegacyEnvironment, ENV_PREFIX, LEGACY_ENV_PREFIX } from "./legacy-env";

/**
 * Generate a cryptographically secure random secret (hex-encoded).
 * Used as a fallback when secrets are not explicitly configured —
 * avoids the need for hardcoded dev secrets.
 */
function generateSecret(bytes = 48): string {
    return crypto.randomBytes(bytes).toString("hex");
}

/**
 * Zod coercion helper: transforms `"true"` → `true`, everything else → `false`.
 */
const boolString = z.enum(["true", "false", ""]).default("false").transform(v => v === "true");

/**
 * Refuse an `extend` value that is not a usable schema.
 *
 * This used to refuse a schema built by a *different copy* of zod, reasoning
 * that `instanceof` is false across copies. Under zod 4 it is not:
 * `$constructor` installs a structural `Symbol.hasInstance`, so a foreign
 * schema passes. The guard never fired once — including on the production boot
 * it was written for, which came up, loaded no functions, and reported a bare
 * `"expected": "nonoptional"` with nothing pointing at zod.
 *
 * A foreign copy is supported now: `loadEnv` parses each schema with its own
 * `.parse()`, so nothing depends on shared class identity. What remains worth
 * refusing is a value that cannot validate at all.
 */
function assertUsableSchema(extend: unknown): void {
    const usable = typeof extend === "object" && extend !== null
        && typeof (extend as { safeParse?: unknown }).safeParse === "function";
    if (usable) return;

    throw new Error(
        "loadEnv({ extend }) expects a zod object schema — e.g. " +
        "`loadEnv({ extend: z.object({ STRIPE_KEY: z.string() }) })`. " +
        `Received ${extend === null ? "null" : typeof extend}.`
    );
}

/**
 * Zod coercion helper for optional boolean strings.
 */
const optionalBoolString = z.enum(["true", "false", ""]).optional().transform(v => v === "true");

/** Blank — empty or whitespace only — is unset. */
function blankIsUnset(value: unknown): unknown {
    return typeof value === "string" && value.trim() === "" ? undefined : value;
}

/**
 * A numeric variable, where a blank value means unset.
 *
 * Parsing one as `z.string().default(...).transform(Number)` or
 * `z.coerce.number()` reads an empty value as `0`: `.default()` fires only for
 * `undefined`, and `Number("")` and `Number("  ")` are both 0. A compose file
 * with `PORT=${PORT}` and nothing set, or a `.env` line with a name and no
 * value, is the ordinary way to declare a variable without setting it — and 0
 * is not neutral for any of these: a random port, no body limit at all.
 *
 * So blank takes `fallback`, and a value that is not a number fails the boot
 * naming the variable instead of arriving as `NaN`. An explicit `0` is still 0.
 */
export function numericEnvVar(name: string, fallback: number) {
    return z.preprocess(
        blankIsUnset,
        z.coerce.number({ message: `${name} must be a number` }).default(fallback)
    );
}

/**
 * The blank-is-unset half of {@link numericEnvVar}, around a variable's own
 * number schema — for one with no default, where blank and unset are both
 * `undefined`.
 */
export function optionalNumericEnvVar<T extends z.ZodType<number | undefined>>(schema: T) {
    return z.preprocess(blankIsUnset, schema);
}

/**
 * Helper to determine if a string is a localhost or loopback address/URL.
 */
function isLocalhostOrLoopback(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) return false;

    // 1. Try parsing as URL
    try {
        const parsed = new URL(trimmed);
        const host = parsed.hostname.toLowerCase();
        if (
            host === "localhost" ||
            host === "127.0.0.1" ||
            host === "::1" ||
            host.startsWith("127.")
        ) {
            return true;
        }
    } catch {
        // Not a standard URL, or custom protocol that URL class fails to parse
    }

    // 2. Custom protocol parser fallback (e.g. postgres://, postgresql://, etc.)
    const protocolMatch = trimmed.match(/^[a-zA-Z0-9+-.]+:\/\/(?:[^@/]+@)?(?:\[([^\]]+)\]|([^:/]+))/);
    if (protocolMatch) {
        const host = (protocolMatch[1] || protocolMatch[2] || "").toLowerCase();
        if (
            host === "localhost" ||
            host === "127.0.0.1" ||
            host === "::1" ||
            host.startsWith("127.")
        ) {
            return true;
        }
    }

    // 3. Plain hostname / host:port checker (e.g. "localhost", "127.0.0.1:5432", "[::1]:6379")
    let plainHost = trimmed.toLowerCase();
    if (plainHost.startsWith("[") && plainHost.includes("]")) {
        const endBracket = plainHost.indexOf("]");
        plainHost = plainHost.slice(1, endBracket);
    } else {
        const colonIndex = plainHost.lastIndexOf(":");
        if (colonIndex !== -1 && plainHost.indexOf(":") === colonIndex) {
            plainHost = plainHost.substring(0, colonIndex);
        }
    }

    if (
        plainHost === "localhost" ||
        plainHost === "127.0.0.1" ||
        plainHost === "::1" ||
        plainHost.startsWith("127.")
    ) {
        return true;
    }

    return false;
}

/**
 * The full set of environment variables recognized by a Corabase backend.
 */
export const corabaseEnvSchema = z.object({
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    PORT: numericEnvVar("PORT", 3001),
    DATABASE_URL: z.string().url("DATABASE_URL must be a valid URL"),
    ADMIN_CONNECTION_STRING: z.string().url().optional(),
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters long"),
    /**
     * PEM private key for signing access tokens asymmetrically, so anything
     * holding the JWKS can verify a session without being able to mint one.
     * Optional — without it, tokens stay HS256 and nothing changes.
     *
     * Accepts a PEM with real newlines, a PEM with `\n` escapes (how most
     * secret managers and `.env` files carry a multi-line value), or base64 of
     * the whole PEM.
     */
    JWT_PRIVATE_KEY: z.string().optional(),
    /**
     * Names {@link corabaseEnvSchema.JWT_PRIVATE_KEY} in the token header and in
     * the JWKS. Rotation depends on the old and new keys being
     * distinguishable, so change this whenever the key changes.
     */
    JWT_KEY_ID: z.string().default("default"),
    JWT_ACCESS_EXPIRES_IN: z.string().default("1h"),
    // Sliding: every rotation re-ups it, so this governs how long a session
    // survives INACTIVITY, not how long it survives. 400d is the ceiling any
    // browser will honour on the cookie that carries it; the default is 30d.
    JWT_REFRESH_EXPIRES_IN: z.string().default("30d"),
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    CORABASE_SERVICE_KEY: z.string().optional(),
    ALLOW_REGISTRATION: boolString,
    // The kill switch, which also closes the empty-database bootstrap window
    // that ALLOW_REGISTRATION=false deliberately leaves open. Optional so an
    // unset variable means "not configured" rather than an explicit false.
    DISABLE_SELF_REGISTRATION: optionalBoolString,
    // Anonymous sign-in, off unless asked for. Optional for the same reason as
    // the line above: unset must read as "not configured", not as an explicit
    // false that would override a value set in code.
    ALLOW_ANONYMOUS: optionalBoolString,
    ALLOW_LOCALHOST_IN_PRODUCTION: optionalBoolString,
    CORS_ORIGINS: z.string().optional(),
    FRONTEND_URL: z.string().optional(),
    DB_POOL_MAX: numericEnvVar("DB_POOL_MAX", 20),
    DB_POOL_IDLE_TIMEOUT: numericEnvVar("DB_POOL_IDLE_TIMEOUT", 30000),
    DB_POOL_CONNECT_TIMEOUT: numericEnvVar("DB_POOL_CONNECT_TIMEOUT", 10000),
    DATABASE_DIRECT_URL: z.string().url().optional(),
    DATABASE_READ_URL: z.string().url().optional(),
    // DATABASE_URL goes through a transaction-mode pooler (PgBouncer): session
    // work moves to DATABASE_DIRECT_URL, which becomes required, and the pool
    // sets search_path and statement_timeout per transaction.
    DATABASE_POOLED: optionalBoolString,
    // Read routing to DATABASE_READ_URL: how long a principal reads from the
    // primary after its own write, and the replica lag past which every read
    // does. Read by the Postgres driver, validated here.
    CORABASE_READ_STICKY_MS: numericEnvVar("CORABASE_READ_STICKY_MS", 5000),
    CORABASE_READ_MAX_LAG_MS: numericEnvVar("CORABASE_READ_MAX_LAG_MS", 1000),
    FORCE_LOCAL_STORAGE: optionalBoolString,
    // `gcs` is a first-class storage backend (GCSStorageController) and a valid
    // `type` in BackendStorageConfig, so it must validate here too — otherwise
    // an app that selects GCS from this variable dies in loadEnv before its own
    // config code ever runs.
    // `platform`: a prefix the hosting platform owns, reached through its
    // storage broker (PlatformStorageController). Set by the platform.
    STORAGE_TYPE: z.enum(["local", "s3", "gcs", "platform"]).default("local"),
    STORAGE_BROKER_URL: z.string().url().optional(),
    STORAGE_BROKER_PROJECT: z.string().optional(),
    STORAGE_PATH: z.string().optional(),
    S3_BUCKET: z.string().optional(),
    S3_REGION: z.string().optional(),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    S3_ENDPOINT: z.string().url().optional(),
    S3_FORCE_PATH_STYLE: optionalBoolString,
    // The GCS counterparts of the S3 set above. Without them `STORAGE_TYPE=gcs`
    // validated but there was no way to say *which* bucket, so an app whose
    // config only branched on "s3" fell through to local disk — i.e. straight
    // into the ephemeral-storage trap. Credentials stay optional: on GKE
    // Workload Identity supplies them through ADC and a key file is the
    // exception, not the rule.
    GCS_BUCKET: z.string().optional(),
    GCS_PROJECT_ID: z.string().optional(),
    GCS_KEY_FILENAME: z.string().optional()
});

/** Inferred type of the validated environment. */
export type CorabaseEnv = z.infer<typeof corabaseEnvSchema>;

/**
 * The `REBASE_*` names {@link loadEnv}'s result answered to before the rename
 * to Corabase, kept so a backend written against 0.38 — `env.REBASE_SERVICE_KEY`
 * — still compiles and still reads the value. Each is a read-only alias of its
 * `CORABASE_*` key, and is not enumerated.
 */
// A type alias, not an interface: an interface has no implicit index
// signature, so `loadEnv`'s overloads would no longer match its
// `Record<string, unknown>` implementation.
export type LegacyCorabaseEnv = {
    /** @deprecated Renamed to `CORABASE_SERVICE_KEY` in 0.39. */
    readonly REBASE_SERVICE_KEY: CorabaseEnv["CORABASE_SERVICE_KEY"];
    /** @deprecated Renamed to `CORABASE_READ_STICKY_MS` in 0.39. */
    readonly REBASE_READ_STICKY_MS: CorabaseEnv["CORABASE_READ_STICKY_MS"];
    /** @deprecated Renamed to `CORABASE_READ_MAX_LAG_MS` in 0.39. */
    readonly REBASE_READ_MAX_LAG_MS: CorabaseEnv["CORABASE_READ_MAX_LAG_MS"];
};

/** The legacy names already warned about, once per process. */
const warnedLegacyEnvReads = new Set<string>();

/**
 * Give each `CORABASE_*` key of `env` its `REBASE_*` twin: a getter, not
 * enumerable, with no setter. Extension keys get one too; only the base keys
 * are typed ({@link LegacyCorabaseEnv}). The first read of each warns once.
 */
function defineLegacyEnvTwins(env: Record<string, unknown>): void {
    for (const key of Object.keys(env)) {
        if (!key.startsWith(ENV_PREFIX)) continue;
        const legacy = LEGACY_ENV_PREFIX + key.slice(ENV_PREFIX.length);
        if (Object.prototype.hasOwnProperty.call(env, legacy)) continue;
        Object.defineProperty(env, legacy, {
            enumerable: false,
            configurable: false,
            get: () => {
                if (!warnedLegacyEnvReads.has(legacy)) {
                    warnedLegacyEnvReads.add(legacy);
                    logger.warn(`env.${legacy} is deprecated: read env.${key}, its name since 0.39.`);
                }
                return env[key];
            }
        });
    }
}

/**
 * Will the secrets this boot is using survive a restart?
 *
 * The distinction the ephemeral-secrets warning never made. A secret read back
 * out of `.corabase-dev-secrets.json` is the *same* one the previous run used —
 * the entire point of the cache — so "existing tokens will be invalidated on
 * restart" was false on every `cora dev` after the first, which is nearly all
 * of them. A warning that is usually wrong is one people learn to scroll past,
 * and it sat directly above the ones that are not.
 *
 * Two ways to be ephemeral, and only two: a secret minted fresh this boot (it
 * did not exist before), or a store that cannot hold what was minted (it will
 * not exist next time). Everything reused out of a working store is stable, and
 * says nothing worth interrupting anyone for.
 *
 * Not exported from the package index — this is internal, and tested directly.
 */
export function areSecretsEphemeral(input: {
    /** Every secret this boot had to supply a value for. */
    autoGenerated: string[];
    /** The subset that came back out of the cache. */
    reused: string[];
    /** Whether the cache can be written to at all. */
    storeUsable: boolean;
}): boolean {
    if (input.autoGenerated.length === 0) return false;
    if (!input.storeUsable) return true;
    return input.reused.length !== input.autoGenerated.length;
}

/**
 * What a schema makes of the environment, as far as it can: the parsed data
 * when it parsed, otherwise every variable it did not refuse, parsed with
 * each one optional. Used only to run the cross-variable checks alongside a
 * failed parse; the failure itself is still thrown.
 */
function bestEffortData(
    schema: z.ZodObject<z.ZodRawShape>,
    result: { success: boolean; data?: unknown; error?: z.ZodError }
): Record<string, unknown> {
    if (result.success) return result.data as Record<string, unknown>;
    const refused = new Set((result.error?.issues ?? []).map(issue => String(issue.path[0])));
    const rest: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (!refused.has(key)) rest[key] = value;
    }
    const partial = schema.partial().safeParse(rest);
    return partial.success ? partial.data as Record<string, unknown> : {};
}

/** One problem {@link loadEnv} found, as zod reports it. */
type EnvIssue = z.ZodError["issues"][number];

/**
 * Whether an issue means "this variable is not set", as opposed to "it is set
 * to something wrong".
 *
 * The difference is the whole point of {@link describeEnvIssues}:
 * `DATABASE_URL: is required` tells an operator what to do, and
 * `DATABASE_URL: Invalid input: expected string, received undefined` makes
 * them work out that a validator's idea of a missing key is an undefined
 * string. zod 4 puts the expected and received types in the message and
 * carries no `received` field, so the message is the only thing to read; the
 * code keeps this off `invalid_format` and the other issue kinds, whose own
 * messages are already specific.
 */
function isMissingVariable(issue: EnvIssue): boolean {
    return issue.code === "invalid_type" && /received undefined$/.test(issue.message ?? "");
}

/**
 * The environment's problems, one line each, as the runtime prints them:
 * `  DATABASE_URL: is required` for a variable that is not set, and the rule
 * it broke for one that is set and wrong.
 */
function describeEnvIssues(issues: readonly EnvIssue[]): string[] {
    return issues.map(issue => {
        const name = issue.path.map(String).join(".");
        const detail = isMissingVariable(issue) ? "is required" : issue.message;
        return name ? `  ${name}: ${detail}` : `  ${detail}`;
    });
}

/**
 * What {@link loadEnv} throws when the environment does not validate: an
 * `Error` whose message lists each variable and what is wrong with it —
 * `DATABASE_URL: is required` — so an uncaught one says it in the terminal.
 * zod's own issues are on `issues` for a caller that reads them.
 */
export class EnvValidationError extends Error {
    readonly issues: EnvIssue[];

    constructor(issues: EnvIssue[]) {
        super(`The environment is not valid:\n${describeEnvIssues(issues).join("\n")}`);
        this.name = "EnvValidationError";
        this.issues = issues;
    }
}

/**
 * Load and validate the Corabase environment configuration from `process.env`.
 *
 * Call this **after** your `.env` file has been loaded (via `dotenv`, `--env-file`,
 * container injection, etc.). This function does not load `.env` files itself —
 * that is a deployment concern, not a framework concern.
 *
 * Behavior:
 * - Auto-generates ephemeral `JWT_SECRET` and `CORABASE_SERVICE_KEY` in
 *   non-production mode so developers can start without manual setup.
 * - Blocks auto-generated secrets in production.
 * - Returns a fully typed, validated env object.
 * - Throws an `Error` naming every variable that is missing or wrong —
 *   `DATABASE_URL: is required` — with zod's issues on its `issues` property.
 *
 * Use `extend` to add your own typed env variables on top of the base Corabase schema:
 *
 * @example
 * ```ts
 * import dotenv from "dotenv";
 * import { z } from "zod";
 * import { loadEnv } from "@corabase/server";
 *
 * dotenv.config({ path: "../../.env" });
 *
 * // Basic — just Corabase env vars:
 * export const env = loadEnv();
 *
 * // Extended — add your own typed vars:
 * export const env = loadEnv({
 *     extend: z.object({
 *         SMTP_HOST: z.string().optional(),
 *         STRIPE_SECRET_KEY: z.string(),
 *     })
 * });
 * // env.SMTP_HOST  → string | undefined  (fully typed)
 * // env.STRIPE_SECRET_KEY → string        (validated, required)
 * ```
 */
export function loadEnv(): CorabaseEnv & LegacyCorabaseEnv;
export function loadEnv<E extends z.ZodObject<z.ZodRawShape>>(options: { extend: E }): CorabaseEnv & LegacyCorabaseEnv & z.infer<E>;
export function loadEnv(options?: { extend?: z.ZodObject<z.ZodRawShape> }): Record<string, unknown> {
    // `REBASE_*` → `CORABASE_*` again, here: an app imports this package, then
    // runs `dotenv.config()`, then calls `loadEnv()`, so whatever dotenv
    // loaded arrived after the import-time copy and would otherwise be
    // ignored (CORABASE_SERVICE_KEY unset in production).
    aliasLegacyEnvironment();

    // Auto-generate dev secrets before validation so the Zod schema sees valid values.
    const isProduction = process.env.NODE_ENV === "production";
    const autoGeneratedSecrets: string[] = [];

    /** See {@link areSecretsEphemeral}. */
    let secretsAreEphemeral = false;

    if (!isProduction) {
        // Cached rather than regenerated, or every restart of the dev server
        // invalidates the previous run's tokens and API keys — you get logged
        // out of your own app for editing a file. Production is unaffected:
        // nothing is generated there, so a missing JWT_SECRET fails the schema.
        //
        // See `shouldCacheDevSecrets` for why this is not just a NODE_ENV check.
        const devSecrets = shouldCacheDevSecrets() ? openDevSecretStore() : undefined;
        const reused: string[] = [];

        const ensure = (name: "JWT_SECRET" | "CORABASE_SERVICE_KEY"): void => {
            if (process.env[name]) return;
            const cached = devSecrets?.get(name);
            if (cached) {
                process.env[name] = cached;
                reused.push(name);
            } else {
                const generated = generateSecret();
                process.env[name] = generated;
                devSecrets?.set(name, generated);
            }
            autoGeneratedSecrets.push(name);
        };

        ensure("JWT_SECRET");
        ensure("CORABASE_SERVICE_KEY");

        secretsAreEphemeral = areSecretsEphemeral({
            autoGenerated: autoGeneratedSecrets,
            reused,
            storeUsable: Boolean(devSecrets?.usable)
        });

        if (autoGeneratedSecrets.length > 0 && reused.length !== autoGeneratedSecrets.length && devSecrets?.usable) {
            logger.info(
                `Generated development ${autoGeneratedSecrets.length > 1 ? "secrets" : "secret"} ` +
                `(${autoGeneratedSecrets.join(", ")}) and cached them in ${DEV_SECRETS_FILENAME} so a restart ` +
                "does not log you out. Set them explicitly for anything that is not a development machine."
            );
        }
    }

    if (options?.extend) assertUsableSchema(options.extend);

    // Validate the base schema and any extension SEPARATELY, then merge the
    // results.
    //
    // `corabaseEnvSchema.merge(extend)` was the obvious spelling, and it is the
    // one that broke production. `.merge()` reaches into the other schema's
    // internals, so it holds only when both schemas were built by the *same*
    // copy of zod. This package inlines the zod it builds against, so an app
    // that installs its own — most do — has two. The merged shape then loses
    // every `ZodDefault` wrapper and each defaulted field comes back required:
    //
    //     [functions] Failed to load ops.js:
    //       {"code":"invalid_type","expected":"nonoptional","path":["GEMINI_MODEL"]}
    //
    // The guard that used to stand here tried to catch that with
    // `extend instanceof z.ZodType`, which cannot work: zod 4 defines
    // `Symbol.hasInstance` structurally, so a foreign schema passes it.
    //
    // Parsing each schema with its own `.parse()` needs no shared identity, so
    // two copies — or two versions — are simply fine now.
    const baseResult = corabaseEnvSchema.safeParse(process.env);
    const extendResult = options?.extend ? options.extend.safeParse(process.env) : undefined;

    const parseIssues = [
        ...(baseResult.success ? [] : baseResult.error.issues),
        ...(extendResult && !extendResult.success ? extendResult.error.issues : [])
    ];

    // The refinements below scan every entry, extension fields included, so
    // they run against the merged object rather than either half. They run
    // even when a schema refused something — against what the rest of the
    // environment parses to — so a boot that is wrong in three ways says all
    // three at once, rather than one per restart.
    const env = {
        ...bestEffortData(corabaseEnvSchema, baseResult),
        ...(options?.extend && extendResult ? bestEffortData(options.extend, extendResult) : {})
    } as CorabaseEnv & Record<string, unknown>;

    const refinements = z.custom<Record<string, unknown>>().superRefine((data, ctx) => {
        const d = data as CorabaseEnv & Record<string, unknown>;
        if (d.NODE_ENV === "production" && !d.CORS_ORIGINS && !d.FRONTEND_URL) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "CORS_ORIGINS or FRONTEND_URL must be set in production to secure the API.",
                path: ["CORS_ORIGINS"]
            });
        }
        if (d.NODE_ENV === "production" && !d.ALLOW_LOCALHOST_IN_PRODUCTION) {
            for (const [key, value] of Object.entries(data)) {
                if (key === "CORS_ORIGINS") continue;
                if (typeof value === "string" && isLocalhostOrLoopback(value)) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        // The value is deliberately not echoed: these variables
                        // routinely carry credentials (DATABASE_URL, SMTP_PASS,
                        // OAuth secrets), and a failed production boot is logged
                        // wherever the container's stdout goes.
                        //
                        // The remedy is named because the refusal is right
                        // only in a container, where loopback is the container
                        // itself. On a single VPS with Postgres beside the
                        // runtime, 127.0.0.1 is the correct address.
                        message: `Environment variable ${key} points at a local/loopback host. ` +
                            "Deployed instances must not connect to localhost. " +
                            "If it really runs on this machine (a single server with the database beside the runtime), " +
                            "set ALLOW_LOCALHOST_IN_PRODUCTION=true.",
                        path: [key]
                    });
                }
            }
        }
    });

    const refined = refinements.safeParse(env);
    // A variable the schema already refused is reported once, by the schema.
    const refusedByParse = new Set(parseIssues.map(issue => String(issue.path[0])));
    const refinementIssues = refined.success
        ? []
        : refined.error.issues.filter(issue => !refusedByParse.has(String(issue.path[0])));
    if (parseIssues.length + refinementIssues.length > 0) {
        throw new EnvValidationError([...parseIssues, ...refinementIssues]);
    }

    // Warn after successful parse so the server still starts in dev — and only
    // when the claim is true. See `secretsAreEphemeral`.
    if (secretsAreEphemeral) {
        logger.warn(
            `⚠️  Auto-generated secrets for: ${autoGeneratedSecrets.join(", ")}. ` +
            "These are ephemeral — existing tokens will be invalidated on restart. " +
            "Set them explicitly in .env for persistent sessions."
        );
    }

    defineLegacyEnvTwins(env);
    return env as Record<string, unknown>;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `corabaseEnvSchema` in 0.39. */
export { corabaseEnvSchema as rebaseEnvSchema };
/** @deprecated Renamed to `CorabaseEnv` in 0.39. */
export type { CorabaseEnv as RebaseEnv };
