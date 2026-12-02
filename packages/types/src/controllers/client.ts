import type { ImportedPasswordHashAlgorithm, ImportUserInput, ImportUsersResult, User } from "../users";
import type { ResourceRef } from "../types/resources";
import type { CorabaseSdkData } from "./data";
import type { EmailService } from "./email";
import type { PushService } from "./push";
import type { StorageSource } from "./storage";
import type { CallerSqlOptions } from "./data_driver";
import type { CronJobStatus, CronJobLogEntry, CronJobListing, CronJobStarted } from "../types/cron";
import type { BackupDownloadLink, BackupListing } from "../types/backup";
import type { ApiKeysAPI, PersonalKeysAPI } from "../types/api_keys";
import type { RoleSummary } from "../types/scopes";
import type { StorageSourceDefinition } from "../types/storage_source";
import type { RegisteredDatabase } from "../types/register";
import type { AccessSimulation } from "../types/auth_adapter";
import type { TableDescriptor } from "../schema/descriptor";


/**
 * Event type for authentication state changes
 */
export type AuthChangeEvent = "SIGNED_IN" | "SIGNED_OUT" | "TOKEN_REFRESHED" | "USER_UPDATED";

/**
 * Standard session interface representing an authenticated state.
 *
 * There is exactly one canonical definition of this type (here in
 * `@corabase/types`). The `@corabase/client` package re-exports it.
 */
export interface CorabaseSession {
    accessToken: string;
    /**
     * `""` under `authFlowMode: "cookie"`: the refresh token is in an HttpOnly
     * cookie that no script can read, so the session does not hold it.
     */
    refreshToken: string;
    expiresAt: number;
    user: User;
}

/**
 * Access and refresh token pair returned by authentication endpoints.
 *
 * Replaces the former `CorabaseTokens` (client) and `AuthTokens` (auth) types,
 * which had identical shapes.
 *
 * @group Auth
 */
export interface AuthTokens {
    accessToken: string;
    refreshToken: string;
    /** Unix timestamp (ms) when the access token expires. */
    accessTokenExpiresAt: number;
}

/**
 * A device-level session entry as returned by `GET /auth/sessions`.
 *
 * Represents one refresh-token / device pair. Not to be confused with
 * {@link CorabaseSession}, which is the client-side representation of the
 * *current* authenticated state (user + tokens).
 *
 * @group Auth
 */
export interface DeviceSession {
    id: string;
    userAgent?: string;
    ipAddress?: string;
    createdAt: string;
    isCurrentSession?: boolean;
}

/**
 * Unified Authentication Client Interface
 * Pure functional SDK interface, decoupled from UI and React hooks
 */
export interface AuthClient {
    /**
     * Get the current user from the server or cache
     */
    getUser(): Promise<User | null>;

    /**
     * The session as it is now, or `null`.
     *
     * A snapshot: renewing the access token (about hourly) replaces the
     * session with a new object, so one kept from an earlier call carries a
     * token the server refuses once it expires. Read it when you need it, and
     * use {@link getAccessToken} for a token to send.
     */
    getSession(): CorabaseSession | null;

    /**
     * The access token to send on a request of your own, renewed first when
     * it has expired or is about to; `null` when no one is signed in.
     *
     * Optional so that alternative {@link AuthClient} implementations need not
     * supply it.
     */
    getAccessToken?: () => Promise<string | null>;

    /**
     * Get the current user's active sessions
     */
    getSessions?: () => Promise<DeviceSession[]>;
    revokeSession?: (sessionId: string) => Promise<{ success: boolean }>;
    revokeAllSessions?: () => Promise<{ success: boolean }>;

    /**
     * Sign out the current user and clear local session
     */
    signOut(): Promise<void>;

    /**
     * Subscribe to authentication state changes
     */
    onAuthStateChange(callback: (event: AuthChangeEvent, session: CorabaseSession | null) => void): () => void;

    /**
     * Manually refresh the session token
     */
    refreshSession(): Promise<CorabaseSession>;

