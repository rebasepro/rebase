import { z } from "zod";
import { EnvValidationError, loadEnv, numericEnvVar, optionalNumericEnvVar, type CorabaseEnv } from "../env";
import { BundleError } from "./bundle";
import { logger } from "../utils/logger";

/**
 * The environment a bundle-booted runtime understands.
 *
 * This extends the base {@link loadEnv} schema with the variables an application
 * used to declare for itself in its own `env.ts`. They live here now because the
 * runtime, not the application, is what reads them: a project ships a bundle and
 * a set of environment variables, and everything either side needs to agree on
 * has to be part of the contract rather than a convention each project reinvents.
 */
export const bootEnvExtension = z.object({
    // ── Email ────────────────────────────────────────────────────────────────
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: numericEnvVar("SMTP_PORT", 587),
    SMTP_SECURE: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().optional(),
    SMTP_NAME: z.string().optional(),
    APP_NAME: z.string().default("Corabase"),
    /**
     * Logo shown above the card in the default email templates, at 48x48.
     *
     * Must be a PNG or JPG on an absolute `http(s)` URL: mail clients do not
     * render SVG and block `data:` URIs, and the image is fetched by the
     * recipient's client rather than by this process. Anything else renders no
     * logo rather than a broken image — see `resolveEmailBranding`.
     *
     * Left unset, an app that still answers to the default `APP_NAME` gets the
     * Corabase mark and one that has renamed itself gets nothing. This is the only
     * way a managed tenant, which ships no code of its own, can set its own.
     */
    EMAIL_LOGO_URL: z.string().optional(),
    /**
     * Where an emailed magic link points. A base (`https://app.example.com`)
     * gets `/auth/magic-link?token=…` appended, as `FRONTEND_URL` does; a URL
     * with `{token}` in it is the whole link (`https://app.example.com/app.html#ml={token}`),
     * for a frontend that does not serve `/auth/magic-link`. Unset, the base is
     * `FRONTEND_URL`.
     */
    MAGIC_LINK_URL: z.string().optional(),

    // ── Runtime behaviour ────────────────────────────────────────────────────
    /**
     * Serve the bundle's static/admin assets from this process.
     *
     * Default on, because a self-hosted single-container deployment is the case
     * that needs it and the assets are simply absent when there is nothing to
     * serve. A platform putting a CDN in front turns it off.
     */
    CORABASE_SERVE_STATIC: z.enum(["true", "false", ""]).default("true").transform(v => v !== "false"),
    /**
     * What the runtime may do to the database schema at boot.
     *
     * - `none` — touch nothing. The schema is provisioned by something else: a
     *   migration step, or another process in a split deployment.
     * - anything else, **including unset** — run the additive provisioning pass
     *   in `boot/provision.ts`: create missing tables, columns and enum types,
     *   never drop or rewrite one.
     *
     * The default is `ensure` everywhere, production included — see
     * `provisioningDisabled`, which is the single place the value is read and
     * which only asks whether it is `none`.
     *
     * `push` is in the enum and is **not** distinguished from `ensure` anywhere
     * in the boot path; nothing implements "reconcile destructively" here. The
     * published image goes further and refuses to start on it
     * (`infra/docker/entrypoint.mjs`), because a full push computes a diff and will
     * happily `DROP COLUMN` — and a container restart must never be able to
     * destroy a production column as a side effect of rescheduling. Reshaping
     * and destructive changes stay a deliberate `cora db generate` + `cora
     * db migrate`, or a reviewed `cora db push` from a checkout.
     */
    CORABASE_MIGRATE_ON_BOOT: z.enum(["none", "ensure", "push", ""]).optional(),
    /**
     * `false`: this deployment changes nothing in its database. No table,
     * column, index, function, trigger, policy, role or grant — the framework's
     * own included, which `CORABASE_MIGRATE_ON_BOOT=none` leaves on — is created
     * or altered, at boot or by a request; what is missing is reported by name
     * instead. For a database whose schema only changes through a change
     * process: run a provisioning step (`CORABASE_PROVISION_ONLY=true`, with
     * `CORABASE_PROVISION_SQL_OUT` to keep the SQL it ran) under that process.
     *
     * See `resolveProvisionEnv` in `boot/provision.ts`.
     */
    CORABASE_PROVISION: z.enum(["true", "false", ""]).default("true").transform(v => v !== "false"),
    /**
     * A file a provisioning run (`CORABASE_PROVISION_ONLY=true`) writes every
     * schema change it executed to, in order, as a SQL script — the reviewable
     * record a change process applies with psql. Refused on a process that
     * serves, which would write it while it kept running.
     */
    CORABASE_PROVISION_SQL_OUT: z.string().optional(),
    /**
     * Add `includeSubDomains` to the `Strict-Transport-Security` header.
     *
     * Off by default: it tells browsers to refuse plain HTTP on every subdomain
     * of the host that sent it, for six months — hosts this process does not
     * serve. Turn it on when every subdomain of the domain is HTTPS-only.
     */
    CORABASE_HSTS_INCLUDE_SUBDOMAINS: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /**
     * `true`: stop the boot when a function or cron file failed while importing,
     * rather than serve without it. Off by default: see `requireFilesLoaded` on
     * `createCorabaseBackend`.
     */
    CORABASE_REQUIRE_FILES_LOADED: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /**
     * The deployment this process runs, as the platform that started it names
     * it. Only logged — on the line that says the runtime is listening — so a
     * log can be tied to the deploy that printed it.
     */
    CORABASE_DEPLOYMENT_ID: z.string().optional(),
    /** Expose Prometheus metrics at `/metrics`. Off unless asked for. */
    CORABASE_METRICS: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /**
     * Bearer token guarding `/metrics`. When unset the endpoint is open to
     * anyone who can reach the port, which is fine on a private network and not
     * fine on a public one — hence the boot-time warning rather than a silent
     * default.
     */
    CORABASE_METRICS_TOKEN: z.string().optional(),
    // Case and surrounding space are not part of the value, as the logger
    // (`getMinLevel`) already reads it: `LOG_LEVEL=DEBUG` used to turn debug
    // logging on and then fail the boot here.
    LOG_LEVEL: z.preprocess(
        v => (typeof v === "string" ? v.trim().toLowerCase() : v),
        z.enum(["error", "warn", "info", "debug", ""]).optional()
    ),

    // ── Storage access control ───────────────────────────────────────────────
    /** Serve stored objects to unauthenticated readers. */
    STORAGE_PUBLIC_READ: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /**
     * Write derived image renditions back to the storage source, so a transform
     * survives a restart and is computed once across instances rather than once
     * per instance. Costs one PUT per new variant; see `rendition-cache.ts`.
     */
    STORAGE_RENDITION_CACHE: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /**
     * Opt out of the storage access-control boot guard, restoring the behaviour
     * where any authenticated user may read, overwrite, delete or list any key.
     * Only defensible when every signed-in user is trusted with every file.
     */
    STORAGE_ALLOW_ANY_AUTHENTICATED: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /**
     * Storage access rules as data: a JSON array of `{ path, operations?, allow }`,
     * `allow` being "public", "authenticated", "owner" or `{ "roles": [...] }`.
     * Deny by default, like `storagePolicies`, which they compile to; checked in
     * full at boot (see `storage/policy-rules.ts`). Unset is no rules.
     */
    STORAGE_POLICIES: z.string().optional(),
    /**
     * How long a private file's download URL works, in seconds: the lifetime of
     * the token `/api/storage/metadata` mints. 300 unless set. A private
     * `<video>` that plays longer than this asks for its next range with an
     * expired token. Capped at a week, because the token travels in the URL.
     */
    STORAGE_DOWNLOAD_TOKEN_TTL: optionalNumericEnvVar(z.coerce
        .number({ message: "STORAGE_DOWNLOAD_TOKEN_TTL must be a number of seconds (e.g. 3600)" })
        .int({ message: "STORAGE_DOWNLOAD_TOKEN_TTL must be a whole number of seconds" })
        .min(1, { message: "STORAGE_DOWNLOAD_TOKEN_TTL must be at least 1 second" })
        .max(604800, { message: "STORAGE_DOWNLOAD_TOKEN_TTL must be at most 604800 seconds (a week)" })
        .optional()),

    // ── Auth ─────────────────────────────────────────────────────────────────
    AUTH_REQUIRE: z.enum(["true", "false", ""]).default("true").transform(v => v !== "false"),
    AUTH_ALLOW_USER_LOOKUP: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /**
     * Passwordless email sign-in, both shapes of it.
     *
     * Both were code-level flags only, so a bundle deployment — the shape every
     * self-hosted and managed project runs — could not turn either on without
     * rebuilding. That is the wrong place for the switch: whether a deployment
     * wants passwordless login is a property of the deployment.
     */
    AUTH_MAGIC_LINK: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    AUTH_EMAIL_OTP: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /** `auth.requireEmailVerification`: confirm-first registration, no password sign-in until verified. */
    AUTH_REQUIRE_EMAIL_VERIFICATION: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /** `auth.refreshTokenReuse`: what a refresh token replayed after its reuse window does to its session. */
    /** `auth.magicLinkCreatesUsers`: passwordless sign-up by magic link or email code. */
    AUTH_MAGIC_LINK_CREATES_USERS: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    AUTH_REFRESH_TOKEN_REUSE: z.enum(["reject", "revoke-session", ""]).optional().transform(v => v || undefined),
    /**
     * Bot protection. Enabled by setting both — a provider without a secret
     * cannot verify anything, and is refused at boot rather than ignored.
     */
    CAPTCHA_PROVIDER: z.enum(["turnstile", "hcaptcha", ""]).optional(),
    CAPTCHA_SECRET: z.string().optional(),
    /** Comma-separated: register, login, forgotPassword, magicLink, emailOtp. */
    CAPTCHA_ROUTES: z.string().optional(),
    AUTH_COOKIE_SAME_SITE: z.enum(["Strict", "Lax", "None", ""]).optional(),
    /**
     * `Secure` on the refresh cookie. On by default, and the only way off.
     *
     * The flag used to be inferred from the request's protocol, which
     * `@hono/node-server` reads from the socket — so behind a TLS-terminating
     * proxy, the normal production topology, the server saw `http` and shipped a
     * months-lived credential in cleartext. Inverting it closed that, and left
     * one real deployment with nowhere to go: a bundle served over plain http on
     * a LAN address, where the browser drops a `Secure` cookie and the session
     * dies silently at the access token's expiry.
     *
     * So the escape hatch is an environment variable rather than a header,
     * because `X-Forwarded-Proto` is written by whoever is talking to us and a
     * request must never be able to downgrade this. Setting it to `false` warns
     * at boot: it is a deliberate, and rare, decision.
     */
    AUTH_COOKIE_SECURE: z.enum(["true", "false", ""]).default("true").transform(v => v !== "false"),
    AUTH_DEFAULT_ROLE: z.string().optional(),

    /**
     * OAuth providers, one `<PROVIDER>_CLIENT_ID` / `_CLIENT_SECRET` pair each.
     *
     * Every provider `packages/server/src/auth/*-oauth.ts` ships has a pair
     * here, and `oauth-env-coverage.test.ts` fails when one gains a factory and
     * not a pair. Three of the twelve had one; setting `DISCORD_CLIENT_ID` on a
     * managed deployment did nothing at all — the key was not in this schema, so
     * `GET /api/auth/config` kept answering `"enabledProviders":[]` and nothing
     * was logged. A bundle deployment has no other way in: its config object is
     * built by `resolveAuthOptions`, and `BundleConfigExports` carries no `auth`
     * field for a project to override it with.
     *
     * `GOOGLE_CLIENT_ID` / `_SECRET` are in the base schema (`src/env.ts`) for
     * historical reasons and are read the same way.
     */
    GITHUB_CLIENT_ID: z.string().optional(),
    GITHUB_CLIENT_SECRET: z.string().optional(),
    MICROSOFT_CLIENT_ID: z.string().optional(),
    MICROSOFT_CLIENT_SECRET: z.string().optional(),
    LINKEDIN_CLIENT_ID: z.string().optional(),
    LINKEDIN_CLIENT_SECRET: z.string().optional(),
    FACEBOOK_CLIENT_ID: z.string().optional(),
    FACEBOOK_CLIENT_SECRET: z.string().optional(),
    TWITTER_CLIENT_ID: z.string().optional(),
    TWITTER_CLIENT_SECRET: z.string().optional(),
    DISCORD_CLIENT_ID: z.string().optional(),
    DISCORD_CLIENT_SECRET: z.string().optional(),
    GITLAB_CLIENT_ID: z.string().optional(),
    GITLAB_CLIENT_SECRET: z.string().optional(),
    BITBUCKET_CLIENT_ID: z.string().optional(),
    BITBUCKET_CLIENT_SECRET: z.string().optional(),
    SLACK_CLIENT_ID: z.string().optional(),
    SLACK_CLIENT_SECRET: z.string().optional(),
    SPOTIFY_CLIENT_ID: z.string().optional(),
    SPOTIFY_CLIENT_SECRET: z.string().optional(),
    /**
     * Apple is the one provider with no static client secret: Apple wants a
     * short-lived ES256 JWT, which `createAppleProvider` signs from the team id,
     * key id and private key. So `APPLE_CLIENT_SECRET` does not exist, and
     * those three are required together — two of them is a provider that
     * cannot mint a secret, which is why `resolveAuthOptions` configures Apple
     * only when it has all three.
     *
     * Beside them, Apple needs at least one client: `APPLE_CLIENT_ID` (the
     * Services ID, for web sign-in) and/or `APPLE_BUNDLE_IDS` (comma-separated
     * bundle ids of the iOS/macOS apps whose native codes are accepted).
     */
    APPLE_CLIENT_ID: z.string().optional(),
    APPLE_BUNDLE_IDS: z.string().optional(),
    APPLE_TEAM_ID: z.string().optional(),
    APPLE_KEY_ID: z.string().optional(),
    APPLE_PRIVATE_KEY: z.string().optional(),

    // ── API surface ──────────────────────────────────────────────────────────
    CORABASE_BASE_PATH: z.string().default("/api"),
    /**
     * The OpenAPI surface: `/api/docs` (the spec) and `/api/swagger` (the UI).
     *
     * Tri-state ({@link resolveEnableSwagger}). Unset, the default in every
     * environment: the spec is served to the callers `GET /schema/tables`
     * describes the tables to, each the document of the tables it describes
     * to them, and there is no UI. `true` publishes the whole spec to everyone
     * (and the UI, outside production — `init/docs.ts` gates the UI on
     * `NODE_ENV` independently, so this cannot open it in production).
     * `false` serves the spec behind the admin gate only.
     *
     * The spec is always routed: the console's API Explorer fetches
     * `/api/docs` as an administrator, and a 404 reads as a project with no API.
     */
    CORABASE_ENABLE_SWAGGER: z.enum(["true", "false", ""]).optional()
        .transform(v => (v === undefined || v === "" ? undefined : v === "true")),
    /**
     * Maximum request body size, in **bytes**.
     *
     * Validated as a number rather than coerced loosely: `Number("10MB")` is
     * `NaN`, which is not nullish, so it would slip past the downstream default
     * and then fail a `> 0` check — silently removing every body limit from the
     * API. A boot failure naming the variable is the only safe reading of a
     * value nobody can interpret.
     *
     * Blank is unset, for the same reason: coerced, `""` is 0, and 0 is the
     * explicit "no limit" — see {@link numericEnvVar}.
     */
    CORABASE_MAX_BODY_SIZE: optionalNumericEnvVar(z.coerce
        .number({ message: "CORABASE_MAX_BODY_SIZE must be a number of bytes (e.g. 10485760)" })
        .int()
        .nonnegative()
        .optional()),
    CORABASE_COMPRESSION: z.enum(["true", "false", ""]).default("true").transform(v => v !== "false"),
    CORABASE_HISTORY: z.enum(["true", "false", ""]).default("true").transform(v => v !== "false"),
    /**
     * `true` turns on Web Push (`push: true`): the `/push` routes, the
     * `corabase.push_subscriptions` table and `corabase.push`. Off by default. The
     * keys are `CORABASE_VAPID_PUBLIC_KEY`, `CORABASE_VAPID_PRIVATE_KEY` and
     * `CORABASE_VAPID_SUBJECT`, read where push is set up.
     */
    CORABASE_PUSH: z.enum(["true", "false", ""]).default("false").transform(v => v === "true"),
    /** Comma-separated origins allowed to make credentialed cross-origin calls. */
    CORS_ORIGINS: z.string().optional(),

    // ── Split deployments ────────────────────────────────────────────────────
    /**
     * Which part of the project this process serves.
     *
     * `all` — everything, in one process. The default, and what every existing
     * deployment gets by setting nothing.
     *
     * The other three exist so one image and one bundle can be booted several
     * times over, each serving a different part: `api` (data, auth, admin,
     * storage, meta), `functions` (custom functions only), `worker` (no HTTP
     * surface at all — cron and the job queue).
     *
     * See `resolveRole` in `boot/role.ts` for exactly what each one mounts and
     * owns, and for the combinations that refuse to boot.
     */
    CORABASE_ROLE: z.enum(["all", "api", "functions", "worker", ""]).default("all")
        .transform(v => (v === "" ? "all" as const : v)),
    /**
     * Override whether this process runs the cron scheduler's timers.
     *
     * Separate from the role because "which URLs answer" and "which timers fire"
     * are independent questions: a three-way split wants cron off the `api`
     * process, a two-way split wants it on. Unset follows the role.
     */
    CORABASE_CRON_SCHEDULER: z.enum(["true", "false", ""]).optional()
        .transform(v => (v === undefined || v === "" ? undefined : v === "true")),
    /** Override whether this process runs job-queue workers. Unset follows the role. */
    CORABASE_JOB_WORKERS: z.enum(["true", "false", ""]).optional()
        .transform(v => (v === undefined || v === "" ? undefined : v === "true")),
    /**
     * Override whether this process runs the scheduled RLS audit. Unset follows
     * the role.
     *
     * Unlike cron and the job workers this is not claim-protected — every owner
     * scans on its own timer, which is redundant rather than unsafe — so a split
     * deployment sets it false everywhere but one process.
     */
    CORABASE_RLS_AUDIT: z.enum(["true", "false", ""]).optional()
        .transform(v => (v === undefined || v === "" ? undefined : v === "true")),
    /**
     * Serve `/mcp` and the OAuth authorization server that issues its tokens,
     * so AI clients can read and write this project **as the signed-in user**.
     *
     * Off unless set, and unlike every other surface no role turns it on. The
     * others describe a process shape; this one is a decision to hand
     * credentials to third-party software, and it should be made by a person
     * rather than inherited from a container's job title.
     *
     * `CORABASE_PUBLIC_URL` must be set alongside it: every document the surface
     * serves names absolute URLs, and the token audience is one of them. With
     * it missing the surface declines to mount and says so.
     */
    CORABASE_MCP_ENABLED: z.enum(["true", "false", ""]).optional()
        .transform(v => (v === undefined || v === "" ? undefined : v === "true")),
    /**
     * This deployment's externally reachable origin, e.g. `https://app.example.com`.
     *
     * Read by the MCP surface, which cannot derive it: taking the origin from
     * the `Host` header would make the issuer identity — and the audience its
     * own tokens are checked against — a value the caller supplies.
     */
    CORABASE_PUBLIC_URL: z.string().url().optional(),
    /**
     * Comma-separated function names this process serves. Unset means all.
     *
     * `functions` role only. A name that is not in the bundle is a boot failure,
     * not a warning — the deployment exists to serve that function, and a typo
     * that silently serves nothing is the failure this must not have.
     */
    CORABASE_FUNCTIONS_ONLY: z.string().optional(),
    /** Comma-separated function names to skip. Applied after `_ONLY`. */
    CORABASE_FUNCTIONS_EXCLUDE: z.string().optional(),
    /**
     * Base URL of the process serving `/api/functions/*`.
     *
     * `api` and `worker` roles only. Set on the api, this process forwards
     * those requests there instead of mounting them, so a split deployment
     * presents the identical URL surface and nobody has to run a reverse proxy
     * to try one. Set on a worker, only the worker's own in-process
     * `corabase.functions` calls are forwarded; its port serves none. An http(s)
     * URL, or the boot stops.
     */
    CORABASE_FUNCTIONS_UPSTREAM: z.string().optional(),

    // ── Live schema editing from a bundle ────────────────────────────────────
    /**
     * Turn on live schema editing for a built bundle, committing to this
     * GitHub repository (`owner/name`).
     *
     * Off unless set. A bundle ships compiled tables, so the Studio's
     * schema editor has no source to rewrite; with this set, a change is
     * read from the repository, rewritten, committed back through the Git Data
     * API, and its DDL run on this database. Admin-only, like the rest of
     * `/api/admin`, and applied only by a person (see
     * `CORABASE_LIVE_SCHEMA_ALLOW_MACHINE_APPLY`). Needs one credential:
     * `CORABASE_LIVE_SCHEMA_GITHUB_TOKEN`, or the three `_GITHUB_APP_*`.
     */
    CORABASE_LIVE_SCHEMA_REPOSITORY: z.string().optional(),
    /** The branch the commit lands on. Defaults to `main`. */
    CORABASE_LIVE_SCHEMA_BRANCH: z.string().optional(),
    /** Where `backend/schema` lives in that repository. Defaults to `backend/schema`. */
    CORABASE_LIVE_SCHEMA_PATH: z.string().optional(),
    /**
     * Removed — read only to refuse the boot with what replaced it
     * (`CORABASE_LIVE_SCHEMA_PATH`): it named a `config/collections` directory,
     * which nothing reads any more.
     */
    CORABASE_LIVE_SCHEMA_COLLECTIONS_PATH: z.string().optional(),
    /** A token with read and write access to the repository's contents. */
    CORABASE_LIVE_SCHEMA_GITHUB_TOKEN: z.string().optional(),
    /** A GitHub App instead of a token: its id, installation and private key (PEM, escaped PEM or base64). */
    CORABASE_LIVE_SCHEMA_GITHUB_APP_ID: z.string().optional(),
    CORABASE_LIVE_SCHEMA_GITHUB_APP_INSTALLATION_ID: z.string().optional(),
    CORABASE_LIVE_SCHEMA_GITHUB_APP_PRIVATE_KEY: z.string().optional()
});

