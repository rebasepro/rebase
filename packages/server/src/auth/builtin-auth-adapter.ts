/**
 * CorabaseBuiltinAuthAdapter
 *
 * Wraps Corabase's existing built-in JWT auth system (routes, middleware, user/role
 * management) into the `AuthAdapter` interface. This is the default adapter used
 * when the user passes a plain `CorabaseAuthConfig` object.
 *
 * This is NOT a rewrite — it delegates to the existing `createAuthRoutes()`,
 * `createResetPasswordRoute()`, and `verifyAccessToken()` functions. The goal is to
 * present the same functionality through the pluggable `AuthAdapter` contract.
 */

import type {
    AuthAdapter,
    AuthenticatedUser,
    AuthAdapterCapabilities,
    UserManagementAdapter,
    AuthUserListOptions,
    AuthUserListResult,
    AuthUserData,
    AuthCreateUserData,
    BootstrappedAuth
} from "@corabase/types";

import { Hono } from "hono";
import { hasAdminRole } from "@corabase/types";
import { accessTokenRefusalError, judgeAccessToken, replaceUserPassword, type AccessTokenRefusal, type AccessTokenVerdict } from "./token-revocation";
import { customClaimsOf, processJwtService, type JwtService } from "./jwt";
import type { AccessTokenPayload } from "./jwt";
import type { AuthLimiters } from "./rate-limiter";
import type { AccessControl } from "./access";
import { createAuthRoutes } from "./routes";
import type { CaptchaConfig } from "./captcha";
import { buildBuiltinAuthCapabilities } from "./capabilities";
import { isBootstrapWindowOpen, isUserTableEmpty } from "./registration-policy";
import { createResetPasswordRoute } from "./reset-password-admin";
import { createAdminRolesRoute } from "./admin-roles-route";
import { createAdminUsersRoute } from "./admin-users-route";
import { prepareAdminUserValues, finalizeAdminUserCreation, authCollectionUserAdmin, SKIP_PASSWORD_POLICY_FIELD } from "./admin-user-ops";
import type { AuthRepository, OAuthProvider } from "./interfaces";
import type { AuthHooks, ResolvedAuthHooks } from "./auth-hooks";
import { resolveAuthHooks } from "./auth-hooks";
import type { EmailService, EmailConfig } from "../email";
import type { HonoEnv } from "../api/types";
import { safeCompare } from "./crypto-utils";
import { extractBearerToken } from "./bearer-token";
import { logger } from "../utils/logger";
import { ApiError, isDataException, isDatabaseUnreachable } from "../api/errors";
import { warnIfDatabaseClosed } from "../api/closed-database";

/** The `id` of the built-in auth adapter. */
export const BUILTIN_AUTH_ADAPTER_ID = "corabase-builtin";

/** Its `id` before the rename to Corabase, which code comparing ids also takes. */
export const LEGACY_BUILTIN_AUTH_ADAPTER_ID = "rebase-builtin";

/** Whether an adapter `id` is the built-in adapter's, under either name. */
export function isBuiltinAuthAdapterId(id: string): boolean {
    return id === BUILTIN_AUTH_ADAPTER_ID || id === LEGACY_BUILTIN_AUTH_ADAPTER_ID;
}

/**
 * Configuration for the built-in Corabase auth adapter.
 *
 * This mirrors the existing `CorabaseAuthConfig` — users pass this and
 * server auto-wraps it in a `CorabaseBuiltinAuthAdapter`.
 */