    /**
     * Whether a session could exist that this client has not loaded yet.
     *
     * `false` means the only way this client can hold a session is an explicit
     * sign-in during this page's lifetime: it does not persist sessions
     * (`persistSession: false`), so it restores none on load, from storage or,
     * in cookie mode, from the httpOnly auth cookie. A caller that would otherwise probe the server
     * — `getUser()` on mount, say — can skip it, because the answer is already
     * known and the request can only ever fail.
     *
     * Optional so that alternative {@link AuthClient} implementations need not
     * supply it; treat a missing implementation as "unknown, go ahead and ask".
     */
    canRestoreSession?: () => boolean;

    /**
     * Resolves once the client has finished restoring a session on its own —
     * from storage, or by a silent refresh on boot.
     *
     * Until then {@link getSession} is provisional: a stored session whose
     * access token has expired is held while its refresh runs, and dropped
     * when that refresh is rejected. A caller that renders from the session
     * waits for this and reads it again.
     *
     * Optional so that alternative {@link AuthClient} implementations need not
     * supply it; without it the first `getSession()` is taken as final.
     */
    isInitialized?: () => Promise<void>;
}

// ─── Admin API ───────────────────────────────────────────────────────────────

/**
 * User record as returned by the Admin API (`GET /admin/users`, etc.).
 *
 * This is a dedicated DTO for admin operations and differs from {@link User}:
 * - `roles` is required (always an array), vs optional on `User`
 * - Includes audit timestamps (`createdAt`, `updatedAt`) as ISO strings
 * - `email` is non-nullable (admin users always have an email)
 *
 * @see User — the canonical client-facing user type
 * @group Admin
 */
export interface AdminUser {
    uid: string;
    email: string;
    displayName: string | null;
    photoURL: string | null;
    /**
     * The provider used to authenticate the user (e.g. `"password"`,
     * `"google"`). Named to match the canonical {@link User.providerId}.
     */
    providerId: string;
    roles: string[];
    /**
     * Switched off by an administrator (`PUT /admin/users/:uid { disabled }`):
     * it signs in nowhere and the tokens it holds are refused.
     */
    disabled?: boolean;
    /**
     * The roles in {@link roles} that the platform hosting this backend granted
     * — on Corabase Cloud, `admin` given by the console's "Open admin panel" —
     * and takes back when it removes the person's access. Absent when none
     * did; a role granted by hand in the app is never listed.
     */
    platformRoles?: string[];
    metadata?: Record<string, any>;
    createdAt: string;
    updatedAt: string;
}

/**
 * A user as the user picker sees one (`GET /admin/users/pick`): who the person
 * is, and nothing about their account — no roles, no status, no timestamps.
 *
 * @group Admin
 */
export interface PickedUser {
    uid: string;
    email: string;
    displayName: string | null;
    photoURL: string | null;
}

/**
 * A guest as `GET /admin/guests` lists one: a row anonymous sign-in made, that
 * has not become an account.
 *
 * @group Admin
 */
export interface AdminGuest {
    uid: string;
    createdAt: string;
    /**
     * The last time this guest's session was issued or refreshed: `createdAt`
     * for one that has no refresh token left.
     */
    lastSeenAt: string;
}

/**
 * One batch of `DELETE /admin/guests`. Repeat the call while `remaining` is not
 * 0, passing how many have been skipped so far as `offset`.
 *
 * @group Admin
 */
export interface DeleteGuestsResult {
    deleted: number;
    /** The guests left in place, and why: a `beforeUserDelete` veto, a row of the project's own that requires them. */
    skipped: Array<{ uid: string; code: string; message: string }>;
    /** How many matching guests this batch did not reach. */
    remaining: number;
}

/**
 * Client-side Admin API interface.
 * Provides user management operations.
 * @group Admin
 */