export type CorabaseBootEnv = CorabaseEnv & z.infer<typeof bootEnvExtension>;

/**
 * Load and validate the environment for a bundle boot.
 *
 * Does not read `.env` files — that is the deployment's job (a container gets
 * real environment variables; `cora dev` and `cora start` load dotenv before
 * calling in).
 */
export function loadBootEnv(): CorabaseBootEnv {
    try {
        return loadEnv({ extend: bootEnvExtension }) as CorabaseBootEnv;
    } catch (err) {
        // The list of variables to fix, as `loadEnv` words it, with where a
        // deployment's variables are described.
        if (!(err instanceof EnvValidationError)) throw err;
        throw new BundleError(
            err.message,
            "See https://corabase.dev/docs/deployment/self-hosting/ for the variables a deployment needs."
        );
    }
}

/**
 * Whether an origin is a loopback address.
 *
 * In development the runtime reflects only localhost origins. It cannot reflect
 * an arbitrary `Origin`, because credentials are enabled: any site the developer
 * happened to visit could otherwise make credentialed requests against the dev
 * server with the developer's session and read the responses.
 */
export function isLocalhostOrigin(origin: string): boolean {
    try {
        const { hostname } = new URL(origin);
        return hostname === "localhost" ||
            hostname === "127.0.0.1" ||
            hostname === "::1" ||
            hostname === "[::1]";
    } catch {
        return false;
    }
}