export interface BuiltinAuthAdapterConfig {
    /** The bootstrapper-provided auth repository (users, roles, tokens). */
    authRepository: AuthRepository;
    /**
     * The backend this adapter signs and verifies tokens for —
     * `backend.services.jwt`, or a service of your own from `createJwtService`.
     * The process default (what `configureJwt` sets) when omitted.
     */
    jwt?: JwtService;
    /** The backend's auth limiters, counting in its own store. The process default's set when omitted. */
    limiters?: AuthLimiters;
    /** The backend's access model, which the default role is checked against. The process default when omitted. */
    access?: AccessControl;
    /** Email service for password resets, verification, etc. */
    emailService?: EmailService;
    /** Email configuration. */
    emailConfig?: EmailConfig;
    /** Whether to allow new user registration. */
    allowRegistration?: boolean;
    /**
     * Hard kill switch: block self-registration outright, including the
     * first-user bootstrap window that an empty database would otherwise open.
     *
     * Was declared on the route module and read by both config endpoints, but
     * never plumbed through here — so nothing a user of the framework could
     * write ever reached it, and the tests that covered it passed only because
     * they built `createAuthRoutes` directly, bypassing this adapter (the sole
     * wiring path a real backend uses).
     */
    disableSelfRegistration?: boolean;
    /**
     * Opt-in: allow `POST /auth/anonymous` to mint a user without credentials.
     *
     * Off by default, and overridden by `disableSelfRegistration`. Anonymous
     * sign-in inserts a `users` row and assigns `defaultRole` exactly as
     * registration does, so before this key existed a closed backend still
     * handed out permanent accounts via `/auth/anonymous` + `/auth/anonymous/link`.
     */
    allowAnonymous?: boolean;
    /** Whether to expose the authenticated email→minimal-profile lookup route. */
    allowUserLookup?: boolean;
    /** Bot protection for the auth routes. See `captcha.ts`. */
    captcha?: CaptchaConfig;
    /** Default role to assign to new users. */
    defaultRole?: string;
    /** Dynamic fallback default role (e.g. a role marked `isDefault` in `corabase.roles`). */
    resolveDefaultRole?: () => string | undefined;
    /** OAuth providers to register. */
    oauthProviders?: OAuthProvider<unknown>[];
    /** Redirect URIs the OAuth routes accept, for every provider. */
    allowedRedirectUris?: string[];
    /** Static service key for server-to-server auth. */
    serviceKey?: string;
    /** Auth hooks for customizing password, credentials, lifecycle, etc. */
    authHooks?: AuthHooks;
    /** The auth table's `onCreateUser` / `onResetPassword` (`defineAuthTable`'s `auth`), compiled. */
    authTableHooks?: import("@corabase/types").CompiledAuthHooks;
    /** Enable magic link (passwordless email) login. Requires email service. */
    enableMagicLink?: boolean;
    enableEmailOtp?: boolean;
    /** Device sign-in, a terminal signing in through a browser: where it keeps its state and the approval page. */
    deviceLogin?: import("./device-login-routes").DeviceLoginRoutesConfig;
    /** Opt-in httpOnly cookie mode for refresh tokens. */
    cookieAuth?: import("./routes").CookieAuthConfig;
    /** Refuse password sign-in until the address is verified; confirm-first registration. */
    requireEmailVerification?: boolean;
    /** Seconds a rotated-away refresh token still mints a sibling. Default 10. */
    refreshTokenReuseIntervalSeconds?: number;
    /** What a refresh token replayed after that window does to its session. Default `"reject"`. */
    refreshTokenReuse?: import("./routes").RefreshTokenReusePolicy;
    /** A magic-link or email-code request for an unknown address creates its account, while registration is open. */
    magicLinkCreatesUsers?: boolean;
    /** The platform's sign-in door; see `AuthModuleConfig.platformSignIn`. */
    platformSignIn?: import("./platform-signin-routes").PlatformSignInConfig;
}

/**
 * Create the built-in Corabase auth adapter.
 *
 * This wraps the existing auth infrastructure (JWT, OAuth, user/role management)
 * into the `AuthAdapter` interface. It's used internally by `initializeCorabaseBackend()`
 * when the user passes a plain `CorabaseAuthConfig` object.
 */