export interface AdminAPI {
    listUsers(): Promise<{ users: AdminUser[] }>;
    listUsersPaginated(options?: {
        search?: string;
        limit?: number;
        offset?: number;
        orderBy?: string;
        orderDir?: "asc" | "desc";
    }): Promise<{ users: AdminUser[]; total: number; limit: number; offset: number }>;
    getUser(uid: string): Promise<{ user: AdminUser }>;
    createUser(data: { email: string; displayName?: string; password?: string; roles?: string[]; metadata?: Record<string, any> }): Promise<{ user: AdminUser; temporaryPassword?: string; invitationSent?: boolean; emailDeliveryFailed?: boolean }>;
    /**
     * Accounts from another system, keeping their ids; no email. No password
     * either, unless each carries the other system's hash as `passwordHash`
     * and `passwordHashAlgorithm` names its format (`"bcrypt"`). An id or
     * email already taken is `skipped`, never updated. At most
     * `MAX_USERS_PER_IMPORT` (100) per call.
     */
    importUsers(users: ImportUserInput[], options?: { dryRun?: boolean; passwordHashAlgorithm?: ImportedPasswordHashAlgorithm }): Promise<ImportUsersResult>;
    updateUser(uid: string, data: { email?: string; displayName?: string; password?: string; roles?: string[]; metadata?: Record<string, any> }): Promise<{ user: AdminUser }>;
    deleteUser(uid: string): Promise<{ success: boolean }>;
    resetPassword(uid: string, options?: { password?: string }): Promise<{ user: AdminUser; temporaryPassword?: string; invitationSent?: boolean; emailDeliveryFailed?: boolean }>;
    /** The built-in `admin` role and the app's declared roles, with the scopes each holds. */
    listRoles(): Promise<{ roles: RoleSummary[] }>;
    bootstrap(): Promise<{ success: boolean; message: string; user: { uid: string; roles: string[] } }>;
}

// ─── Cron API ────────────────────────────────────────────────────────────────

/**
 * Client-side Cron job management interface.
 * @group Cron
 */
export interface CronAPI {
    /** The registered jobs, and the cron files and jobs that did not become one. */
    listJobs(): Promise<CronJobListing>;
    getJob(jobId: string): Promise<{ job: CronJobStatus }>;
    /**
     * Run a job now and wait for it to finish. A proxy in front of the server
     * may cut a long run's answer short while the run carries on; pass
     * `{ async: true }` for those.
     */
    triggerJob(jobId: string, options?: { async?: false }): Promise<{ log: CronJobLogEntry; job: CronJobStatus }>;
    /**
     * Start a job now and answer as soon as it has started. Read its outcome
     * from {@link CronAPI.getJobLogs}: the entry with `manual: true` and the
     * returned `startedAt`.
     */
    triggerJob(jobId: string, options: { async: true }): Promise<CronJobStarted>;
    getJobLogs(jobId: string, options?: { limit?: number }): Promise<{ logs: CronJobLogEntry[] }>;
    toggleJob(jobId: string, enabled: boolean): Promise<{ job: CronJobStatus }>;
}

// ─── Schema API ──────────────────────────────────────────────────────────────

/**
 * Options of {@link SchemaAPI.tables}.
 * @group Schema
 */
export interface SchemaTablesOptions {
    /** Abandons the request. */
    signal?: AbortSignal;
}

/**
 * The backend's tables, as `GET /api/schema/tables` serves them to the caller.
 * @group Schema
 */
export interface SchemaAPI {
    /**
     * Every table the signed-in caller may see, redacted for them: what the
     * admin panel renders with no frontend configuration.
     *
     * Asked again, the request carries the `ETag` of the last answer in
     * `If-None-Match`, and a `304` hands back the tables that answer held.
     *
     * Rejects with a `CorabaseApiError`: status `401` when nobody is signed in;
     * code `SCHEMA_UNAVAILABLE` (status `404`) when the backend serves no
     * tables — auth is not configured there, or it predates the route.
     */
    tables(options?: SchemaTablesOptions): Promise<TableDescriptor[]>;
}

// ─── Backups API ─────────────────────────────────────────────────────────────