/**
 * Who this process serves the OpenAPI docs to: `CORABASE_ENABLE_SWAGGER` as
 * written, `undefined` when unset — the server's default in `init/docs.ts`,
 * the schema endpoint's audience, in every environment. It used to be
 * "public in development, admin-only in production": a development server
 * published every table and column to whoever reached it.
 */
export function resolveEnableSwagger(env: CorabaseBootEnv): boolean | undefined {
    return env.CORABASE_ENABLE_SWAGGER;
}

/** A CORS origin resolver of the shape Hono's `cors()` middleware expects. */
export type CorsOriginResolver = (origin: string) => string | null;

/**
 * An allow-list entry, or an `Origin` header, as the origin it names.
 *
 * A browser's `Origin` is always scheme + host + port: lower-cased, no default
 * port, no path, no trailing slash. The list used to be compared to it
 * verbatim, so `https://app.example.com/` — the commonest way to write a URL —
 * or `FRONTEND_URL=https://example.com/admin`, which is also the base for email
 * links and so routinely carries a path, refused every credentialed request
 * from the frontend. Anything `URL` cannot parse is kept as written: `*` must
 * still reach the wildcard refusal below, and an unparseable entry is warned
 * about at boot.
 */
function normalizeOrigin(value: string): string {
    try {
        const { origin } = new URL(value);
        // `null` is what URL reports for schemes with no origin (`file:`,
        // `data:`). Comparing on it would match every opaque origin at once.
        return origin === "null" ? value : origin;
    } catch {
        return value;
    }
}

