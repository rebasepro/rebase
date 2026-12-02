import { CorabaseApiError, Transport } from "./transport";
import { AUTH_FLOW_HEADER, CorabaseClientError, JSON_AUTH_FLOW_HEADERS } from "@corabase/types";
import { requestAppleAuthorization } from "./apple-sign-in";
import type { AuthConfigDocument, AuthChangeEvent, CorabaseSession, AuthTokens, DeviceSession, User } from "@corabase/types";

// Re-export canonical types so `import { CorabaseSession } from "@corabase/client"` keeps working
export type { CorabaseSession, RebaseSession, AuthTokens, AuthChangeEvent, DeviceSession } from "@corabase/types";

/** Minimal, non-sensitive user profile returned by {@link findUserByEmail}. */
export interface PublicUserProfile {
    uid: string;
    displayName: string | null;
    photoURL: string | null;
}

/** Map a raw user object from an auth response (`/login`, `/refresh`, `/me`) to a `User`. */
function mapRawUser(raw: Record<string, unknown>): User {
    return {
        uid: raw.uid as string,
        email: (raw.email as string | null) ?? null,
        displayName: (raw.displayName as string | null) ?? null,
        photoURL: (raw.photoURL as string | null) ?? null,
        providerId: (raw.providerId as string | undefined) ?? "password",
        isAnonymous: (raw.isAnonymous as boolean | undefined) ?? false,
        emailVerified: raw.emailVerified as boolean | undefined,
        ...(raw.pendingEmail !== undefined ? { pendingEmail: raw.pendingEmail as string | null } : {}),
        roles: raw.roles as string[] | undefined,
        metadata: raw.metadata as Record<string, unknown> | undefined,
    };
}

/** Placeholder user, used only as a last resort when none can be resolved. */
const EMPTY_USER: User = { uid: "", email: null, displayName: null, photoURL: null, providerId: "password", isAnonymous: false };


/**
 * What `GET /auth/config` answers: the backend's auth capability document, and
 * whether it serves storage.
 *
 * Declared once, in `@corabase/types`, and re-exported here under the name the
 * endpoint uses. The SDK used to carry its own near-copy of it, which listed an
 * `emailServiceEnabled` flag no backend has ever sent and omitted half of what
 * every backend does send.
 */
export type AuthConfig = AuthConfigDocument;

/**
 * A device sign-in waiting to be approved in a browser. See
 * `startDeviceLogin`.
 */
export interface DeviceLoginStart {
    /** The secret this device polls with. Never shown. */
    deviceCode: string;
    /** The code the person checks on the approval page, like `BCDF-GHJK`. */
    userCode: string;
    /** The approval page. */
    verificationUri: string;
    /** The approval page with the code filled in. */
    verificationUriComplete: string;
    /** Seconds until the sign-in expires. */
    expiresIn: number;
    /** Seconds to wait between polls. */
    interval: number;
}

/** What one poll of a device sign-in found. See `pollDeviceLogin`. */
export type DeviceLoginPoll =
    | { status: "pending"; interval: number }
    /** Polled too soon: wait `interval` seconds — the new, longer interval — before the next. */
    | { status: "slow_down"; interval: number }
    | { status: "denied" }
    | { status: "expired" }
    | { status: "approved"; user: User; accessToken: string; refreshToken: string };

/** A device sign-in as the approval page shows it. See `describeDeviceLogin`. */
export interface DeviceLoginRequest {
    userCode: string;
    /** What the device calls itself, e.g. `Corabase CLI on francesco-mbp`. */
    clientName: string;
    /** The address the device asked from. */
    requestIp: string;
    requestUserAgent: string;
    status: "pending" | "approved" | "denied" | "consumed" | "expired";
    createdAt: string;
    expiresAt: string;
}

/** The body of an Apple sign-in. See `signInWithApple`. */
export interface AppleSignInPayload {
    /** The authorization code Apple returned. */
    code: string;
    /** Web: the redirect URI the browser authorization used. */
    redirectUri?: string;
    /** Native: the bundle id of the app that obtained the code. */
    bundleId?: string;
    /**
     * The name Apple reports on the first authorization only. An `email`
     * here is ignored — the backend reads the address from Apple's id_token.
     */
    user?: { name?: { firstName?: string; lastName?: string }; email?: string };
}

export interface AuthStorage {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
}

export function createMemoryStorage(): AuthStorage {
    const store: Record<string, string> = {};
    return {
        getItem(key) { return store[key] ?? null; },
        setItem(key, value) { store[key] = value; },
        removeItem(key) { delete store[key]; }
    };
}

function detectStorage(): AuthStorage {
    try {
        // Only a browser's: Node 22.23+ has a `localStorage` of its own, which
        // warns ("`--localstorage-file` was provided without a valid path") the
        // moment it is touched, so every script using the SDK printed it.
        if (typeof window !== "undefined" && typeof localStorage !== "undefined") {
            localStorage.setItem("__corabase_test__", "1");
            localStorage.removeItem("__corabase_test__");
            return localStorage;
        }
    } catch (e) { /* ignore */ }
    return createMemoryStorage();
}

export interface CreateAuthOptions {
    storage?: AuthStorage;
    authPath?: string;
    autoRefresh?: boolean;
    persistSession?: boolean;
    /**
     * Where the refresh token lives.
     * - `"cookie"`: in an HttpOnly cookie the server sets (its `auth.cookieAuth`),
     *   out of reach of script on the page. The access token stays in memory.
     * - `"json"`: in the response body, kept in `storage`. For a client with no
     *   cookie jar, against a server that does not use `cookieAuth`.
     *
     * Defaults to `"cookie"` in a browser and `"json"` anywhere else, or when
     * `storage` is passed: see {@link resolveAuthFlowMode}.
     */
    authFlowMode?: "json" | "cookie";
}

/**
 * The flow mode a client uses when `authFlowMode` is not set.
 *
 * Cookie in a browser. A Corabase backend keeps the refresh token in a cookie
 * and answers the body's with `""` (the runtime always; one booted with
 * `initializeCorabaseBackend` unless it sets `cookieAuth: false`), so a browser
 * client defaulting to json held nothing to renew with, and was signed out
 * without a word once its access token expired, about an hour after sign-in.
 *
 * Json off the browser (Node, a worker, React Native), where there is no
 * cookie jar to keep it in — and in a browser that passes its own `storage`,
 * which says where the session is to be kept: a second client on the page
 * that keeps its own sign-in apart from the page's cookie. In cookie mode
 * nothing would be kept there, and every reload would lose that sign-in.
 */
export function resolveAuthFlowMode(options?: CreateAuthOptions): "json" | "cookie" {
    if (options?.authFlowMode) return options.authFlowMode;
    return typeof document !== "undefined" && !options?.storage ? "cookie" : "json";
}

/**
 * Finishing a sign-in that the server refused with `MFA_REQUIRED`.
 *
 * That refusal carries `details.mfaToken` — proof the first factor was
 * accepted, good for five minutes and for nothing but the two challenge routes
 * — and `details.factors`, the factors the account can answer with.
 */
export interface MfaPendingOptions {
    /** `details.mfaToken` of the `MFA_REQUIRED` refusal. */
    mfaToken?: string;
}