/**
 * Client-side database-backup management interface.
 * @group Backups
 */
export interface BackupsAPI {
    /**
     * List available backups at the configured destination, newest first, and
     * the scheduled backup job's last run.
     */
    list(): Promise<BackupListing>;
    /**
     * Save a backup in the browser: the browser is sent to a
     * {@link downloadUrl} link and streams the dump to disk; the page never
     * holds it. Browser only — elsewhere use {@link stream} or {@link downloadUrl}.
     */
    download(key: string): Promise<void>;
    /** A link to one backup's bytes, good for 60 seconds, that needs no `Authorization` header. */
    downloadUrl(key: string): Promise<BackupDownloadLink>;
    /** A backup's bytes as a stream, read as consumed — to write one to a file outside a browser. */
    stream(key: string): Promise<{ stream: ReadableStream<Uint8Array>; size?: number; name: string }>;
}

// ─── Functions API ───────────────────────────────────────────────────────────

/**
 * Options for invoking a custom backend function.
 * @group Functions
 */
export interface FunctionInvokeOptions {
    /** HTTP method — defaults to `"POST"`. */
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    /** Sub-path appended after the function name. */
    path?: string;
    /** Extra headers merged into the request. */
    headers?: Record<string, string>;
    /**
     * How to read the function's answer — defaults to `"json"`.
     *
     * A function is a Hono route, so it may answer `c.text(csv)` or
     * `c.body(pdf)`: ask for `"text"` (a string), `"blob"` (a `Blob`) or
     * `"response"` (the `Response` itself, body unread, for streaming or
     * headers). An error status is thrown as a `CorabaseApiError` in every mode.
     */
    responseType?: "json" | "text" | "blob" | "response";
}

/**
 * Client interface for invoking custom backend functions.
 * @group Functions
 */
export interface FunctionsAPI {
    /**
     * Invoke a custom backend function by name.
     *
     * @typeParam T - Expected shape of the response payload.
     * @param name    - Function name (filename without extension, e.g. `"extract-job"`).
     * @param payload - Optional JSON-serialisable body sent as POST.
     * @param options - Optional overrides (method, sub-path, headers).
     */
    invoke<T = unknown>(name: string, payload?: unknown, options?: FunctionInvokeOptions): Promise<T>;
}

// ─── HistoryConfig ───────────────────────────────────────────────────────────

/**
 * Configuration for entity history / audit-log tracking.
 *
 * - `true` — enable history with default settings
 * - `{ retention?: number }` — enable with optional retention period in days
 */
export type HistoryConfig = boolean | { retention?: number };

// ─── CorabaseWebSocket ─────────────────────────────────────────────────────────

/**
 * Where the realtime connection is.
 *
 * - `idle` — no socket, and none wanted yet (the connection is lazy), or the
 *   last one was dropped by a sign-out.
 * - `connecting` — dialling, with no outage in progress.
 * - `connected` — the socket is open.
 * - `reconnecting` — the socket dropped and the client is redialling. A blip,
 *   so far: nothing has been reported.
 * - `disconnected` — the outage has outlasted the blip budget (about 15 s).
 *   Every live subscription and joined channel has been told
 *   `CONNECTION_LOST` once, and the client keeps redialling — every 30 s at
 *   most — for as long as one exists. When the socket is back each is
 *   re-subscribed, and its next update carries what changed meanwhile.
 * - `closed` — `client.close()`. Final.
 *
 * @group Realtime
 */
export type RealtimeConnectionState =
    | "idle"
    | "connecting"
    | "connected"
    | "reconnecting"
    | "disconnected"
    | "closed";

/**
 * Minimal WebSocket client contract exposed on {@link CorabaseClient}.
 *
 * The full implementation (`CorabaseWebSocketClient` in `@corabase/client`)
 * adds subscription helpers, CRUD-over-WS, SQL execution, etc.
 */