/**
 * How many distinct refused origins are named in the log. A browser retries a
 * refused preflight on every request, so each is named once; past this bound a
 * stream of forged `Origin` headers would only fill the log and memory.
 */
const MAX_NAMED_REFUSALS = 100;

/** Warn once per refused origin, up to {@link MAX_NAMED_REFUSALS}. */
function refusalReporter(explain: (origin: string) => string): (origin: string) => void {
    const named = new Set<string>();
    let saturated = false;
    return (origin: string) => {
        if (named.has(origin) || saturated) return;
        if (named.size >= MAX_NAMED_REFUSALS) {
            saturated = true;
            logger.warn(`Refused cross-origin requests from ${MAX_NAMED_REFUSALS} distinct origins; not naming any more.`, { component: "cors" });
            return;
        }
        named.add(origin);
        logger.warn(explain(origin), { component: "cors", origin });
    };
}

/** The variables the CORS policy is built from, and nothing else of the boot env. */
export type CorsEnv = Pick<CorabaseBootEnv, "NODE_ENV" | "CORS_ORIGINS" | "FRONTEND_URL">;

/**
 * Build the CORS origin policy.
 *
 * Production serves an explicit allow-list and nothing else. `loadEnv` already
 * refuses to start a production process with neither `CORS_ORIGINS` nor
 * `FRONTEND_URL`, so an empty list here can only mean the values were blank
 * strings — still worth failing on, because the alternative is an API that
 * quietly rejects its own frontend.
 *
 * Development reflects localhost *and* whatever that same allow-list names. The
 * list is the same one in both environments; the difference is that development
 * adds localhost to it rather than replacing it.
 */