export function createAuth(transport: Transport, options?: CreateAuthOptions) {
    const opts = options || {};
    const storage = opts.storage || detectStorage();
    const authPath = opts.authPath || "/auth";
    const autoRefresh = opts.autoRefresh !== false;
    const persistSession = opts.persistSession !== false;
    const authFlowMode = resolveAuthFlowMode(opts);
    /** Whether the app passed the storage this client keeps its session in. */
    const ownStorage = opts.storage !== undefined;

    const STORAGE_KEY = "corabase_auth";
    /**
     * Where a client from before the rename to Corabase kept the session. Read
     * when the new key holds nothing, and moved to it, so a signed-in user stays
     * signed in across the upgrade; cleared on sign-out with the new one.
     */
    const LEGACY_STORAGE_KEY = "rebase_auth";
    const REFRESH_BUFFER_MS = 120000;
    /**
     * The largest delay `setTimeout` can hold — 2^31 - 1 ms, about 24.8 days.
     * Anything larger is silently clamped to 1ms by Node and every browser.
     */
    const MAX_TIMER_DELAY_MS = 2_147_483_647;
    // Auto-refresh resilience: retry transient failures with exponential backoff
    // (1s, 2s, 4s, … capped) before giving up.
    const MAX_REFRESH_RETRIES = 5;
    const REFRESH_RETRY_BASE_MS = 1000;
    const REFRESH_RETRY_MAX_MS = 30000;

    let currentSession: CorabaseSession | null = null;
    /**
     * Which sign-in `currentSession` belongs to. Bumped whenever the session
     * is replaced by anything other than its own refresh — a sign-in, a
     * sign-out, a revocation, a local abandon — so a refresh already in flight
     * can tell, when its answer lands, that the session it was refreshing has
     * ended. Its answer is then dropped: adopting it put a signed-out session
     * back in memory, in storage and on the transport, announced
     * TOKEN_REFRESHED after SIGNED_OUT, and overwrote whoever had signed in
     * since.
     */
    let sessionEpoch = 0;
    const listeners = new Set<(event: AuthChangeEvent, session: CorabaseSession | null) => void>();
    let refreshTimeout: ReturnType<typeof setTimeout> | null = null;
    // De-dupe concurrent refreshes. On boot (esp. cookie mode + React StrictMode)
    // multiple callers can trigger refresh at once; without this they race — the
    // server rotates the refresh token twice and the browser can end up with a
    // cookie the DB no longer matches. A single in-flight promise is shared.
    let inFlightRefresh: Promise<CorabaseSession> | null = null;
    /** The `sessionEpoch` the in-flight refresh was started for. */
    let inFlightEpoch = -1;
    let resolveInitialized: (value: void | PromiseLike<void>) => void;
    const isInitialized = new Promise<void>((resolve) => {
        resolveInitialized = resolve;
    });
    /** See {@link SessionRestoreOutcome}. Set once, before `isInitialized` settles. */
    let restoreOutcome: SessionRestoreOutcome = "pending";
    /** Settle the load-time restore, saying how it ended. */
    function settleRestore(outcome: Exclude<SessionRestoreOutcome, "pending">) {
        if (restoreOutcome === "pending") restoreOutcome = outcome;
        resolveInitialized!();
    }

    function authUrl(endpoint: string) {
        return transport.baseUrl + transport.apiPath + authPath + endpoint;
    }

    /**
     * What a json-mode client says on every auth request — through
     * {@link getFetch}, and on the session upgrades sent through the
     * transport: {@link AUTH_FLOW_HEADER}, under its old name as well for a
     * server from before the rename to Corabase. A server with `cookieAuth` then
     * hands it the refresh token in the body and reads the one it presents
     * from there, as a server without `cookieAuth` does, so it can renew. Told
     * nothing, that server answers `refreshToken: ""` and keeps the token in a
     * cookie this client never sends — a Node or React Native client, or a
     * second client in a browser that keeps its own sign-in apart from the
     * page's cookie session — and the session ends with its first access
     * token.
     */
    const flowHeaders: Record<string, string> = authFlowMode === "json" ? { ...JSON_AUTH_FLOW_HEADERS } : {};

    function withFlowHeaders(headers: HeadersInit | undefined): HeadersInit {
        if (typeof Headers !== "undefined" && headers instanceof Headers) {
            const merged = new Headers(headers);
            for (const [name, value] of Object.entries(JSON_AUTH_FLOW_HEADERS)) merged.set(name, value);
            return merged;
        }
        if (Array.isArray(headers)) return [...headers, ...Object.entries(JSON_AUTH_FLOW_HEADERS)];
        return { ...flowHeaders, ...headers };
    }

    /** `fetch` for the auth routes: the transport's, carrying {@link flowHeaders}. */
    function getFetch(): typeof fetch {
        const fetchFn = transport.fetchFn || globalThis.fetch;
        if (authFlowMode !== "json") return fetchFn;
        return (input: RequestInfo | URL, init?: RequestInit) => fetchFn(input, { ...init, headers: withFlowHeaders(init?.headers) });
    }

    /**
     * The body of a request that presents the refresh token — `/refresh` and
     * `/logout`.
     *
     * Empty in cookie mode. The token is in an HttpOnly cookie the browser
     * attaches, and this client never holds it: what it holds is the `""` the
     * server answers in its place. Sending that back was sending a blank token
     * beside the cookie, and a server that refused the blank (0.10.0 through
     * 0.23, with 400 INVALID_INPUT) never read the cookie — so no tab that outlived
     * its access token could renew it, while a reload, which had no session in
     * memory and so sent no field, could.
     *
     * `probe` marks the load-time restore of {@link probeSession}: in cookie
     * mode the body is then `{ "probe": true }`.
     */
    function refreshTokenBody(probe = false): string {
        if (authFlowMode === "cookie") return JSON.stringify(probe ? { probe: true } : {});
        return JSON.stringify({ refreshToken: currentSession?.refreshToken });
    }

    /**
     * The refresh token a new session keeps, given the one an answer carried.
     *
     * In cookie mode, none: the server answers `refreshToken: ""` because the
     * cookie holds it, and that `""` is "not held here", not a token to carry
     * forward or present. Otherwise the answer's token, or — from a server
     * that omits it on a rotation it did not make — the one already held.
     */
    function heldRefreshToken(received: string | undefined): string {
        if (authFlowMode === "cookie") return "";
        return received || currentSession?.refreshToken || "";
    }

    let flowMismatchReported = false;
    /**
     * Say so at sign-in, once, when the server's answer shows this client
     * cannot renew the session it is starting.
     *
     * A server with `cookieAuth` answers `refreshToken: ""` and puts the token
     * in the cookie; one without it puts the token in the body. A json client
     * says so with {@link AUTH_FLOW_HEADER}, and a server that honours it puts
     * its token in the body either way. A client in the other mode holds
     * nothing it can renew with, and finds out when the access token expires —
     * in json mode by dropping the session without a word. The answer to the
     * sign-in is the first moment it is known.
     */
    function reportFlowMismatch(received: string | undefined, expiresAt: number) {
        // An answer without the field says nothing about where the token is.
        if (flowMismatchReported || received === undefined) return;
        const serverUsesCookie = received === "";
        if (serverUsesCookie === (authFlowMode === "cookie")) return;
        // A json client that brought its own storage chose to keep its sign-in
        // apart from the page's cookie session — a second client in a browser,
        // such as a guest beside the signed-in account. That is a choice, not a
        // misconfiguration, so it is not reported.
        if (serverUsesCookie && ownStorage) return;
        flowMismatchReported = true;
        const ends = Number.isFinite(expiresAt)
            ? `in about ${Math.max(1, Math.round((expiresAt - Date.now()) / 60000))} minutes`
            : "when its access token expires";
        console.error(serverUsesCookie
            ? "[corabase] This server keeps the refresh token in an HttpOnly cookie (its `auth.cookieAuth`), " +
              "but this client is in json mode and was handed none, so the session it just started cannot be " +
              `renewed and ends ${ends}. The server is older than the release that hands a json client its ` +
              "refresh token: update it, or, in a browser, create the client with " +
              `\`auth: { authFlowMode: "cookie" }\`.`
            : "[corabase] This server returned the refresh token in the response body, so it does not use " +
              "`auth.cookieAuth`, and this client, in cookie mode, cannot renew the session it just started: " +
              `it ends ${ends}. Turn on \`auth.cookieAuth\` on the server, or create the client with ` +
              "`auth: { authFlowMode: \"json\" }`.");
    }

    /**
     * Whether the server refused a refresh as malformed: a 400, which says the
     * request this client built is not one that server accepts.
     *
     * That is a client/server contract mismatch, not a blip. The identical
     * request is refused identically however often it is sent, so retrying it
     * on a backoff only hides the error behind six identical ones — which is
     * how a cookie-mode tab, refused this way after every wake from sleep,
     * quietly ended on its login screen.
     */
    function isMalformedRefreshError(err: unknown): boolean {
        return err instanceof CorabaseApiError && err.status === 400;
    }

    type ErrorBody = { error?: { message?: string; code?: string; details?: unknown }; message?: string; code?: string; details?: unknown } | undefined;

    function apiError(status: number, body: ErrorBody, statusText: string): CorabaseApiError {
        return new CorabaseApiError(
            body?.error?.message || body?.message || statusText,
            {
                status,
                code: body?.error?.code || body?.code,
                details: body?.error?.details || body?.details
            }
        );
    }

    function throwApiError(status: number, body: ErrorBody, statusText: string): never {
        throw apiError(status, body, statusText);
    }

    function emit(event: AuthChangeEvent, session: CorabaseSession | null) {
        for (const fn of listeners) {
            try {
                fn(event, session);
            } catch (e) {
                // Isolated so one bad handler cannot stop the rest being told —
                // but reported, because the throw came from the caller's own
                // code and discarding it made a broken `onAuthStateChange`
                // handler look like an event that never fired. The socket in
                // this package already reports handler errors this way.
                console.error("Error in auth state change listener:", e);
            }
        }
    }

    function saveSession(session: CorabaseSession) {
        if (!persistSession || authFlowMode === "cookie") return;
        try {
            storage.setItem(STORAGE_KEY, JSON.stringify(session));
            storage.removeItem(LEGACY_STORAGE_KEY);
        } catch (e) { /* ignore */ }
    }

    function clearStoredSession() {
        try {
            storage.removeItem(STORAGE_KEY);
            storage.removeItem(LEGACY_STORAGE_KEY);
        } catch (e) { /* ignore */ }
    }

    function loadStoredSession(): CorabaseSession | null {
        try {
            const raw = storage.getItem(STORAGE_KEY);
            if (raw) return JSON.parse(raw) as CorabaseSession;
            const legacy = storage.getItem(LEGACY_STORAGE_KEY);
            if (legacy) {
                const session = JSON.parse(legacy) as CorabaseSession;
                storage.setItem(STORAGE_KEY, legacy);
                storage.removeItem(LEGACY_STORAGE_KEY);
                return session;
            }
        } catch (e) { /* ignore */ }
        return null;
    }

    /**
     * A refresh failure is only fatal if the refresh token itself is rejected
     * (expired / invalid / forbidden). Network blips, timeouts, and 5xx (e.g. a
     * backend restart mid-session) are transient and must NOT log the user out.
     */
    function isFatalRefreshError(err: unknown): boolean {
        if (!(err instanceof CorabaseApiError)) return false; // network/other → transient
        // Another tab (or a retry of our own request) rotated the token we
        // were holding. In cookie mode the jar may ALREADY contain the
        // replacement, so this is the one 401 that is worth retrying: giving
        // up here is precisely the bug where opening a second tab signs you
        // out of both.
        if (err.code === "TOKEN_ALREADY_USED") return false;
        if (err.code === "INVALID_TOKEN" || err.code === "TOKEN_EXPIRED") return true;
        // 401/403 are auth failures; other statuses (incl. 5xx, 0) are transient.
        return err.status === 401 || err.status === 403;
    }

    /**
     * Drop this client's session without telling the server.
     *
     * `signOut()` is a user action: it POSTs /logout, which revokes the whole
     * sign-in. That is the wrong hammer for a refresh that failed. Our token
     * may be stale precisely because a sibling tab holds a live one, and
     * logging out on its behalf would turn one tab's bad luck into everybody
     * being signed out — the exact failure this work exists to remove.
     *
     * Storage is left alone when it no longer holds the session being
     * abandoned. It is shared with every other tab of the app, so a different
     * session there is a sibling's live one — a rotation this tab missed, or
     * another sign-in — and deleting it signed that tab out on its next load.
     */
    function abandonSessionLocally() {
        endSession(storageHoldsCurrentSession());
    }

    /** Whether storage holds this client's session — or no session at all. */
    function storageHoldsCurrentSession(): boolean {
        const persisted = loadStoredSession();
        return !persisted || !currentSession || persisted.refreshToken === currentSession.refreshToken;
    }

    /** Drop the session from memory, storage and the transport, and say so. */
    function endSession(clearStorage = true) {
        sessionEpoch++;
        currentSession = null;
        if (clearStorage) clearStoredSession();
        if (refreshTimeout) {
            clearTimeout(refreshTimeout);
            refreshTimeout = null;
        }
        transport.setToken(null);
        emit("SIGNED_OUT", null);
    }

    /**
     * Recover from a 401 on an ordinary API request.
     *
     * Returns `true` when the caller should retry — we minted a fresh access
     * token. When the refresh is rejected *fatally* (the refresh token itself
     * is invalid, expired or revoked) this client can no longer act as the
     * user at all, so we drop the session and emit `SIGNED_OUT`. UIs gate on
     * that event, so they show their login screen instead of leaving the user
     * staring at "Invalid or expired token" on every view.
     *
     * Transient failures (offline, 5xx, backend restarting) keep the session:
     * the scheduled refresh backs off and retries, and the token is very
     * likely still good once the backend answers again.
     */
    async function handleUnauthorized(): Promise<boolean> {
        // No session to recover: the 401 is just an anonymous caller hitting a
        // protected route. Emitting SIGNED_OUT here would fire sign-out
        // handlers for a user who was never signed in.
        if (!currentSession) return false;

        // Nothing to refresh *with* — the access token is dead and there is no
        // way back. Same end state as a rejected refresh token.
        if (authFlowMode !== "cookie" && !currentSession.refreshToken) {
            abandonSessionLocally();
            return false;
        }

        const epoch = sessionEpoch;
        try {
            await refreshSession();
            // Retry only as the session the request was refused for. If it
            // ended while the refresh was in flight, re-sending the request
            // would send it as whoever signed in since — or as nobody.
            return epoch === sessionEpoch;
        } catch (err) {
            if (epoch === sessionEpoch && isFatalRefreshError(err)) {
                abandonSessionLocally();
            }
            return false;
        }
    }

    /**
     * Requests the refresh itself is making — the `/me` read when its answer
     * carries no user. They go out with the token the refresh has just put on
     * the transport, and must not wait for the refresh they are part of.
     */
    let refreshOwnRequests = 0;

    /** The cookie-mode restore started on load, until it settles. */
    let cookieRestore: Promise<void> | null = null;

    /**
     * How close to expiry a token is treated as spent by a request about to
     * carry it — the margin the socket's token check uses. Well inside the
     * scheduled refresh's own lead ({@link REFRESH_BUFFER_MS}), so while that
     * timer runs a request never waits for it.
     */
    const SPENT_TOKEN_MARGIN_MS = 10_000;

    /**
     * Whether a request about to carry this session's token should first get a
     * fresh one: the token has expired or is about to, and can be renewed.
     */
    function needsFreshToken(session: CorabaseSession): boolean {
        // An expiry nobody stated is not one that has passed (see
        // `scheduleRefresh`): read as spent, it refreshed before every request.
        if (!Number.isFinite(session.expiresAt)) return false;
        if (session.expiresAt > Date.now() + SPENT_TOKEN_MARGIN_MS) return false;
        return authFlowMode === "cookie" || !!session.refreshToken;
    }

    /**
     * The transport's {@link TokenRefresher}: whether a request should wait for
     * a fresher token than the one held, and which token to send when it does.
     *
     * It waits when this client holds a session whose access token has expired
     * (or is about to) and that can be refreshed. That is a session restored
     * from storage with an expired token, whose refresh started at load and
     * left the transport holding no token at all until it landed — so a request
     * made meanwhile went out anonymous and, on a route with a public read
     * policy, was answered with public rows instead of a 401. And it is a
     * session whose refresh timer never fired — a laptop asleep past
     * `expiresAt`, a frozen tab restored — where every request went out with a
     * dead token, came back 401, and was sent again: twice the requests and a
     * round trip of latency each.
     *
     * The refresh is {@link refreshSession}, so a burst of requests shares one
     * (the one started at load included). A refresh that fails without the
     * refresh token being refused hands back the token the request would have
     * carried anyway: the 401 path then does exactly what it always did. One
     * refused, or one whose session ended while it ran, hands back nothing, so
     * the transport sends what it holds now — no token after a sign-out or a
     * refused restore, the new account's after a sign-in — and never the
     * token of the account that has gone. The realtime socket authenticates
     * through this same path.
     */
    function tokenForRequest(): Promise<string | undefined> | undefined {
        if (refreshOwnRequests > 0) return undefined;
        const session = currentSession;
        // Cookie mode restores on load with no session in memory at all — the
        // refresh token is a cookie this page cannot read — so a request made
        // before that restore answers would go out anonymous. It waits for the
        // answer and then carries whatever token the transport holds: the
        // restored session's, or none when there was nothing to restore.
        if (!session) return cookieRestore?.then(() => undefined);
        if (!needsFreshToken(session)) return undefined;
        const epoch = sessionEpoch;
        return refreshSession().then(
            (fresh) => (epoch === sessionEpoch ? fresh.accessToken : undefined),
            // A refused refresh token ends the session, so the request goes
            // out with what the transport holds — nothing, for a session
            // being restored on load — rather than the ended session's token.
            (err: unknown) => (epoch === sessionEpoch && !isFatalRefreshError(err) ? session.accessToken : undefined)
        );
    }
    transport.setTokenRefresher?.(tokenForRequest);

    async function attemptScheduledRefresh(attempt: number) {
        const epoch = sessionEpoch;
        try {
            await refreshSession();
            // On success, refreshSession() re-schedules the next refresh itself.
        } catch (err) {
            // The session this was refreshing has ended — signed out, or
            // replaced by a sign-in that schedules its own. Retrying would
            // refresh nothing, and giving up would sign out a second time.
            if (epoch !== sessionEpoch) return;
            if (isFatalRefreshError(err)) {
                abandonSessionLocally();
                return;
            }
            // Refused as malformed, and already reported by `requestRefresh`.
            // Sending it again gets the same answer. The token was never
            // refused, so the session stays, as it does when retries run out.
            if (isMalformedRefreshError(err)) return;
            if (attempt >= MAX_REFRESH_RETRIES) {
                // Out of retries. A token the server kept refusing — as
                // already used, the one refusal retried at all — is as dead as
                // one it rejected outright. A server that could not be reached,
                // or kept failing, has said nothing about the token: the
                // session stays, and the next request it refuses tries again.
                if (err instanceof CorabaseApiError && (err.status === 401 || err.status === 403)) {
                    abandonSessionLocally();
                }
                return;
            }
            // Transient failure — back off and retry rather than dropping the session.
            scheduleRetry(attempt);
        }
    }

    /** Try the scheduled refresh again after a backoff: 1s, 2s, 4s, … capped. */
    function scheduleRetry(attempt: number) {
        const backoff = Math.min(REFRESH_RETRY_BASE_MS * 2 ** attempt, REFRESH_RETRY_MAX_MS);
        refreshTimeout = setTimeout(() => { void attemptScheduledRefresh(attempt + 1); }, backoff);
    }

    function scheduleRefresh(expiresAt: number) {
        if (refreshTimeout) clearTimeout(refreshTimeout);
        if (!autoRefresh) return;
        // No stated expiry — a backend that left `accessTokenExpiresAt` out.
        // `delay` would be NaN, which `setTimeout` runs at once, and every
        // refresh would re-arm the next with no gap. Nothing to schedule: the
        // token is used until the server refuses it, and the 401 path
        // refreshes it then.
        if (!Number.isFinite(expiresAt)) return;

        const delay = (expiresAt - REFRESH_BUFFER_MS) - Date.now();

        if (delay <= 0) {
            void attemptScheduledRefresh(0);
            return;
        }

        // `setTimeout` holds its delay in a 32-bit signed integer. Past
        // ~24.8 days it does not wait — it clamps to 1ms and fires at once. The
        // refresh would then land, receive a token expiring just as far out,
        // schedule again and overflow again: a hot loop against
        // `/auth/refresh`, one per open tab.
        //
        // `auth.accessExpiresIn` is configurable and defaults to "1h", so this
        // is dormant on a default deployment and immediate on `"30d"` — an
        // ordinary setting for an internal tool. Re-arm instead of refreshing:
        // sleep the maximum, then work out again how long is left.
        if (delay > MAX_TIMER_DELAY_MS) {
            refreshTimeout = setTimeout(() => scheduleRefresh(expiresAt), MAX_TIMER_DELAY_MS);
            return;
        }

        refreshTimeout = setTimeout(() => { void attemptScheduledRefresh(0); }, delay);
    }

    /**
     * Stop the scheduled token refresh, leaving the session itself alone.
     *
     * This is teardown, not sign-out. `scheduleRefresh` arms an ordinary
     * `setTimeout` up to a token lifetime away, and it is not `unref`'d — so on
     * Node it holds the event loop open by itself. `client.close()` promised
     * that "a script that does not call this will not exit on its own", which
     * was true, while the converse it plainly implies was not: a signed-in
     * client that closed its socket still hung, because this timer outlived it.
     * Any script, cron handler or job that signs in hit that.
     *
     * Deliberately does NOT clear the session, touch storage, or emit
     * SIGNED_OUT. Closing a client is not the user signing out — `signOut()`
     * POSTs /logout and revokes the whole sign-in, which is the wrong hammer
     * (see `abandonSessionLocally`) — and a persisted session must still be
     * there for the next client to restore.
     */
    function stopAutoRefresh() {
        if (refreshTimeout) {
            clearTimeout(refreshTimeout);
            refreshTimeout = null;
        }
    }

    function handleAuthResponse(data: { tokens: AuthTokens, user: Record<string, unknown> }, event?: AuthChangeEvent): CorabaseSession {
        sessionEpoch++;
        reportFlowMismatch(data.tokens.refreshToken, data.tokens.accessTokenExpiresAt);
        const user: User = mapRawUser(data.user);
        const session: CorabaseSession = {
            accessToken: data.tokens.accessToken,
            refreshToken: heldRefreshToken(data.tokens.refreshToken),
            expiresAt: data.tokens.accessTokenExpiresAt,
            user
        };
        currentSession = session;
        saveSession(session);
        transport.setToken(session.accessToken);
        scheduleRefresh(session.expiresAt);
        emit(event || "SIGNED_IN", session);
        return session;
    }

    async function signInWithEmail(email: string, password: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/login"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email,
password }),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const session = handleAuthResponse(body, "SIGNED_IN");
        return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
    }

    async function signUp(email: string, password: string, displayName?: string) {
        const fetchFn = getFetch();
        const payload: Record<string, string> = { email,
password };
        if (displayName !== undefined) payload.displayName = displayName;
        const res = await fetchFn(authUrl("/register"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        // A backend with `requireEmailVerification` registers confirm-first:
        // no session until the address is proven, and the same answer whether
        // or not the address already had an account.
        if (body && typeof body === "object" && "confirmationRequired" in body && body.confirmationRequired === true) {
            return { confirmationRequired: true as const, user: null, accessToken: null, refreshToken: null };
        }
        const session = handleAuthResponse(body, "SIGNED_IN");
        return {
            confirmationRequired: false as const,
            user: session.user,
            accessToken: session.accessToken,
            refreshToken: session.refreshToken
        };
    }

    /**
     * Sign in with Google.
     *
     * Supports three invocation styles:
     * - `signInWithGoogle({ idToken })` — ID-token flow (One Tap / Sign In button)
     * - `signInWithGoogle({ accessToken })` — Access-token flow (popup)
     * - `signInWithGoogle({ code, redirectUri })` — Authorization code flow (most secure)
     */
    async function signInWithGoogle(
        payload: { idToken: string } | { accessToken: string } | { code: string; redirectUri: string }
    ) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/google"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const responseBody = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, responseBody, res.statusText);
        const session = handleAuthResponse(responseBody, "SIGNED_IN");
        return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
    }

    async function signInWithLinkedin(code: string, redirectUri: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/linkedin"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code,
redirectUri }),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const session = handleAuthResponse(body, "SIGNED_IN");
        return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
    }

    /**
     * Generic OAuth sign-in. Posts the given payload to `/auth/{providerId}`.
     * Use this for any provider registered on the backend.
     */
    async function signInWithOAuth(providerId: string, payload: Record<string, unknown>) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl(`/${providerId}`), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const session = handleAuthResponse(body, "SIGNED_IN");
        return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
    }

    // Convenience wrappers for all supported OAuth providers

    async function signInWithGitHub(code: string, redirectUri: string) {
        return signInWithOAuth("github", { code,
redirectUri });
    }

    async function signInWithMicrosoft(code: string, redirectUri: string) {
        return signInWithOAuth("microsoft", { code,
redirectUri });
    }

    /**
     * Sign in with an Apple authorization code.
     *
     * - Web: `signInWithApple({ code, redirectUri, user })` — or let
     *   {@link signInWithApplePopup} obtain the code for you.
     * - Native (iOS, iPadOS, macOS): `signInWithApple({ code, bundleId, user })`
     *   with the `authorizationCode` from `ASAuthorizationController`. The
     *   bundle id must be in the backend's `APPLE_BUNDLE_IDS`.
     *
     * `user` carries the name Apple reports on the first authorization only.
     * The positional `(code, redirectUri, user)` form is the web call, kept for
     * existing callers.
     */
    async function signInWithApple(
        payloadOrCode: AppleSignInPayload | string,
        redirectUri?: string,
        user?: AppleSignInPayload["user"]
    ) {
        const payload: AppleSignInPayload = typeof payloadOrCode === "string"
            ? { code: payloadOrCode, redirectUri, user }
            : payloadOrCode;
        return signInWithOAuth("apple", {
            code: payload.code,
            ...(payload.redirectUri !== undefined ? { redirectUri: payload.redirectUri } : {}),
            ...(payload.bundleId !== undefined ? { bundleId: payload.bundleId } : {}),
            // Only the name: the backend takes the address from Apple's
            // id_token and nowhere else.
            ...(payload.user?.name ? { user: { name: payload.user.name } } : {})
        });
    }

    /**
     * Sign in with Apple in a browser: opens Apple's popup, then spends the
     * code it returns. Call it from a click handler, since browsers block a
     * popup that no gesture opened.
     *
     * `clientId` defaults to the Services ID the backend publishes in
     * `GET /auth/config` — but pass it when you can: fetching it first delays
     * the popup past the click, which Safari blocks. Call
     * `preloadAppleSignIn()` on mount for the same reason. `redirectUri`
     * defaults to this page's origin plus `/`; either way it must be a Return
     * URL registered on the Services ID.
     *
     * A closed popup rejects with a `CorabaseClientError` whose `code` is
     * `APPLE_SIGN_IN_CANCELLED` — an answer, not a failure.
     */
    async function signInWithApplePopup(options: { clientId?: string; redirectUri?: string } = {}) {
        const clientId = options.clientId ?? (await getAuthConfig()).providerClientIds?.apple;
        if (!clientId) {
            throw new CorabaseClientError(
                "Sign in with Apple needs a Services ID: set APPLE_CLIENT_ID on the backend, or pass clientId.",
                { code: "APPLE_SIGN_IN_UNAVAILABLE" }
            );
        }
        const authorization = await requestAppleAuthorization({ clientId, redirectUri: options.redirectUri });
        return signInWithApple(authorization);
    }

    async function signInWithFacebook(code: string, redirectUri: string) {
        return signInWithOAuth("facebook", { code,
redirectUri });
    }

    async function signInWithTwitter(code: string, redirectUri: string, codeVerifier: string) {
        return signInWithOAuth("twitter", { code,
redirectUri,
codeVerifier });
    }

    async function signInWithDiscord(code: string, redirectUri: string) {
        return signInWithOAuth("discord", { code,
redirectUri });
    }

    async function signInWithGitLab(code: string, redirectUri: string) {
        return signInWithOAuth("gitlab", { code,
redirectUri });
    }

    async function signInWithBitbucket(code: string, redirectUri: string) {
        return signInWithOAuth("bitbucket", { code,
redirectUri });
    }

    async function signInWithSlack(code: string, redirectUri: string) {
        return signInWithOAuth("slack", { code,
redirectUri });
    }

    async function signInWithSpotify(code: string, redirectUri: string) {
        return signInWithOAuth("spotify", { code,
redirectUri });
    }

    async function signOut() {
        // The sign-out takes effect when it is asked for, not when /logout
        // answers: a refresh landing in between must not be adopted.
        sessionEpoch++;
        const fetchFn = getFetch();
        try {
            if (authFlowMode === "cookie" || currentSession?.refreshToken) {
                await fetchFn(authUrl("/logout"), {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: refreshTokenBody(),
                    credentials: authFlowMode === "cookie" ? "include" : undefined
                } as RequestInit);
            }
        } catch (e) { /* ignore */ }
        endSession();
    }

    /**
     * Serialise refreshes across TABS, not just within one.
     *
     * The in-flight promise below covers callers inside a single JavaScript
     * context. It does nothing about the far more common case: two tabs of the
     * same app booting together, each firing its own /refresh with the same
     * cookie. The server tolerates that now (superseded tokens stay usable for
     * a grace window), but tolerating a stampede is not the same as avoiding
     * one, and every extra rotation is another chance to end up holding a
     * token whose response never arrived.
     *
     * Web Locks are best-effort on purpose. supabase-js shipped this and then
     * spent a year fielding deadlock reports — a lock held by a crashed or
     * frozen tab must never be able to wedge sign-in — so a lock we cannot
     * take within the timeout is simply not taken, and the refresh proceeds
     * unserialised, exactly as it did before.
     */
    const REFRESH_LOCK_NAME = "corabase-auth-refresh";
    const REFRESH_LOCK_TIMEOUT_MS = 5000;

    async function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
        const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
        if (!locks?.request) return fn();

        const controller = new AbortController();
        const giveUp = setTimeout(() => controller.abort(), REFRESH_LOCK_TIMEOUT_MS);
        try {
            return await locks.request(
                REFRESH_LOCK_NAME,
                { signal: controller.signal },
                async () => fn()
            ) as T;
        } catch (e) {
            // AbortError means only that we waited long enough for the lock.
            // Anything the callback itself threw has to keep propagating.
            if ((e as { name?: string })?.name !== "AbortError") throw e;
            return fn();
        } finally {
            clearTimeout(giveUp);
        }
    }

    function refreshSession(): Promise<CorabaseSession> {
        return startRefresh(false);
    }

    /**
     * The cookie-mode restore on load: a refresh that says it is only asking
     * whether a session exists (`{ "probe": true }`).
     *
     * The refresh token is an HttpOnly cookie this page cannot read, and a
     * session can begin without this client seeing it — an OAuth redirect, a
     * sign-in in another tab, a cookie a sibling app set on a shared
     * `cookieAuth.domain` — so the question is asked on every load. To a probe
     * that presents no cookie at all the server answers `204`, which this
     * client takes as "nobody is signed in" (`NOT_SIGNED_IN`), where a 401
     * would put a red "Failed to load resource" line in every new visitor's
     * console. A server that predates the probe ignores the field and answers
     * `401 NO_SESSION`, which means the same. A cookie that is presented and
     * refused is a 401 either way.
     */
    function probeSession(): Promise<CorabaseSession> {
        return startRefresh(true);
    }

    function startRefresh(probe: boolean): Promise<CorabaseSession> {
        // Share a single in-flight refresh across concurrent callers — of the
        // same session. One started for a session that has since ended answers
        // with nothing of use to the session that replaced it.
        if (inFlightRefresh && inFlightEpoch === sessionEpoch) return inFlightRefresh;
        const refresh = withRefreshLock(() => doRefreshSession(probe)).finally(() => {
            if (inFlightRefresh === refresh) inFlightRefresh = null;
        });
        inFlightRefresh = refresh;
        inFlightEpoch = sessionEpoch;
        return refresh;
    }

    /**
     * What a refresh answers when its session ended while it was in flight.
     *
     * The tokens it received belong to a session this client no longer holds,
     * so they are dropped, and so is any error it hit: a refusal of the old
     * session's token says nothing about the new one, and acting on it signed
     * out whoever had signed in since. The caller gets the session there is
     * now — or, if there is none, is told so.
     */
    function supersededRefresh(): CorabaseSession {
        if (currentSession) return currentSession;
        throw new CorabaseClientError(
            "The session was signed out while it was being refreshed.",
            { code: "NOT_SIGNED_IN" }
        );
    }

    /**
     * The session a sibling tab has persisted since this one last looked, when
     * it continues this one.
     *
     * Tabs of one app share `localStorage` but each holds its session in
     * memory, and a refresh rotates the refresh token. Once one tab has
     * refreshed, every other tab is holding a token the server has already
     * superseded: presented after the server's reuse window it is refused
     * with TOKEN_ALREADY_USED, again on every retry, until the tab gives up
     * and signs out. Its replacement was in storage all along.
     *
     * Only a session of the same user counts. A different user in storage
     * means another tab signed someone else in, and that is not this tab's
     * session to take over.
     */
    function siblingSession(): CorabaseSession | null {
        if (!persistSession || authFlowMode === "cookie" || !currentSession) return null;
        const persisted = loadStoredSession();
        if (!persisted?.accessToken || !persisted.refreshToken) return null;
        if (persisted.refreshToken === currentSession.refreshToken) return null;
        if (!persisted.user?.uid || persisted.user.uid !== currentSession.user?.uid) return null;
        return persisted;
    }

    /**
     * Take over a sibling's session. Its access token is used as it is while
     * it has time left — exactly as a session restored on load would be — and
     * otherwise this answers `null` and the caller refreshes, now with the
     * sibling's refresh token rather than the superseded one.
     */
    function adoptSibling(sibling: CorabaseSession): CorabaseSession | null {
        currentSession = sibling;
        if (sibling.expiresAt - REFRESH_BUFFER_MS <= Date.now()) return null;
        transport.setToken(sibling.accessToken);
        scheduleRefresh(sibling.expiresAt);
        emit("TOKEN_REFRESHED", sibling);
        return sibling;
    }

    async function doRefreshSession(probe: boolean): Promise<CorabaseSession> {
        const epoch = sessionEpoch;
        try {
            // Inside the refresh lock, so a sibling that held it has finished
            // and persisted what it received.
            const sibling = siblingSession();
            if (sibling) {
                const adopted = adoptSibling(sibling);
                if (adopted) return adopted;
            }
            try {
                return await requestRefresh(epoch, probe);
            } catch (err) {
                // Refused as already used: a sibling rotated it while this
                // request was on the wire (or without taking the lock).
                const late = epoch === sessionEpoch
                    && err instanceof CorabaseApiError
                    && err.code === "TOKEN_ALREADY_USED"
                    ? siblingSession()
                    : null;
                if (!late) throw err;
                return adoptSibling(late) ?? await requestRefresh(epoch, probe);
            }
        } catch (err) {
            if (epoch !== sessionEpoch) return supersededRefresh();
            throw err;
        }
    }

    async function requestRefresh(epoch: number, probe: boolean): Promise<CorabaseSession> {
        if (authFlowMode !== "cookie" && !currentSession?.refreshToken) {
            // A `CorabaseClientError`, not a bare `Error`: the SDK documents one
            // class a `catch` block has to check for, and this is raised before
            // any request is made, which is exactly what that class is.
            throw new CorabaseClientError(
                "No active session to refresh. Sign in first, or set `authFlowMode: \"cookie\"` " +
                "if the refresh token is held in an HttpOnly cookie.",
                { code: "NOT_SIGNED_IN" }
            );
        }
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/refresh"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: refreshTokenBody(probe),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (epoch !== sessionEpoch) return supersededRefresh();
        if (res.status === 204) {
            // The server's answer to a probe that presented no refresh token:
            // there is no session here to restore. See `probeSession`.
            throw new CorabaseClientError("Not signed in: this browser holds no session to restore.", { code: "NOT_SIGNED_IN" });
        }
        if (!res.ok) {
            const err = apiError(res.status, body, res.statusText);
            if (isMalformedRefreshError(err)) {
                // Said out loud, once per refusal, because nothing else will:
                // the session cannot be renewed, and every caller of a refresh
                // treats a non-auth failure as something to wait out.
                console.error(
                    `[corabase] POST ${authPath}/refresh was refused as malformed ` +
                    `(${res.status}${err.code ? ` ${err.code}` : ""}): ${err.message}. ` +
                    "The client and server disagree on the refresh request, so this session " +
                    "cannot be renewed and retrying will not help. Check that @corabase/client " +
                    "and @corabase/server are on compatible versions, and that `authFlowMode` " +
                    "matches the server's `cookieAuth`."
                );
            }
            throw err;
        }

        const accessToken = body.tokens.accessToken;
        transport.setToken(accessToken);

        // Resolve the user, in order of preference:
        //   1. the user returned by /refresh (modern backends include it),
        //   2. the user already in memory,
        //   3. a fetch of /me — required to restore a session from an httpOnly
        //      cookie alone (cold start in cookie mode), where there is no
        //      in-memory user and the backend didn't echo one.
        let user = currentSession?.user;
        if (body.user && typeof body.user.uid === "string") {
            user = mapRawUser(body.user as Record<string, unknown>);
        } else if (!user || !user.uid) {
            refreshOwnRequests++;
            try {
                user = await getUser();
            } catch { /* fall through to the empty stub below */ } finally {
                refreshOwnRequests--;
            }
            // Whoever ended the session meanwhile has already set the
            // transport's token; nothing of this refresh is kept.
            if (epoch !== sessionEpoch) return supersededRefresh();
        }

        const session: CorabaseSession = {
            accessToken,
            refreshToken: heldRefreshToken(body.tokens.refreshToken),
            expiresAt: body.tokens.accessTokenExpiresAt,
            user: user ?? EMPTY_USER
        };
        currentSession = session;
        saveSession(session);
        transport.setToken(session.accessToken);
        scheduleRefresh(session.expiresAt);
        emit("TOKEN_REFRESHED", session);
        return session;
    }

    async function getUser() {
        const data = await transport.request<{ user: User }>(authPath + "/me", { method: "GET" });
        return data.user;
    }

    /**
     * Resolve an email to a minimal public profile (`uid`, `displayName`,
     * `photoURL`) for invite-by-email flows. Returns `null` when no account
     * matches. Requires the backend to opt in via `auth.allowUserLookup`;
     * otherwise the endpoint is absent and this rejects.
     */
    async function findUserByEmail(email: string): Promise<PublicUserProfile | null> {
        const data = await transport.request<{ user: PublicUserProfile | null }>(authPath + "/find-user", {
            method: "POST",
            body: JSON.stringify({ email })
        });
        return data.user;
    }

    async function updateUser(updates: { displayName?: string, photoURL?: string }) {
        const data = await transport.request<{ user: User }>(authPath + "/me", {
            method: "PATCH",
            body: JSON.stringify(updates)
        });
        if (currentSession) {
            currentSession = { ...currentSession,
user: data.user };
            saveSession(currentSession);
            emit("USER_UPDATED", currentSession);
        }
        return data.user;
    }

    async function resetPasswordForEmail(email: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/forgot-password"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        return body as { success: boolean; message: string; };
    }

    async function resetPassword(token: string, password: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/reset-password"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token,
password })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        return body as { success: boolean; message: string; };
    }

    /**
     * Change the signed-in account's password. Every other session ends; this
     * one is replaced by the fresh session the server answers with, so the
     * client stays signed in.
     */
    async function changePassword(oldPassword: string, newPassword: string) {
        // Sent with this client's own fetch rather than the transport, so that
        // in cookie mode the new refresh cookie the answer sets is kept — so
        // the transport's refresh-on-401 is done here, before the call.
        if (currentSession && currentSession.expiresAt <= Date.now() + 10_000) {
            await refreshSession().catch(() => undefined);
        }
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/change-password"), {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...(currentSession?.accessToken ? { Authorization: `Bearer ${currentSession.accessToken}` } : {})
            },
            body: JSON.stringify({ oldPassword, newPassword }),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const result = body as { success: boolean; message: string; tokens?: AuthTokens; user?: Record<string, unknown> };
        // A server from before this release answers without a session, having
        // revoked this one: nothing to adopt, and the next call signs out.
        if (result.tokens && result.user) {
            handleAuthResponse({ tokens: result.tokens, user: result.user }, "TOKEN_REFRESHED");
        }
        return { success: result.success, message: result.message };
    }

    /**
     * Link an OAuth provider to the **currently signed-in** account.
     *
     * Use this when `signIn*` failed with `EMAIL_NOT_VERIFIED` — an account
     * with that email already exists under a different sign-in method — or to
     * attach a provider whose email differs from the account's.
     *
     * The payload is the same one the provider's sign-in method takes, e.g.
     * `linkProvider("google", { idToken })`.
     *
     * Unlike sign-in, this does not require the provider to have verified the
     * email, and the emails need not match: the active session already proves
     * account ownership.
     *
     * Throws `IDENTITY_ALREADY_LINKED` (409) if that provider identity is
     * attached to a different user. Succeeds idempotently (`alreadyLinked:
     * true`) if it is already attached to the current one.
     *
     * From an anonymous session the link makes the guest an account: the
     * account's session replaces the guest's and `USER_UPDATED` is emitted.
     */
    async function linkProvider(
        providerId: string,
        payload: Record<string, unknown>
    ) {
        const result = await transport.request<{
            success: boolean;
            provider: string;
            alreadyLinked: boolean;
            /**
             * The provider's profile picture, when it has one. Usually a signed
             * URL with an expiry, so copy the bytes rather than storing this.
             */
            photoURL?: string | null;
            tokens?: AuthTokens;
            user?: Record<string, unknown>;
        }>(
            authPath + "/link/" + providerId,
            {
                method: "POST",
                body: JSON.stringify(payload),
                headers: flowHeaders,
                // A guest's link answers with its new session's refresh cookie.
                credentials: authFlowMode === "cookie" ? "include" : undefined
            }
        );
        // A guest that links a provider becomes an account, and the server
        // answers with that account's session, as it does `linkAnonymous`.
        // It replaces the guest's: otherwise the client goes on as a guest,
        // its token carrying the guest claim RLS reads, until a refresh.
        if (result.tokens && result.user) {
            handleAuthResponse({ tokens: result.tokens, user: result.user }, "USER_UPDATED");
        }
        return result;
    }

    async function sendVerificationEmail() {
        return transport.request<{ success: boolean; message: string; }>(authPath + "/send-verification", {
            method: "POST"
        });
    }

    /**
     * Verify the address with the token from the link.
     *
     * The link proves the inbox, not who registered the address, so the
     * server keeps only what this call also proves: the current session (sent
     * when this client is signed in as that account) or `password`. An account
     * carrying a password or identity neither proves is refused with
     * `PROOF_REQUIRED` and the token is left unspent — ask for the password,
     * or pass `removeUnproven: true` to verify without it. With `password`,
     * the call also signs in.
     */
    async function verifyEmail(token: string, options?: { password?: string; removeUnproven?: boolean }) {
        const fetchFn = getFetch();
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (currentSession?.accessToken) headers.Authorization = `Bearer ${currentSession.accessToken}`;
        const res = await fetchFn(authUrl("/verify-email"), {
            method: "POST",
            headers,
            body: JSON.stringify({ token, ...options }),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const result = body as {
            success: boolean;
            message?: string;
            /** A password nobody proved was on the account, and is gone. */
            passwordRemoved: boolean;
            /** Providers whose identities were detached for not vouching for the address. */
            removedProviders: string[];
            tokens?: AuthTokens;
            user?: Record<string, unknown>;
        };
        const session = result.tokens && result.user
            ? handleAuthResponse({ tokens: result.tokens, user: result.user }, "SIGNED_IN")
            : null;
        return { success: result.success, passwordRemoved: result.passwordRemoved, removedProviders: result.removedProviders ?? [], session };
    }

    /**
     * Move the signed-in account to `newEmail`. The server mails a link to the
     * new address and a notice to the current one; nothing changes until the
     * link is followed and {@link confirmEmailChange} is called with its
     * token. A new request replaces the last.
     *
     * Rejects with `EMAIL_EXISTS` or `UNDELIVERABLE_ADDRESS` (409),
     * `EMAIL_UNCHANGED` (400), `AAL2_REQUIRED` when the account has a second
     * factor this session did not present, and `ANONYMOUS_USER` for a guest.
     */
    async function changeEmail(newEmail: string) {
        const data = await transport.request<{ success: boolean; pendingEmail: string; expiresAt: string }>(authPath + "/change-email", {
            method: "POST",
            body: JSON.stringify({ newEmail })
        });
        // The user this client holds says a change is waiting, as `/me` does.
        if (currentSession) {
            currentSession = { ...currentSession, user: { ...currentSession.user, pendingEmail: data.pendingEmail } };
            saveSession(currentSession);
            emit("USER_UPDATED", currentSession);
        }
        return { pendingEmail: data.pendingEmail, expiresAt: data.expiresAt };
    }

    /**
     * Follow an address-change link: the token from
     * `<frontend>/confirm-email-change?token=…`. Needs no session — the link
     * proves the new inbox — and when this client is signed in as the account
     * it moved, its user is updated and `USER_UPDATED` is emitted.
     *
     * `removedProviders` names the sign-in providers detached because they
     * vouched for the old address. Rejects with `INVALID_TOKEN` for a spent,
     * replaced or expired link and `EMAIL_EXISTS` when the address was taken
     * while the link waited.
     */
    async function confirmEmailChange(token: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/confirm-email-change"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const result = body as { user: { uid: string; email: string }; removedProviders?: string[] };
        if (currentSession && currentSession.user.uid === result.user.uid) {
            currentSession = {
                ...currentSession,
                user: { ...currentSession.user, email: result.user.email, emailVerified: true, pendingEmail: null }
            };
            saveSession(currentSession);
            emit("USER_UPDATED", currentSession);
        }
        return { uid: result.user.uid, email: result.user.email, removedProviders: result.removedProviders ?? [] };
    }

    async function sendMagicLink(email: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/magic-link"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        return body as { success: boolean; message: string; };
    }

    async function verifyMagicLink(token: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/magic-link/verify"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token }),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const session = handleAuthResponse(body, "SIGNED_IN");
        return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
    }

    /**
     * Sign in with a token the platform hosting the backend minted for a
     * project's owner (`POST /auth/platform-signin`). The admin panel reads it
     * from its address, where the platform's console put it; see
     * `@corabase/app`'s `platform-signin.ts`.
     */
    async function signInWithPlatformToken(token: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/platform-signin"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token }),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const session = handleAuthResponse(body, "SIGNED_IN");
        return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
    }

    /**
     * Ask for a six-digit sign-in code by email.
     *
     * Answers the same thing whether or not the address has an account — do not
     * use the result to tell a person whether they are registered, because it
     * does not know.
     */
    async function sendEmailOtp(email: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/otp"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        return body as { success: boolean; message: string; expiresInSeconds: number };
    }

    /**
     * Trade a code for a session.
     *
     * The address is sent with the code because the code is only valid for it:
     * that is what keeps a six-digit guess a guess against one account rather
     * than against every account at once.
     */
    async function verifyEmailOtp(email: string, code: string) {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/otp/verify"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, code }),
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const session = handleAuthResponse(body, "SIGNED_IN");
        return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
    }

    /**
     * Start a device sign-in: the way something without a browser of its own —
     * a terminal — signs in through one (RFC 8628's device authorization
     * grant). Show the person `verificationUriComplete` and `userCode`, then
     * call {@link pollDeviceLogin} every `interval` seconds until it is
     * decided. Refused unless the backend has `auth.deviceLogin` on; its
     * `/auth/config` says `deviceLogin: true` when it does.
     *
     * @param options.clientName What the approval page calls this device.
     */
    async function startDeviceLogin(options?: { clientName?: string }): Promise<DeviceLoginStart> {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/device"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ clientName: options?.clientName })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        return body as DeviceLoginStart;
    }

    /**
     * Ask once whether a device sign-in has been decided. When it has been
     * approved, this client is signed in — the session is stored like any other
     * sign-in's is — and the answer carries it. Any other answer is what to do
     * next: wait `interval` seconds and ask again (`pending`, `slow_down`),
     * or stop (`denied`, `expired`).
     *
     * Rejects for anything else: a network failure, a rate limit, a device
     * code that has already been used.
     */
    async function pollDeviceLogin(deviceCode: string): Promise<DeviceLoginPoll> {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/device/token"), {
            method: "POST",
            // The session comes back in the body whatever the backend's cookie
            // mode: a device has no cookie jar to hold one.
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ deviceCode })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            const error = apiError(res.status, body, res.statusText);
            const details = error.details;
            const interval = typeof details === "object" && details !== null && "interval" in details && typeof details.interval === "number"
                ? details.interval
                : undefined;
            if (error.code === "authorization_pending") return { status: "pending", interval: interval ?? 5 };
            if (error.code === "slow_down") return { status: "slow_down", interval: interval ?? 10 };
            if (error.code === "access_denied") return { status: "denied" };
            if (error.code === "expired_token") return { status: "expired" };
            throw error;
        }
        const session = handleAuthResponse(body, "SIGNED_IN");
        return { status: "approved", user: session.user, accessToken: session.accessToken, refreshToken: session.refreshToken };
    }

    /**
     * What a device sign-in is, for the page that approves it: the code, what
     * the device calls itself and where it asked from. Needs this client to
     * be signed in. Rejects with `DEVICE_LOGIN_NOT_FOUND` (404) for a code no
     * sign-in has.
     */
    async function describeDeviceLogin(userCode: string): Promise<DeviceLoginRequest> {
        return transport.request<DeviceLoginRequest>(`${authPath}/device/${encodeURIComponent(userCode)}`, { method: "GET" });
    }

    /**
     * Approve a device sign-in as the signed-in account: the device's next
     * poll gets a session for it. Rejects with `DEVICE_LOGIN_EXPIRED` (410),
     * `DEVICE_LOGIN_DECIDED` (409), or `AAL2_REQUIRED` (403) when the account
     * has two-factor authentication on and this session did not use it.
     */
    async function approveDeviceLogin(userCode: string): Promise<void> {
        await transport.request(`${authPath}/device/approve`, { method: "POST", body: JSON.stringify({ userCode }) });
    }

    /** Deny a device sign-in: its next poll is told so, and it gets nothing. */
    async function denyDeviceLogin(userCode: string): Promise<void> {
        await transport.request(`${authPath}/device/deny`, { method: "POST", body: JSON.stringify({ userCode }) });
    }

    /**
     * Sign in without credentials, as a throwaway account.
     *
     * The account is real — it has an id, roles and a session, so row-level
     * security scopes its data exactly as it would a signed-up user's. What it
     * does not have is a way back: nobody can sign in *as* it a second time, so
     * everything it owns is lost when the session is. `linkAnonymous` is how it
     * stops being throwaway.
     *
     * Refused with `ANONYMOUS_AUTH_DISABLED` unless the backend has it on.
     */
    async function signInAnonymously() {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/anonymous"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        const session = handleAuthResponse(body, "SIGNED_IN");
        return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
    }

    /**
     * Put an email and password on the anonymous account this client holds.
     *
     * The user keeps their id, so everything they created while anonymous stays
     * theirs — which is the point: the alternative is asking a visitor to sign
     * up before they have any reason to.
     *
     * Requires a live anonymous session. `NOT_ANONYMOUS` (400) if the session
     * belongs to an ordinary account, `EMAIL_EXISTS` (409) if the address is
     * taken.
     */
    async function linkAnonymous(email: string, password: string) {
        const body = await transport.request<{ tokens: AuthTokens; user: Record<string, unknown> }>(
            authPath + "/anonymous/link",
            {
                method: "POST",
                body: JSON.stringify({ email, password }),
                headers: flowHeaders,
                // The answer sets the account's refresh cookie in cookie mode.
                credentials: authFlowMode === "cookie" ? "include" : undefined
            }
        );
        const session = handleAuthResponse(body, "USER_UPDATED");
        return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
    }

    /**
     * Multi-factor authentication: TOTP factors, and the challenge that raises
     * a session to `aal2`.
     *
     * The backend has served all six of these since MFA landed; the SDK exposed
     * none of them, so every app that wanted MFA hand-wrote `fetch` calls
     * against `/auth/mfa/*` — including the auth header and the cookie flag,
     * which is exactly what a client is for.
     */
    const mfa = {
        /**
         * Start enrolling a TOTP factor.
         *
         * Returns the secret and an `otpauth://` URI to render as a QR code,
         * plus — with the account's first factor — ten single-use recovery
         * codes. **Show the recovery codes once and never again**: only their
         * hashes are stored. Adding another factor keeps the codes the account
         * has, and `recoveryCodes` is then `null`; `regenerateRecoveryCodes()`
         * replaces them.
         *
         * The factor is not usable until `verify` confirms the user's
         * authenticator produced a correct code from it.
         */
        async enroll(options?: { friendlyName?: string; issuer?: string }) {
            return transport.request<{
                factor: { id: string; factorType: string; friendlyName?: string };
                totp: { secret: string; uri: string; qrUri: string };
                recoveryCodes: string[] | null;
            }>(authPath + "/mfa/enroll", {
                method: "POST",
                body: JSON.stringify(options ?? {})
            });
        },

        /** Confirm an enrolment with a code from the authenticator app. */
        async verify(factorId: string, code: string) {
            return transport.request<{ success: boolean; factor: { id: string; verified: boolean } }>(
                authPath + "/mfa/verify",
                { method: "POST", body: JSON.stringify({ factorId, code }) }
            );
        },

        /** The factors on this account, verified or not. */
        async listFactors() {
            const data = await transport.request<{
                factors: { id: string; factorType: string; friendlyName?: string; verified: boolean; createdAt: string }[];
            }>(authPath + "/mfa/factors", { method: "GET" });
            return data.factors;
        },

        /**
         * Replace the account's recovery codes with ten new ones, shown once.
         * Needs an `aal2` session. Adding a second factor keeps the codes the
         * account already has; this is how to get new ones.
         */
        async regenerateRecoveryCodes() {
            return transport.request<{ recoveryCodes: string[] }>(authPath + "/mfa/recovery-codes", { method: "POST" });
        },

        /**
         * Remove a factor. Once the account has a verified factor this
         * requires an `aal2` session — one that has already answered a
         * challenge — so a stolen `aal1` token cannot turn MFA off. An
         * unfinished first enrolment can be removed from any session.
         */
        async unenroll(factorId: string) {
            return transport.request<{ success: boolean; message: string }>(
                authPath + "/mfa/unenroll",
                { method: "DELETE", body: JSON.stringify({ factorId }) }
            );
        },

        /**
         * Open a challenge against a verified factor. Expires in five minutes.
         *
         * Pass `mfaToken` to finish a sign-in that was refused with
         * `MFA_REQUIRED`: it is the `details.mfaToken` of that refusal, and the
         * challenge is opened with it as this one request's credential. Without
         * it, the challenge steps up the session this client already holds.
         */
        async challenge(factorId: string, options?: MfaPendingOptions) {
            type Challenge = { challengeId: string; factorId: string; expiresAt: string };
            const payload = JSON.stringify({ factorId });
            if (options?.mfaToken) {
                return withPendingToken<Challenge>("/mfa/challenge", payload, options.mfaToken);
            }
            return transport.request<Challenge>(authPath + "/mfa/challenge", { method: "POST", body: payload });
        },

        /**
         * Answer a challenge with a TOTP code or a recovery code.
         *
         * This is where an MFA-enrolled account's real session is minted, at
         * `aal2` — so this client adopts the returned tokens and announces
         * `SIGNED_IN`, exactly like any other sign-in. Pass the same
         * `mfaToken` the challenge was opened with when finishing a sign-in.
         */
        async verifyChallenge(challengeId: string, code: string, options?: MfaPendingOptions) {
            type Minted = { tokens: AuthTokens; user: Record<string, unknown> };
            const payload = JSON.stringify({ challengeId, code });
            const body = options?.mfaToken
                ? await withPendingToken<Minted>("/mfa/challenge/verify", payload, options.mfaToken)
                : await transport.request<Minted>(authPath + "/mfa/challenge/verify", {
                    method: "POST",
                    body: payload,
                    headers: flowHeaders,
                    // The aal2 session's refresh cookie comes with the answer.
                    credentials: authFlowMode === "cookie" ? "include" : undefined
                });
            const session = handleAuthResponse(body, "SIGNED_IN");
            return { user: session.user,
accessToken: session.accessToken,
refreshToken: session.refreshToken };
        }
    };

    /**
     * POST to a challenge route with a sign-in's pending token as the credential.
     *
     * Straight to `fetch`, like the sign-in routes, and never through the
     * transport: the token is a credential for these two requests only. Set on
     * the transport it would go out on every request the app made while the
     * code step was open — and stay there if the step were abandoned. It would
     * also displace a session the client already holds, and a refused code
     * (401 `INVALID_CODE`) would be taken for an expired session and refreshed
     * and re-sent, spending a second of the challenge's attempts on it.
     */
    async function withPendingToken<T>(endpoint: string, payload: string, mfaToken: string): Promise<T> {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl(endpoint), {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${mfaToken}`
            },
            body: payload,
            // The verify route sets the refresh cookie in cookie mode.
            credentials: authFlowMode === "cookie" ? "include" : undefined
        } as RequestInit);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        return body as T;
    }

    async function getSessions(): Promise<DeviceSession[]> {
        const data = await transport.request<{ sessions: DeviceSession[] }>(authPath + "/sessions", { method: "GET" });
        return data.sessions;
    }

    async function revokeSession(sessionId: string) {
        return transport.request<{ success: boolean }>(authPath + "/sessions/" + encodeURIComponent(sessionId), {
            method: "DELETE"
        });
    }

    async function revokeAllSessions() {
        const result = await transport.request<{ success: boolean }>(authPath + "/sessions", {
            method: "DELETE"
        });
        endSession();
        return result;
    }

    async function getAuthConfig() {
        const fetchFn = getFetch();
        const res = await fetchFn(authUrl("/config"), {
            method: "GET",
            headers: { "Content-Type": "application/json" }
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throwApiError(res.status, body, res.statusText);
        return body as AuthConfig;
    }

    /**
     * The session as it is now, or `null`.
     *
     * A snapshot: every renewal of the access token (about hourly) replaces
     * the session with a new object, so one kept from an earlier call carries
     * a token the server refuses once it expires. Read it when you need it.
     * For a token to send, use {@link getAccessToken}.
     */
    function getSession() {
        return currentSession;
    }

    /**
     * The access token to put on a request of your own — a route outside
     * Corabase, a header for an upload — renewed first when it has expired or
     * is about to. `null` when no one is signed in.
     *
     * Ask for it for each request rather than keeping it: every renewal
     * replaces it. A Corabase function needs none of this, since
     * `functions.invoke` renews before sending and retries once on a 401.
     *
     * Waits for the session restored on load, and calls made together share
     * one renewal. A renewal the server refuses ends the session, as a refused
     * request does, and answers `null`. One that cannot reach the server
     * answers the token held, for the server to judge.
     */
    async function getAccessToken(): Promise<string | null> {
        await isInitialized;
        const session = currentSession;
        if (!session) return null;
        if (!needsFreshToken(session)) return session.accessToken;
        const epoch = sessionEpoch;
        try {
            const fresh = await refreshSession();
            return epoch === sessionEpoch ? fresh.accessToken : currentSession?.accessToken ?? null;
        } catch (err) {
            // Signed out, or someone else signed in, while it ran: answer for
            // the session there is now.
            if (epoch !== sessionEpoch) return currentSession?.accessToken ?? null;
            if (isFatalRefreshError(err)) {
                abandonSessionLocally();
                return null;
            }
            return session.accessToken;
        }
    }

    function onAuthStateChange(callback: (event: AuthChangeEvent, session: CorabaseSession | null) => void) {
        listeners.add(callback);
        return () => listeners.delete(callback);
    }

    if (persistSession) {
        const stored = loadStoredSession();
        if (stored && stored.accessToken) {
            if (stored.expiresAt > Date.now()) {
                currentSession = stored;
                transport.setToken(stored.accessToken);
                scheduleRefresh(stored.expiresAt);
                settleRestore("restored");
            } else if (authFlowMode === "cookie" || stored.refreshToken) {
                currentSession = stored;
                const epoch = sessionEpoch;
                refreshSession().then(() => {
                    settleRestore("restored");
                }).catch((err: unknown) => {
                    let outcome: Exclude<SessionRestoreOutcome, "pending"> = isFatalRefreshError(err) || isMalformedRefreshError(err)
                        ? "refused"
                        : "unreachable";
                    if (epoch === sessionEpoch && currentSession) {
                        if (isFatalRefreshError(err)) {
                            // The refresh token itself was refused: there is no
                            // session to restore.
                            if (storageHoldsCurrentSession()) clearStoredSession();
                            currentSession = null;
                            transport.setToken(null);
                        } else {
                            // Offline, or the backend restarting. The refresh
                            // token was never refused, only not delivered, and
                            // deleting it here signed out every app opened
                            // without a connection — while a running app, on
                            // the very same error, keeps its session. Keep it
                            // here too, and try again on the backoff schedule.
                            // A refusal as malformed is neither: it is not
                            // retried, since it would be refused again.
                            transport.setToken(currentSession.accessToken);
                            if (autoRefresh && !isMalformedRefreshError(err)) scheduleRetry(0);
                        }
                    } else {
                        // Signed out, or someone else signed in, while it was
                        // in flight: whatever this refresh hit is not about
                        // the session there is now.
                        outcome = currentSession ? "restored" : "none";
                    }
                    settleRestore(outcome);
                });
            } else {
                settleRestore("none");
            }
        } else if (authFlowMode === "cookie") {
            // Ask the server whether the httpOnly cookie holds a session.
            const restore = probeSession().then(() => {
                settleRestore("restored");
            }).catch((err: unknown) => {
                // "Not signed in" is the usual answer — no cookie (a 204, or a
                // 401 from a server that predates the probe), or a refused
                // one — and means there is nothing to restore. Only a failure
                // to reach the server leaves the question open.
                const answered = isFatalRefreshError(err) || isMalformedRefreshError(err)
                    || (err instanceof CorabaseClientError && err.code === "NOT_SIGNED_IN");
                settleRestore(answered
                    ? (currentSession ? "restored" : "none")
                    : (currentSession ? "restored" : "unreachable"));
            }).finally(() => {
                if (cookieRestore === restore) cookieRestore = null;
            });
            cookieRestore = restore;
        } else {
            settleRestore("none");
        }
    } else {
        settleRestore("none");
    }

    return {
        signInWithEmail,
        signUp,
        signInWithGoogle,
        signInWithLinkedin,
        signInWithOAuth,
        signInWithGitHub,
        signInWithMicrosoft,
        signInWithApple,
        signInWithApplePopup,
        signInWithFacebook,
        signInWithTwitter,
        signInWithDiscord,
        signInWithGitLab,
        signInWithBitbucket,
        signInWithSlack,
        signInWithSpotify,
        signInAnonymously,
        linkAnonymous,
        mfa,
        signOut,
        stopAutoRefresh,
        refreshSession,
        handleUnauthorized,
        getUser,
        findUserByEmail,
        updateUser,
        resetPasswordForEmail,
        resetPassword,
        changePassword,
        linkProvider,
        sendVerificationEmail,
        verifyEmail,
        changeEmail,
        confirmEmailChange,
        sendMagicLink,
        verifyMagicLink,
        signInWithPlatformToken,
        sendEmailOtp,
        verifyEmailOtp,
        startDeviceLogin,
        pollDeviceLogin,
        describeDeviceLogin,
        approveDeviceLogin,
        denyDeviceLogin,
        getSessions,
        revokeSession,
        revokeAllSessions,
        getAuthConfig,
        getSession,
        getAccessToken,
        onAuthStateChange,
        // A client that does not persist sessions restores none on load — not
        // from storage, and in cookie mode not from the cookie either (see the
        // restore above) — so "no session in memory" is the final answer
        // rather than a reason to ask the server. See the docblock on
        // `AuthClient.canRestoreSession`.
        canRestoreSession: () => persistSession,
        isInitialized: () => isInitialized,
        /**
         * How restoring the session on load ended — see
         * {@link SessionRestoreOutcome}. `"unreachable"` with no session is
         * the one case where "signed out" is not known to be true: the
         * device could not ask.
         */
        restoreOutcome: (): SessionRestoreOutcome => restoreOutcome
    };
}

/**
 * How restoring the session on load ended — `auth.restoreOutcome()`.
 *
 * - `"pending"`: still restoring (`isInitialized()` has not settled).
 * - `"restored"`: a session was restored, from storage or from the server.
 * - `"none"`: there was nothing to restore.
 * - `"refused"`: there was a session to restore, and the server refused it.
 * - `"unreachable"`: the server could not be reached (or answered 5xx), so the
 *   session was neither confirmed nor refused. With a stored session the
 *   client keeps it and retries; in cookie mode, where nothing is stored on the
 *   device, it has no session until a later refresh or sign-in succeeds.
 */
export type SessionRestoreOutcome = "pending" | "restored" | "none" | "refused" | "unreachable";

export interface CookieStorageOptions {
    path?: string;
    domain?: string;
    secure?: boolean;
    sameSite?: "Lax" | "Strict" | "None";
    maxAge?: number;
}

export function createCookieStorage(options: CookieStorageOptions = {}): AuthStorage {
    const defaultOptions = {
        path: "/",
        sameSite: "Lax" as const,
        ...options
    };

    return {
        getItem(key: string): string | null {
            if (typeof document === "undefined") return null;
            const nameEQ = encodeURIComponent(key) + "=";
            const ca = document.cookie.split(";");
            for (let i = 0; i < ca.length; i++) {
                let c = ca[i];
                while (c.charAt(0) === " ") c = c.substring(1, c.length);
                if (c.indexOf(nameEQ) === 0) {
                    return decodeURIComponent(c.substring(nameEQ.length, c.length));
                }
            }
            return null;
        },
        setItem(key: string, value: string): void {
            if (typeof document === "undefined") return;
            let cookieStr = `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;

            if (defaultOptions.path) {
                cookieStr += `; path=${defaultOptions.path}`;
            }
            if (defaultOptions.domain) {
                cookieStr += `; domain=${defaultOptions.domain}`;
            }
            if (defaultOptions.maxAge !== undefined) {
                cookieStr += `; max-age=${defaultOptions.maxAge}`;
            } else {
                cookieStr += `; max-age=${365 * 24 * 60 * 60}`;
            }
            if (defaultOptions.secure) {
                cookieStr += "; secure";
            }
            if (defaultOptions.sameSite) {
                cookieStr += `; samesite=${defaultOptions.sameSite}`;
            }

            document.cookie = cookieStr;
        },
        removeItem(key: string): void {
            if (typeof document === "undefined") return;
            let cookieStr = `${encodeURIComponent(key)}=; path=${defaultOptions.path || "/"}; max-age=-1`;
            if (defaultOptions.domain) {
                cookieStr += `; domain=${defaultOptions.domain}`;
            }
            document.cookie = cookieStr;
        }
    };
}