export interface CorabaseWebSocket {
    /** Disconnect the WebSocket and stop reconnecting. */
    disconnect(): void;
    /** Send an authentication token to the server. */
    authenticate(token: string): Promise<void>;
    /**
     * Set a function that lazily resolves the auth token for auto-authentication.
     *
     * @deprecated Use `client.setAuthTokenGetter()` instead, which authenticates
     * HTTP requests and this socket together. Will be removed in a future release.
     */
    setAuthTokenGetter(getter: () => Promise<string | null>): void;
    /** Listen for connection lifecycle events. */
    on(event: "connect" | "disconnect" | "reconnect" | "error", cb: (...args: unknown[]) => void): () => void;
    /** Where the connection is. See {@link RealtimeConnectionState}. */
    readonly state: RealtimeConnectionState;
    /** Called on every change of {@link state}. Returns the unsubscribe. */
    onStateChange(listener: (state: RealtimeConnectionState) => void): () => void;
}

// ─── CorabaseClient ────────────────────────────────────────────────────────────

/**
 * The single, canonical Corabase client interface.
 *
 * Used everywhere: the server-side `corabase` singleton, the SDK's
 * `createCorabaseClient()`, React context, cron job context, etc.
 *
 * Core fields (`data`, `auth`) are always present. Everything else
 * is optional — which capabilities are populated depends on the
 * runtime environment and adapter.
 */
export interface CorabaseClient<DB = unknown> {
    /** Unified Data access layer */
    data: CorabaseSdkData<DB>;

    /**
     * Admin-scoped data accessor — **not** an RLS bypass.
     *
     * Present on the **server** singleton only (see {@link CorabaseServerClient}).
     * It runs as the service identity `{ uid: "service", roles: ["admin"] }`,
     * and the driver is scoped with `withAuth()` at boot, so every read and
     * write runs in a transaction that has switched to the restricted
     * `cora_user` role with `app.uid = 'service'`: policies are evaluated,
     * against that identity. This is the correct tool for trusted background
     * work (cron jobs, migrations, service-to-service tasks).
     *
     * Two consequences the name does not suggest:
     *
     * - `policy.serverContext()` compiles to `cora.uid() IS NULL` and is
     *   therefore **false** here. A collection with `disableDefaultPolicies:
     *   true` whose only rule is `serverContext()` refuses these writes
     *   (`42501`) and returns zero rows — HTTP 200, empty — for these reads.
     * - Its reach equals an `admin`-roled application user's reach. It is not a
     *   private channel. The true bypass is {@link sql}, which runs on the
     *   owner connection and never goes through `withAuth`.
     *
     * ⚠️ **Do NOT use it to serve user-facing data.** Inside a request handler,
     * user-scoped queries must go through the request-scoped driver
     * (`c.var.driver`), which carries the caller's identity. Reaching for
     * `dataAsAdmin` (or its alias {@link data}) in a request handler serves
     * every caller whatever an admin may see.
     *
     * Undefined in the browser SDK.
     */
    dataAsAdmin?: CorabaseSdkData<DB>;

    /** Unified Authentication layer */
    auth: AuthClient;

    /** Unified Storage layer — the default storage source. */
    storage?: StorageSource;

    /** Registry of all named storage sources for multi-backend support */
    storageRegistry?: StorageSourceRegistry;

    /**
     * Build a server-backed {@link StorageSource} for a named storage source.
     * The returned source forwards `storageId` to the backend so requests are
     * routed to the matching `StorageController`. Used to lazily wire
     * `transport: "server"` sources on the frontend.
     */
    createStorageSource?(storageId: ResourceRef): StorageSource;

    /**
     * The storage source a bucket handle names, ready to use.
     *
     * ```ts
     * import { media } from "../../config/resources";
     * await corabase.bucket(media).putObject({ key, file });
     * ```
     *
     * Named after the constructor: `bucket("media")` declares it, and
     * `corabase.bucket(media)` reaches it — the same name, spelled once. A string
     * key is accepted for callers that only have one. Throws on a source the
     * backend did not register, naming the ones it did, rather than silently
     * serving the default — the failure that used to look like an upload that
     * worked.
     */
    bucket?(source: ResourceRef): StorageSource;