export function resolveCorsOrigin(env: CorsEnv): CorsOriginResolver {
    const isProduction = env.NODE_ENV === "production";
    const source = env.CORS_ORIGINS ? "CORS_ORIGINS" : "FRONTEND_URL";
    const raw = env.CORS_ORIGINS || env.FRONTEND_URL || "";
    const entries = raw.split(",").map(s => s.trim()).filter(Boolean);
    const allowed = entries.map(normalizeOrigin);

    // An entry with no scheme (`app.example.com`) can never equal a browser's
    // Origin. Not refused — the other entries may be fine, and a boot that
    // worked yesterday should not stop over it — but said, once, at boot.
    for (const entry of entries) {
        if (entry !== "*" && !/^[a-z][a-z0-9+.-]*:\/\//i.test(entry)) {
            logger.warn(
                `${source} entry "${entry}" is not an origin and will never match one. ` +
                "Browsers send scheme://host[:port] — write it as e.g. https://" + entry + ".",
                { component: "cors", variable: source, entry, fix: `write it as https://${entry}` }
            );
        }
    }

    if (!isProduction) {
        // Development reflects localhost, **plus** anything the developer
        // explicitly listed. The list used to be ignored outside production, so
        // setting `CORS_ORIGINS` — the variable the error message names, the
        // one the docs describe — changed nothing in the environment where it
        // is most often needed: a phone or a colleague's machine hitting the
        // dev server over the LAN, an ngrok tunnel, a Codespaces forwarded
        // port. Every one of those is a non-localhost origin, and every one of
        // them was refused with no way to allow it.
        //
        // Localhost stays reflected without being listed, and an origin that is
        // *neither* is still refused: credentials are enabled, so reflecting an
        // arbitrary `Origin` would let any site the developer happens to visit
        // make credentialed requests against the dev server with their session.
        // Once per origin: a refused preflight is retried on every request,
        // and the message is a fix, not an incident.
        const refused = refusalReporter(origin =>
            `Refused a cross-origin request from ${origin}. ` +
            "In development only localhost is allowed by default. " +
            `To allow it, set CORS_ORIGINS=${origin} (comma-separated for several).`
        );
        return (origin: string) => {
            if (!origin) return "*";
            if (isLocalhostOrigin(origin) || allowed.includes(normalizeOrigin(origin))) return origin;
            refused(origin);
            return null;
        };
    }

    if (allowed.length === 0) {
        throw new Error(
            "CORS_ORIGINS or FRONTEND_URL must be set in production. " +
            "Example: CORS_ORIGINS=https://yourdomain.com"
        );
    }

    const wildcard = allowed.includes("*");
    if (wildcard) {
        // `*` with credentials is rejected by every browser, so a config that
        // asks for it is a misconfiguration that would present as an opaque CORS
        // failure at runtime. Say so at boot instead.
        throw new Error(
            "CORS_ORIGINS cannot be \"*\" — the API sends credentials, and browsers " +
            "refuse a wildcard origin on credentialed requests. List the exact origins."
        );
    }

    // Production said nothing at all about a refusal, so a frontend whose
    // origin was missing from the list failed in the browser with the server's
    // log clean. Same once-per-origin line as development, minus the localhost
    // advice.
    const refused = refusalReporter(origin =>
        `Refused a cross-origin request from ${origin}: it is not in ${source}. ` +
        `If it is your frontend, add it (comma-separated for several).`
    );
    return (origin: string) => {
        if (origin && allowed.includes(normalizeOrigin(origin))) return origin;
        if (origin) refused(origin);
        return null;
    };
}