export function createBuiltinAuthAdapter(config: BuiltinAuthAdapterConfig): AuthAdapter {
    const {
        authRepository,
        emailService,
        emailConfig,
        allowRegistration = false,
        disableSelfRegistration = false,
        allowAnonymous = false,
        allowUserLookup = false,
        captcha,
        defaultRole,
        resolveDefaultRole,
        oauthProviders = [],
        allowedRedirectUris,
        serviceKey,
        authHooks,
        authTableHooks,
        enableMagicLink = false,
        enableEmailOtp = false,
        deviceLogin,
        cookieAuth,
        requireEmailVerification = false,
        refreshTokenReuseIntervalSeconds,
        refreshTokenReuse,
        magicLinkCreatesUsers = false
    } = config;
    const jwt = config.jwt ?? processJwtService;

    const resolvedOps = resolveAuthHooks(authHooks);

    // Said at boot, once: a deployment with magic-link sign-in switched on and
    // no email service is live and reachable, and nobody can sign in to it.
    // `GET /auth/config` carries the same fact as `unavailable`, which is what
    // `cora cloud status` reads.
    if ((enableMagicLink || enableEmailOtp) && !emailService?.isConfigured()) {
        logger.warn(
            `[Auth] ${[enableMagicLink && "AUTH_MAGIC_LINK", enableEmailOtp && "AUTH_EMAIL_OTP"].filter(Boolean).join(" and ")} ` +
            "is on, but no email service is configured, so that sign-in is off (the route answers 503 EMAIL_NOT_CONFIGURED). " +
            "Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and SMTP_FROM, or pass `email` to the backend."
        );
    }

    /**
     * The caller's roles as the database has them now.
     *
     * Read per request because the token's `roles` claim can be a whole
     * access-token lifetime stale — a demoted admin still holds a token that
     * says `admin`. So when the read fails, falling back to the claim hands
     * that token exactly the access the lookup exists to take away; during a
     * database blip it scoped a demoted admin with admin RLS. This refuses
     * instead, with the 503 `createRequireAuth` already gives the admin
     * routes: the adapter middleware answers with it, and so does the socket.
     */
    async function resolveLiveRoles(uid: string): Promise<string[]> {
        try {
            return await authRepository.getUserRoleIds(uid);
        } catch (error: unknown) {
            throw lookupRefusal("[Auth] Could not resolve roles for a request; refusing it", uid, error);
        }
    }

    /**
     * The 503 a request is refused with when its account cannot be read.
     *
     * A database that cannot be reached at all is said as that —
     * `DATABASE_UNAVAILABLE`, the answer every other door gives then — and
     * not as a doubt about the caller's permissions, which nobody was in a
     * position to have. Anything else the store throws is the lookup failing,
     * `ROLE_LOOKUP_FAILED`.
     */
    function lookupRefusal(line: string, uid: string, error: unknown): ApiError {
        if (isDatabaseUnreachable(error)) {
            // A database closed to new connections is named, with what opens
            // it, once a minute: every request fails the same way.
            if (!warnIfDatabaseClosed(error)) logger.warn(`${line}: the database is unreachable`, { uid });
            return ApiError.databaseUnavailable();
        }
        logger.warn(line, { uid, error });
        return new ApiError(503, "ROLE_LOOKUP_FAILED", "Could not verify your permissions. Please try again.");
    }

    /**
     * The roles a verified access token runs with now, or why it must not be
     * honoured at all: revoked, or its account deleted or disabled. See
     * `judgeAccessToken`. A repository that cannot answer refuses the
     * request (503), as `resolveLiveRoles` does.
     */
    async function liveRoles(payload: AccessTokenPayload): Promise<string[] | AccessTokenRefusal> {
        let verdict: AccessTokenVerdict;
        try {
            verdict = await judgeAccessToken(authRepository, payload);
        } catch (error: unknown) {
            throw lookupRefusal("[Auth] Could not judge an access token; refusing it", payload.uid, error);
        }
        if (!verdict.live) {
            logger.warn("[Security Audit] Refused an access token", {
                eventType: verdict.refusal === "revoked" ? "auth.token.revoked" : "auth.token.account_gone",
                refusal: verdict.refusal,
                uid: payload.uid
            });
            return verdict.refusal;
        }
        return verdict.roles ?? await resolveLiveRoles(payload.uid);
    }

    /**
     * Who a bearer token names, now — the one judgement both verify paths
     * make, so the data plane, the realtime socket and
     * `backend.verifyCredential` cannot disagree about a token.
     *
     * `null` when it does not verify: not one of this backend's, malformed or
     * expired. The refusal when it verifies and must not be honoured. Otherwise
     * the account, with the roles the database holds for it now — never the
     * ones the token claims, which can be a whole token lifetime stale.
     */
    async function judgeBearer(token: string): Promise<AuthenticatedUser | AccessTokenRefusal | null> {
        // The service key first, compared in constant time.
        if (serviceKey && safeCompare(token, serviceKey)) {
            return {
                uid: "service",
                email: "service@corabase.internal",
                roles: ["admin"],
                isAdmin: true,
                rawToken: token
            };
        }

        const payload = await jwt.verifyAccessToken(token);
        if (!payload) return null;

        // A token issued before the user's revocation watermark is void,
        // however well it verifies, and so is one whose account is gone.
        // This is the read that makes `logout`, `change-password`,
        // `reset-password`, `DELETE /auth/sessions` and deleting the account
        // reach the access token instead of only the refresh row.
        const roles = await liveRoles(payload);
        if (!Array.isArray(roles)) return roles;

        return {
            uid: payload.uid,
            email: payload.email ?? "",
            displayName: payload.displayName ?? null,
            roles,
            isAdmin: hasAdminRole(roles),
            // From the token, where the server wrote it at sign-in and a
            // custom-claims hook cannot reach it. Reaches the database as
            // `cora.is_anonymous()` — see the claim's own note.
            isAnonymous: payload.isAnonymous === true,
            // What `customizeAccessToken` put on the token. Rebuilt without
            // it, a claim-tenanted collection had no tenant to read —
            // `cora.jwt() ->> 'org_id'` was NULL on every backend with a
            // `config.auth` object, which is every one that runs this. The
            // socket's tenancy reads a claim too.
            ...(payload.claims ? { claims: payload.claims } : {}),
            rawToken: token
        };
    }

    const adapter: AuthAdapter = {
        id: BUILTIN_AUTH_ADAPTER_ID,

        serviceKey,

        async verifyRequest(request: Request): Promise<AuthenticatedUser | null> {
            // Tokens are accepted ONLY via the Authorization header. A `?token=`
            // query param must NOT authenticate here: URLs leak into access
            // logs, proxies, Referer headers, and browser history, and the
            // non-adapter middleware already refuses query tokens for exactly
            // that reason. Routes that legitimately need query-string tokens
            // (storage file serving for `<img src>`) use scoped download
            // tokens via `fileTokenAuth`, which never reach this adapter.
            const token = extractBearerToken(request.headers.get("authorization"));
            if (token === undefined) return null;

            // A refused token is thrown as the 401 that says why —
            // `SESSION_REVOKED`, `ACCOUNT_DISABLED` — which the adapter
            // middleware answers with, rather than read as one that does not
            // verify ("Invalid or expired token"), which it is not.
            const verdict = await judgeBearer(token);
            if (typeof verdict === "string") throw accessTokenRefusalError(verdict);
            return verdict;
        },

        async verifyToken(token: string): Promise<AuthenticatedUser | null> {
            // The same judgement the request path makes above. This is what
            // the WebSocket handler calls — at AUTHENTICATE, and again on the
            // frames that follow — and what `backend.verifyCredential` asks,
            // so a token voided for HTTP is voided there too. A refusal is
            // `null` here: the socket's contract, where a throw means the
            // store could not answer.
            const verdict = await judgeBearer(token);
            return typeof verdict === "string" ? null : verdict;
        },

        async resolveUser(uid: string): Promise<AuthenticatedUser | null> {
            let user: Awaited<ReturnType<typeof authRepository.getUserById>>;
            try {
                user = await authRepository.getUserById(uid);
            } catch (error: unknown) {
                // A uid the id column cannot hold (`abc` against a UUID key)
                // names no account. Any other failure is the store's, and is
                // not an answer about anyone.
                if (isDataException(error)) return null;
                throw error;
            }
            // A disabled account signs in nowhere, so nothing runs as it.
            if (!user || user.disabled) return null;

            const roles = await resolveLiveRoles(uid);
            const isAnonymous = user.isAnonymous === true;

            // What a token minted for this account now would carry, through
            // the same hook and the same filter as a real one: the hook adds
            // facts about the session, and the identity claims it was handed
            // are dropped, exactly as `verifyAccessToken` drops them.
            let claims: Record<string, unknown> | undefined;
            if (resolvedOps.customizeAccessToken) {
                claims = customClaimsOf(await resolvedOps.customizeAccessToken({ uid, roles, aal: "aal1" }, user));
            }

            return {
                uid,
                email: user.email,
                displayName: user.displayName ?? null,
                photoUrl: user.photoUrl ?? null,
                roles,
                isAdmin: hasAdminRole(roles),
                isAnonymous,
                ...(claims ? { claims } : {})
            };
        },

        userManagement: createUserManagementFromRepo(authRepository, resolvedOps),


        createAuthRoutes(): Hono<HonoEnv> | undefined {
            return createAuthRoutes({
                authRepo: authRepository,
                jwt,
                limiters: config.limiters,
                access: config.access,
                emailService,
                emailConfig,
                allowRegistration,
                disableSelfRegistration,
                allowAnonymous,
                allowUserLookup,
                defaultRole,
                resolveDefaultRole,
                oauthProviders,
                allowedRedirectUris,
                authHooks,
                enableMagicLink,
                enableEmailOtp,
                deviceLogin,
                cookieAuth,
                captcha,
                requireEmailVerification,
                refreshTokenReuseIntervalSeconds,
                refreshTokenReuse,
                magicLinkCreatesUsers,
                platformSignIn: config.platformSignIn
            });
        },

        createAdminRoutes(): Hono<HonoEnv> | undefined {
            const router = new Hono<HonoEnv>();
            const resetPasswordRoute = createResetPasswordRoute({
                authRepo: authRepository,
                emailService,
                emailConfig,
                serviceKey,
                authHooks,
                authTableHooks
            });
            const rolesRoute = createAdminRolesRoute({
                authRepo: authRepository,
                serviceKey
            });
            const adminUsersRoute = createAdminUsersRoute({
                authRepo: authRepository,
                emailService,
                emailConfig,
                serviceKey,
                authHooks,
                authTableHooks
            });
            router.route("/", resetPasswordRoute);
            router.route("/", rolesRoute);
            router.route("/", adminUsersRoute);
            return router;
        },

        // The adapter serves one auth table, whose hooks it was built with
        // (`authTableHooks`); the per-call argument the data doors pass (the
        // lowered table's `auth`) names the same table and is not read.
        async prepareUserCreation(values, options) {
            return prepareAdminUserValues(values, {
                authRepo: authRepository,
                emailService,
                emailConfig,
                resolvedHooks: resolvedOps,
                authTableHooks
            }, options);
        },

        describeUserCreationContract() {
            const authConfig = authTableHooks;

            // A custom hook owns the body's shape — `prepareAdminUserValues`
            // hands it the raw body and returns whatever the hook built, so the
            // fields it accepts are the hook's business and unknowable here.
            // Checking against the collection would reject bodies the hook is
            // designed to take.
            if (authConfig?.onCreateUser || resolvedOps.onAdminCreateUser) {
                return { validate: false, extraFields: [] };
            }

            // The built-in path consumes exactly two fields the users table
            // does not declare: `password`, which it hashes into `passwordHash`
            // and deletes, and `skipPasswordPolicy`, which it reads and drops.
            // Everything else it spreads through untouched, so everything else
            // has to be a real column.
            // No hook runs, so creations may be prepared at once — unless the
            // hash is the application's, which may not be reentrant.
            return { validate: true, extraFields: ["password", SKIP_PASSWORD_POLICY_FIELD], independent: !authHooks?.hashPassword };
        },

        async finalizeUserCreation(entity, clearPassword) {
            return finalizeAdminUserCreation(entity, clearPassword, {
                authRepo: authRepository,
                emailService,
                emailConfig,
                resolvedHooks: resolvedOps,
                authTableHooks
            });
        },

        // A write to the auth collection through the data API is user
        // administration, and holds to what `/admin/users` holds to — the
        // same rules and hooks, from the same functions.
        ...authCollectionUserAdmin({ authRepo: authRepository, resolvedHooks: resolvedOps }),

        async getCapabilities(): Promise<AuthAdapterCapabilities> {
            // Detect bootstrap mode: are there any users, and may the first one
            // still claim the deployment? In production the answer to the second
            // is no (`isBootstrapWindowOpen`), and advertising `needsSetup` there
            // would put a "create the first admin" form in front of a route that
            // refuses it — and tell a scanner which hosts are unclaimed.
            //
            // So the table is only asked where the window exists: in production
            // `needsSetup` is false whatever it holds, and this endpoint is
            // anonymous and fetched on every admin-panel load and login screen.
            let needsSetup = false;
            try {
                needsSetup = isBootstrapWindowOpen() && await isUserTableEmpty(authRepository);
            } catch (error) {
                // Fail closed — an unreadable users table must not open the
                // first-admin window — but say so. Silently answering "not in
                // setup mode" makes a database that is merely unreachable look
                // like a backend that has been set up already, which is the
                // login screen a fresh deployment least wants to see.
                logger.warn("[Auth] Could not count users for `needsSetup`; reporting the backend as already set up.", {
                    error: error instanceof Error ? error.message : String(error)
                });
            }

            // `buildBuiltinAuthCapabilities` is the only place this payload is
            // assembled, so `GET /auth/config` cannot drift from what the auth
            // routes enforce — see `capabilities.ts`.
            return buildBuiltinAuthCapabilities({
                needsSetup,
                allowRegistration,
                disableSelfRegistration,
                allowAnonymous,
                enableMagicLink,
                enableEmailOtp,
                enableDeviceLogin: !!deviceLogin,
                emailConfigured: !!emailService?.isConfigured(),
                enabledProviders: oauthProviders.map((p) => p.id),
                providerClientIds: Object.fromEntries(oauthProviders
                    .flatMap((p) => p.publicClientId ? [[p.id, p.publicClientId] as const] : []))
            });
        }
    };

    return adapter;
}