    /**
     * Discover the storage sources declared on the backend via
     * `GET /api/storage/sources`. Server-transport sources are auto-registered
     * into {@link storageRegistry}; `direct` sources are returned so the app
     * can supply the live {@link StorageSource} instance. The result is cached
     * (a failed call is retryable). This makes the backend the single source of
     * truth for storage-source configuration.
     */
    fetchStorageSources?(): Promise<StorageSourceDefinition[]>;

    /**
     * Server-side email service.
     * Available when SMTP or a custom `sendEmail` function is configured.
     */
    email?: EmailService;

    /** Admin API for user management */
    admin?: AdminAPI;

    /** Cron job management API */
    cron?: CronAPI;

    /** Database backup management API */
    backups?: BackupsAPI;

    /** The backend's tables, as served to the caller (`GET /api/schema/tables`). */
    schema?: SchemaAPI;

    /** Custom backend functions API */
    functions?: FunctionsAPI;

    /**
     * Call a SQL function the backend declares with `defineRpc` — `POST
     * /rpc/<name>` with the named arguments as the JSON body — as the caller.
     * Resolves to the function's result: an array for a set-returning
     * function, the row or the value for any other, `null` for `void`.
     */
    rpc?<T = unknown, A extends Record<string, unknown> = Record<string, unknown>>(name: string, args?: A): Promise<T>;

    /** The project's service keys. Requires `keys:read` / `keys:write`. */
    apiKeys?: ApiKeysAPI;

    /** The signed-in person's own API keys, when the backend enables `auth.personalKeys`. */
    personalKeys?: PersonalKeysAPI;


    /** Base HTTP URL of the backend server */
    baseUrl?: string;

    /**
     * The path every API route is mounted under, appended to {@link baseUrl}.
     *
     * `"/api"` unless the backend was configured with a different `basePath`
     * and the client told to match. Exposed because code that builds a URL by
     * hand — rather than going through the client's own methods — otherwise has
     * to guess, and guessing `/api` is wrong for exactly the projects that set
     * the option.
     */
    apiPath?: string;

    /** WebSocket client for realtime subscriptions */
    ws?: CorabaseWebSocket;

    /** Set the auth token for subsequent requests */
    setToken?(token: string | null): void;

    /** Set a function that lazily resolves the auth token */
    setAuthTokenGetter?(getter: () => Promise<string | null>): void;

    /** Set handler called when a request returns 401 */
    setOnUnauthorized?(handler: () => Promise<boolean>): void;

    /** Resolve the current auth token */
    resolveToken?(): Promise<string | null>;

    /**
     * A client whose data requests run with simulated access — as a role, a
     * uid holding a role, or a service key — for an administrator checking
     * what row-level security lets that identity read (the admin panel's
     * "Simulate access" bar).
     *
     * Every request carries the `x-corabase-simulate-*` headers and this
     * client's token; the server honours them on the data API and custom
     * functions for an administrator's own session and refuses them anywhere
     * else. The derived client opens no realtime socket (live queries fetch
     * once), keeps no offline cache, and holds no session: a refusal of its
     * token is answered by this client. Close it with `close()` when done.
     *
     * Read-only: a write, delete, batch, history revert or non-GET function
     * call through it is refused with `403 SIMULATION_READ_ONLY`, since it
     * would run as the simulated identity rather than the administrator.
     */
    simulate?(simulation: AccessSimulation): CorabaseClient<DB>;