/**
 * Response headers a browser app on another origin may read.
 *
 * Outside the CORS-safelisted few, a cross-origin `fetch` sees a header only
 * when `Access-Control-Expose-Headers` names it — and the runtime named none.
 * So in every cross-origin setup (every `cora dev` project: a Vite frontend on
 * its own port) the SDK read no `ETag`, `etagOf(row)` was always `undefined`,
 * and an `ifMatch` update went out with no `If-Match` — a conditional write
 * silently made unconditional. A 429's `Retry-After` and the `X-Request-ID` an
 * error is reported by were lost the same way.
 *
 * These are the headers the SDK reads, plus the ones the API sends for a caller
 * to act on (`X-RateLimit-*`, `Preference-Applied`). A backend that wires its
 * own `cors()` wants the same list; `packages/server/test/cors-exposed-headers.test.ts`
 * fails when the SDK reads a header this does not name.
 */
export const CORS_EXPOSED_HEADERS: readonly string[] = [
    "ETag",
    "Retry-After",
    "X-Request-ID",
    "X-RateLimit-Limit",
    "X-RateLimit-Remaining",
    "X-RateLimit-Reset",
    "Preference-Applied",
    // A resumable upload: where it lives, how far it got, and what was stored.
    "Location",
    "Upload-Offset",
    "Corabase-Upload-Result",
    // What an administrator's simulated request ran as (the RLS simulator).
    "X-Corabase-Simulated-Context",
    // Their names before the rename to Corabase, which a client from before it reads.
    "Rebase-Upload-Result",
    "X-Rebase-Simulated-Context"
];

/** What the runtime hands Hono's `cors()`. */
export interface CorabaseCorsOptions {
    origin: CorsOriginResolver;
    credentials: true;
    exposeHeaders: string[];
}

/** The runtime's whole CORS config, so a test can drive the same one boot does. */
export function resolveCorsOptions(env: CorsEnv): CorabaseCorsOptions {
    return {
        origin: resolveCorsOrigin(env),
        credentials: true,
        exposeHeaders: [...CORS_EXPOSED_HEADERS]
    };
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseBootEnv` in 0.39. */
export type { CorabaseBootEnv as RebaseBootEnv };
/** @deprecated Renamed to `CorabaseCorsOptions` in 0.39. */
export type { CorabaseCorsOptions as RebaseCorsOptions };