// ─── Internal Helpers ────────────────────────────────────────────────────────

function createUserManagementFromRepo(repo: AuthRepository, resolvedOps: ResolvedAuthHooks): UserManagementAdapter {
    return {
        async listUsers(options?: AuthUserListOptions): Promise<AuthUserListResult> {
            const result = await repo.listUsersPaginated({
                limit: options?.limit,
                offset: options?.offset,
                search: options?.search,
                orderBy: options?.orderBy,
                orderDir: options?.orderDir,
                roleId: options?.roleId
            });
            return {
                users: result.users.map(toAuthUserData),
                total: result.total,
                limit: result.limit,
                offset: result.offset
            };
        },

        async getUserById(id: string): Promise<AuthUserData | null> {
            const user = await repo.getUserById(id);
            return user ? toAuthUserData(user) : null;
        },

        async createUser(data: AuthCreateUserData): Promise<AuthUserData> {
            const passwordHash = data.password ? await resolvedOps.hashPassword(data.password) : undefined;
            let createData: import("./interfaces").CreateUserData = {
                email: data.email,
                passwordHash,
                displayName: data.displayName,
                photoUrl: data.photoUrl,
                metadata: data.metadata,
                ...(data.emailVerified !== undefined ? { emailVerified: data.emailVerified } : {})
            };
            if (resolvedOps.beforeUserCreate) {
                createData = await resolvedOps.beforeUserCreate(createData);
            }
            const user = await repo.createUser(createData);
            if (resolvedOps.afterUserCreate) {
                try {
                    await resolvedOps.afterUserCreate(user);
                } catch (err) {
                    logger.error("[AuthHooks] afterUserCreate error", { error: err instanceof Error ? err.message : err });
                }
            }
            return toAuthUserData(user);
        },

        async updateUser(id: string, data: Partial<AuthCreateUserData>): Promise<AuthUserData | null> {
            const updateData: Record<string, unknown> = {};
            if (data.email !== undefined) updateData.email = data.email;
            if (data.displayName !== undefined) updateData.displayName = data.displayName;
            if (data.photoUrl !== undefined) updateData.photoUrl = data.photoUrl;
            if (data.metadata !== undefined) updateData.metadata = data.metadata;
            const passwordHash = data.password ? await resolvedOps.hashPassword(data.password) : undefined;
            const user = await repo.updateUser(id, updateData);
            // A new password ends the account's sessions, whichever door set
            // it — so it goes through the same helper as every route does,
            // rather than riding along in `updateData`.
            if (user && passwordHash) {
                await replaceUserPassword(repo, id, passwordHash);
            }
            return user ? toAuthUserData(user) : null;
        },

        async deleteUser(id: string): Promise<void> {
            // Call beforeUserDelete hook (throw to prevent deletion)
            if (resolvedOps.beforeUserDelete) {
                await resolvedOps.beforeUserDelete(id);
            }

            // The sessions end with the account on every engine — see the
            // same line in `DELETE /admin/users/:uid`.
            await repo.deleteAllRefreshTokensForUser(id);
            await repo.deleteUser(id);

            // Fire afterUserDelete hook (fire-and-forget)
            if (resolvedOps.afterUserDelete) {
                resolvedOps.afterUserDelete(id).catch(err => {
                    logger.error("[AuthHooks] afterUserDelete error", { error: err instanceof Error ? err.message : err });
                });
            }
        },

        async getUserRoles(uid: string): Promise<string[]> {
            return repo.getUserRoleIds(uid);
        },

        async setUserRoles(uid: string, roleIds: string[]): Promise<void> {
            await repo.setUserRoles(uid, roleIds);
        }
    };
}

function toAuthUserData(user: { id: string; email: string; displayName?: string | null; photoUrl?: string | null; emailVerified?: boolean; metadata?: Record<string, unknown>; createdAt?: Date; updatedAt?: Date }): AuthUserData {
    return {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        photoUrl: user.photoUrl,
        emailVerified: user.emailVerified,
        metadata: user.metadata,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
    };
}