    /**
     * POST to an arbitrary path on the backend — the escape hatch, not the way
     * to call a function.
     *
     * For a custom function use {@link functions}`.invoke(name, payload)`: it
     * targets `/functions/<name>`, takes a method and sub-path, and returns the
     * response body as sent. This posts wherever you point it and **unwraps**:
     * it returns `res.data` when the response has a `data` property and the
     * whole envelope otherwise — so an endpoint that legitimately answers
     * `{ data: null }` hands back the envelope rather than `null`. Two ways to
     * reach a function with two different response contracts is a trap; this is
     * the one that exists for paths `invoke` cannot express.
     *
     * @internal Prefer `functions.invoke()`. Kept public because a backend can
     * mount routes outside `/functions`, and nothing else reaches those.
     */
    call?<T = unknown>(endpoint: string, payload?: unknown): Promise<T>;

    /**
     * Execute raw SQL against the database.
     * Only available server-side with a SQL database.
     *
     * The same options as {@link CorabaseServerClient.sql}: pass values through
     * `params` as `$1`, `$2`, … rather than into the query text. This is what
     * a collection callback's `context.client.sql` is typed by, and it used to
     * have no `params`, so the one typed way to run SQL from a hook left
     * interpolating row values into the string as the way to write it.
     */
    sql?(query: string, options?: { database?: ResourceRef; role?: string; params?: unknown[] }): Promise<Record<string, unknown>[]>;
}

// ─── CorabaseServerClient ──────────────────────────────────────────────────────

/**
 * The server-side Corabase surface — the shape of the `corabase` singleton exported
 * from `@corabase/server`.
 *
 * Narrows {@link CorabaseClient} to the guarantees that always hold on the server:
 * the admin-scoped {@link dataAsAdmin} accessor, raw {@link sql}, and the
 * {@link email} service are all present (non-optional).
 *
 * **Trust levels.** {@link dataAsAdmin} is the admin-scoped driver — scoped as
 * `{ uid: "service", roles: ["admin"] }`, so policies are still evaluated
 * against that identity rather than skipped — and it is the only name for it
 * here: the `data` alias that used to sit beside it is deliberately `Omit`ted
 * from {@link CorabaseClient} so the privilege has to be spelled out at every
 * call site. {@link sql} is the unconditional bypass: raw SQL on the owner
 * connection, no policies. For user-scoped queries inside a request handler use
 * the request-scoped driver (`c.var.driver`) instead — never `dataAsAdmin`.
 */
export interface CorabaseServerClient<DB = RegisteredDatabase> extends Omit<CorabaseClient<DB>, "data"> {
    /**
     * Admin-scoped data accessor (RLS is evaluated as the service identity, not
     * skipped). Always present server-side. See {@link CorabaseClient.dataAsAdmin}
     * for the full safety contract.
     */
    dataAsAdmin: CorabaseSdkData<DB>;

    /**
     * Server-side email service. Always present — including on a backend that
     * configured no mail at all, where `send()` throws a message naming what to
     * set rather than the property being `undefined`.
     *
     * It is not a no-op sender. A no-op would swallow the reset mail a user is
     * waiting for and report success, and nothing downstream could tell that from
     * delivery. Ask {@link EmailService.isConfigured} before sending if the call
     * site can carry on without mail.
     */
    email: EmailService;

    /**
     * Server-side Web Push. Always present: on a backend without `push: true`,
     * or without VAPID keys in production, `isConfigured()` is `false` and every
     * send throws a message naming what to set, as {@link email} does.
     */
    push: PushService;

    /**
     * Execute raw SQL against the database. Always present server-side for SQL
     * engines. Values interpolated into the query should be passed via
     * `params`, referenced as `$1`, `$2`, … placeholders in the query text.
     *
     * `database` names a declared data source — the handle `database("analytics")`
     * returned, or its key — and the query runs on that source's own
     * connection. Omitted, it runs on the default source. A key no configured
     * source has is refused by name.
     *
     * **Runtime note.** This is the one accessor on this object that is not
     * portable. It runs on the database owner connection over a TCP socket, so
     * it is available wherever the framework holds that connection — every Node
     * deployment, self-hosted or managed — and not on a host that has no
     * sockets and no business holding owner credentials.
     *
     * Nothing about that is a problem for a Node deployment, and it is not a
     * reason to avoid it there. It is a reason not to build a function's *only*
     * data path on it if that function may later move: `c.get("driver")` and
     * `corabase.dataAsAdmin` go over the same wire wherever they run. A function
     * that genuinely needs raw SQL can ask `runtimeKey()` and degrade, rather
     * than discovering it at the call.
     *
     * It is not for making tables. An application table is a collection in
     * `config/collections/`, created by boot with its validation, callbacks,
     * security rules, admin view and SDK type; a `CREATE TABLE`, `ALTER TABLE`,
     * `DROP TABLE` or `CREATE INDEX` run here gets none of those. Such a
     * statement still runs, and logs a warning naming the collection to declare.
     */
    sql(query: string, options?: { database?: ResourceRef; role?: string; params?: unknown[] }): Promise<Record<string, unknown>[]>;

    /**
     * One SQL statement as the service identity `{ uid: "service", roles:
     * ["admin"] }` — the identity {@link dataAsAdmin} reads and writes as —
     * under row-level security: the request role, the tables' policies
     * evaluated, so it reaches what an admin reaches and nothing more. Unlike
     * the owner's {@link sql} it cannot run DDL, and the auth store's sessions,
     * keys and secrets are withheld from it. Read-only unless `{ write: true }`.
     *
     * For a function or a cron that enforces its own rules over tables only
     * admins may read: the caller's {@link DataDriver.sql} (`getSql(c)`) would
     * need the policies opened to the caller, and those same policies would
     * open the tables on the public data API.
     *
     * The guard is the caller-SQL one: the text is the application's own,
     * values go in `params`, and a statement that could change the session
     * (and with it whose rows these are) is refused with `SQL_NOT_ALLOWED`, as
     * is a second statement. A lone statement costs the round trips the
     * owner's {@link sql} costs: one.
     *
     * Throws on a backend whose database has no row-level security to run it
     * under.
     */
    sqlAsAdmin(query: string, options?: CallerSqlOptions): Promise<Record<string, unknown>[]>;

    /**
     * The storage source a bucket handle names. Always present server-side.
     *
     * Always, for the same reason {@link CorabaseServerClient.email} is: a
     * backend with no storage configured at all answers with a refusal naming
     * what to set, rather than with `undefined` and a `is not a function`
     * three frames from the cause. See {@link CorabaseClient.bucket}.
     */
    bucket(source: ResourceRef): StorageSource;
}

/**
 * Client-side registry for managing multiple storage sources.
 *
 * Mirrors the server-side `StorageRegistry` pattern. Allows collection
 * properties to reference a named storage backend via
 * `StorageConfig.storageSource`.
 *
 * @group Models
 */
export interface StorageSourceRegistry {
    /**
     * Get a storage source by key.
     * @param key - Storage source key, or undefined/null for default
     * @returns The StorageSource, or undefined if not found
     */
    get(key: string | undefined | null): StorageSource | undefined;

    /**
     * Get the default storage source (key = "(default)").
     * @throws Error if no default storage is registered
     */
    getDefault(): StorageSource;

    /**
     * Get a storage source by key, or the default one for no key.
     * @param key - Storage source key, or undefined/null for default
     * @returns The StorageSource registered under `key` (the default for no key)
     * @throws Error if `key` names no registered source — never the default in
     * its place — or no key is given and no default is registered
     */
    getOrDefault(key: string | undefined | null): StorageSource;

    /** Check if a storage source with the given key exists */
    has(key: string): boolean;

    /** List all registered storage source keys */
    list(): string[];
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseSession` in 0.39. */
export type { CorabaseSession as RebaseSession };
/** @deprecated Renamed to `CorabaseWebSocket` in 0.39. */
export type { CorabaseWebSocket as RebaseWebSocket };
/** @deprecated Renamed to `CorabaseClient` in 0.39. */
export type { CorabaseClient as RebaseClient };
/** @deprecated Renamed to `CorabaseServerClient` in 0.39. */
export type { CorabaseServerClient as RebaseServerClient };
