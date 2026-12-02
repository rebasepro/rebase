import { createTransport, CorabaseApiError, CorabaseClientConfig } from "./transport";
import { CorabaseClientError } from "./errors";
import { createAuth, CreateAuthOptions, createMemoryStorage, resolveAuthFlowMode } from "./auth";
import { createAdmin, CreateAdminOptions } from "./admin";
import { createCron, CreateCronOptions } from "./cron";
import { createBackups } from "./backups";
import { createSchema } from "./schema";
import { createApiKeys, CreateApiKeysOptions, createPersonalKeys, CreatePersonalKeysOptions } from "./api-keys";
import { TableClient, createTableClient, invalidBulkBody } from "./table";
import { createFunctionsClient } from "./functions";
import { createRpcCall, type RpcCall } from "./rpc";
import { createPushClient, type PushClient } from "./push";
import { createStorage } from "./storage";
import { ClientStorageSourceRegistry } from "./storage-registry";
import { CorabaseWebSocketClient } from "./websocket";
import { CorabaseRealtimeChannel, type ChannelOptions } from "./realtime-channel";
import type { OfflineApi, OfflineConfig } from "./offline";
import { LazyOfflineManager } from "./offline-lazy";
import {
    type AccessSimulation,
    type BatchOperation,
    type BatchResult,
    DEFAULT_STORAGE_SOURCE_KEY,
    type IncludeOf,
    InsertOf,
    CorabaseClient,
    CorabaseSdkData,
    RowOf,
    ClientStorageSource,
    StorageSource,
    StorageSourceDefinition,
    StorageSourceRegistry,
    simulationHeaders,
    UpdateOf,
    type WriteOptions
} from "@corabase/types";
import { toSnakeCase } from "@corabase/utils";

// ─── Public API surface ──────────────────────────────────────────────────────
//
// This barrel is the public API of `@corabase/client`. It is an explicit,
// curated list — NOT `export *` — so that adding an export to a module below
// does not silently republish it to app developers. Internal factories
// (`createTransport`, `createAuth`, `createTableClient`, …), the raw
// `Transport`, the storage-source registry impl, and the
// concrete `SDKQueryBuilder` class are intentionally NOT re-exported: they are
// implementation details of `createCorabaseClient()` and have no external
// consumers. App developers reach them through the client instance, never by
// importing the factory. To add something to the public surface, add it here
// deliberately.

// Errors — the single error type thrown by SDK HTTP calls, plus the
// data-proxy's unknown-table error.
export { CorabaseApiError, RebaseApiError } from "./transport";
export { CorabaseClientError, RebaseClientError } from "./errors";
// The codes `CorabaseApiError.code` carries. An open union — routes add their own
// — so it gives completion on the common ones without pretending to be closed.
export type { CorabaseErrorCode, RebaseErrorCode } from "@corabase/types";

// Query + table types (annotate SDK results; construct via the fluent API).
export type { CorabaseClientConfig, RebaseClientConfig, RealtimeClientOptions, FindParams } from "./transport";
export type { TableClient, RestoreOptions, TrashClient } from "./table";
export type { FindResult, SDKTableClient, SDKQueryBuilderInterface, PaginationMeta } from "@corabase/types";

// Pagination: `iterate()` / `findAll()` parameter types and the error a walk
// throws instead of quietly returning a truncated answer.
export type { IterateParams, FindAllParams, PageWalkOptions, CursorSpec } from "@corabase/types";
export { CorabasePaginationError, RebasePaginationError } from "@corabase/common";
export type { PaginationErrorCode } from "@corabase/common";

// Logical-condition helpers for `.where(or(...), and(...))`.
export { or, and, not, cond } from "@corabase/common";

// Files named inside text — a markdown body's images. The text stores a
// `rebase-storage:` reference, never a URL whose download token expires;
// `resolveStorageReferences(text, client)` exchanges each one for a fresh URL
// when the text is rendered.
export {
    resolveStorageReferences,
    storageReference,
    parseStorageReference,
    isStorageReference,
    STORAGE_REFERENCE_SCHEME,
    CORABASE_STORAGE_REFERENCE_SCHEME,
    containsStorageReference,
    storageTargetOfDownloadUrl,
    storageReferencesForDownloadUrls,
    storageTargetsInText
} from "@corabase/types";
export type { StorageReferenceTarget, StorageReferenceResolver } from "@corabase/types";

// Auth: session/token types, config, and the pluggable storage strategies.
export { createCookieStorage, createMemoryStorage } from "./auth";
export type { AppleSignInPayload, AuthConfig, AuthStorage, CookieStorageOptions, CreateAuthOptions, DeviceLoginPoll, DeviceLoginRequest, DeviceLoginStart, SessionRestoreOutcome } from "./auth";
// Sign in with Apple's browser half, for a login screen that spends the code
// itself (`client.auth.signInWithApplePopup()` does both steps).
export { requestAppleAuthorization, preloadAppleSignIn, APPLE_JS_SDK_URL } from "./apple-sign-in";
export type { AppleAuthorization, AppleAuthorizationRequest } from "./apple-sign-in";
// `User` is re-exported alongside the session types because `client.auth` hands
// one back and a browser app installs `@corabase/client` only — `@corabase/types`
// is a transitive dependency there, not something a consumer can import from.
export type { User, CorabaseSession, RebaseSession, AuthTokens, AuthChangeEvent, DeviceSession } from "@corabase/types";

// Control-plane client option/DTO types (the client instance exposes the impls).
export type { CreateAdminOptions, ListGuestsOptions, ListUsersOptions } from "./admin";
export type { AdminUser } from "./admin";
export type { CreateCronOptions } from "./cron";
// `client.backups` answers these; the factory behind it is internal.
export type { BackupStream } from "./backups";
// `client.schema` answers with these; the factory behind it is internal.
export { SCHEMA_UNAVAILABLE, isSchemaUnavailable } from "./schema";
export type { SchemaAPI, SchemaTablesOptions, TableDescriptor } from "@corabase/types";
export type {
    ApiKeyKind,
    ApiKeyMasked,
    ApiKeyWithSecret,
    CreateApiKeyRequest,
    CreateApiKeysOptions,
    CreatePersonalKeyRequest,
    CreatePersonalKeysOptions,
    UpdateApiKeyRequest
} from "./api-keys";
export type { FunctionInvokeOptions, FunctionsClient } from "./functions";
export type { RpcCall } from "./rpc";
export type { PushClient, PushSubscribeOptions, PushRegistrationOptions } from "./push";

// Realtime: the WebSocket client class is internal to `createCorabaseClient()`,
// but re-exported (see @internal on the class) so a data-source driver can
// construct it directly. Not a stable app-facing API.
export { CorabaseWebSocketClient, RebaseWebSocketClient } from "./websocket";
export type { RealtimeDisconnectInfo, RealtimeDisconnectCause } from "./websocket";
export { CorabaseRealtimeChannel, RebaseRealtimeChannel } from "./realtime-channel";
export type {
    PresenceState,
    PresenceDiff,
    BroadcastEvent,
    ChannelTransport,
    ChannelOptions,
    ChannelHistoryEntry,
    ChannelHistoryResult
} from "./realtime-channel";

// Offline: config, the `client.offline` surface, and the metadata a UI needs
// to reflect sync state. `isOfflineError` distinguishes "there was no network
// and nothing local to answer with" from a request that genuinely failed.
// The store contract is public so other environments (React Native/
// AsyncStorage, Electron, …) can supply their own persistence;
// `MemoryOfflineStore` is exported for tests and as the reference
// implementation, while the IndexedDB store is wired automatically in the
// browser and needs no direct construction.
export type { ConflictResolution, OfflineApi, OfflineConfig, OfflineQueueOptions, OfflineStatus } from "./offline";
export { isOfflineError } from "./offline-errors";
export type { LiveResult, ObserveByIdOptions, ObserveOptions, RowSnapshotMeta } from "./table";
// The reader for a fetched row's version. A function rather than a field so the
// version never enters the generated `Row` type — see `etagOf`.
export { etagOf } from "./table";
export type { BatchOperation, BatchRef, BatchResult, FieldOperation, UpdateValues, UpsertOptions } from "@corabase/types";
// The types a call's own arguments and answers are written in. A browser app
// installs `@corabase/client` alone, so a type it cannot import from here is a
// type it cannot name: a dynamic filter UI holding a `WhereFilterOp`, a helper
// taking `WriteOptions`, a wrapper returning an `AggregateResult`.
export type {
    WriteOptions,
    WhereFilterOp,
    WhereFor,
    WhereConditionFor,
    WhereValueFor,
    FilterValues,
    FieldPath,
    OrderBySpec,
    LogicalCondition,
    LogicalConditionFor,
    FilterCondition,
    FilterConditionFor,
    AggregateParams,
    AggregateSelect,
    AggregateRow,
    AggregateResult,
    AggregateMeta,
    IncludeSpec,
    IncludeOptions,
    QueryComputedFields,
    RowOf,
    InsertOf,
    UpdateOf,
    StorageSource,
    ClientStorageSource,
    ClientUploadFileProps,
    UploadFileResult
} from "@corabase/types";
export type { OfflineStore, OfflineCacheEntry, OfflineCacheRecord, PendingMutation, MutationRollback } from "./offline-store";
export { MemoryOfflineStore } from "./offline-store";

export interface CreateCorabaseClientOptions extends CorabaseClientConfig {
    auth?: CreateAuthOptions;
    admin?: CreateAdminOptions;
    cron?: CreateCronOptions;
    apiKeys?: CreateApiKeysOptions;
    personalKeys?: CreatePersonalKeysOptions;
    /**
     * Declared storage sources for multi-backend support. Server-transport
     * entries are auto-wired into `client.storageRegistry`; `direct` sources
     * are registered app-side (e.g. via a Firebase Storage hook). The default
     * source (`storage`) is always registered under
     * {@link DEFAULT_STORAGE_SOURCE_KEY}.
     */
    storageSources?: StorageSourceDefinition[];
    /**
     * Maps each `client.data` accessor to the table slug the server
     * serves (e.g. `{ companyMembers: "company-members" }`): the generated
     * `tablesDictionary`.
     *
     * **Required for a typed client** (`createCorabaseClient<Database>`). The
     * types offer every accessor, but without the map the proxy sends
     * `client.data.companyMembers` to `/data/company_members`, so a kebab-case
     * slug or a renamed accessor (`tableTable`) answers 404; a
     * one-time warning names the accessor. With the map, an unknown accessor
     * throws `UNKNOWN_TABLE` with a suggestion. A later version will make
     * it required in the types when `Database` is supplied.
     */
    tables?: Record<string, string>;
    /**
     * Local-first sync for the data layer.
     *
     * `true` enables it with defaults: reads populate a local row database and
     * fall back to it (evaluating filters and sorts locally) when the network
     * is gone, writes made offline apply immediately and replay in order when
     * it returns, and `observe()` becomes a live query that emits from the
     * local database first. A rejected write is rolled back. Pass an
     * {@link OfflineConfig} to control the store, cache sizes, retry backoff,
     * or rejection handling.
     *
     * Local rows and queued writes are partitioned per signed-in user, and
     * shared across tabs. Off by default.
     */
    offline?: boolean | OfflineConfig;
    /**
     * Log the realtime connection's progress — opened, signed in, closed,
     * redialling — with `console.debug`. Off by default, so a public page says
     * nothing about its backend in a visitor's console; warnings and errors
     * are written either way.
     *
     * Without a code change, one browser can turn it on from its console with
     * `localStorage.setItem("corabase_debug", "1")` (remove the key to stop), and
     * any runtime with `globalThis.__CORABASE_DEBUG__ = true`. The names from
     * before the rename (`rebase_debug`, `__REBASE_DEBUG__`) still work.
     */
    debug?: boolean;
}

// ─── Typed Data Proxy ────────────────────────────────────────────────────────
// Adds typed table accessors when `DB` is provided via the SDK generator.

type KebabToCamelCase<S extends string> =
  S extends `${infer T}-${infer U}`
    ? `${T}${Capitalize<KebabToCamelCase<U>>}`
    : S;

/** The accessor whose generated entry declares `Slug: S`, or `never`. */
type AccessorOfSlug<DB, S extends string> = {
    [K in keyof DB]: DB[K] extends { Slug: S } ? K : never
}[keyof DB];

// Resolve a generated `Database` entry from a slug literal, or `unknown` when
// the slug isn't in the schema — the extractors below then fall back to the
// open row / partial shapes.
//
// Through the `Slug` each entry declares: the generator wrote it beside the
// accessor it chose, so this reads one name rather than deriving the other. A
// `Database` generated before entries carried `Slug` falls back to the old
// kebab-only derivation, which is still right for kebab and single-word slugs.
type DBEntry<DB, S extends string> =
    [AccessorOfSlug<DB, S>] extends [never]
        ? (KebabToCamelCase<S> extends keyof DB ? DB[KebabToCamelCase<S>] : unknown)
        : DB[AccessorOfSlug<DB, S>];

type TypedDataLayer<DB> = {
    table<S extends string>(slug: S): TableClient<
        RowOf<DBEntry<DB, S>>,
        InsertOf<DBEntry<DB, S>>,
        UpdateOf<DBEntry<DB, S>>,
        IncludeOf<DBEntry<DB, S>, DB>
    >;
} & {
    [K in keyof DB]: TableClient<RowOf<DB[K]>, InsertOf<DB[K]>, UpdateOf<DB[K]>, IncludeOf<DB[K], DB>>;
} & (
    // Untyped, every name is a table: the index signature is the point.
    // Typed, it is the opposite — it was intersected in unconditionally, and
    // its `[slug: string]` made `client.data.nopeTable` compile on a
    // `createCorabaseClient<Database>`, to throw UNKNOWN_TABLE (or 404)
    // at runtime. Only the by-slug `table<M>()` overload is kept, and
    // `batch`, without which the result is no `CorabaseClient<DB>`.
    string extends keyof DB ? CorabaseSdkData : Pick<CorabaseSdkData, "table"> & Pick<CorabaseSdkData<DB>, "batch">
);

/**
 * The return type of `createCorabaseClient<DB>()`.
 *
 * This is `CorabaseClient` (from `@corabase/types`) with all optional
 * capabilities populated and the `data` layer narrowed to provide
 * typed table accessors when a `DB` schema generic is supplied.
 */
export type CreateCorabaseClientResult<DB = Record<string, unknown>> = Omit<CorabaseClient<DB>, "data" | "email" | "simulate"> & {
    /**
     * A client whose data requests run with simulated access — as a role, a
     * uid holding a role, or a service key — for an administrator checking
     * what row-level security lets that identity read. See
     * {@link CorabaseClient.simulate} for what the server honours and refuses.
     *
     * Always present here, typed by the same `Database` (it is built with the
     * same `tables` dictionary), and closable: it is a client of its own,
     * so release it with `close()` when done. On `CorabaseClient` it is optional,
     * because a server-side client has none.
     */
    simulate: (simulation: AccessSimulation) => CreateCorabaseClientResult<DB>;
    /**
     * Send this token from now on, over HTTP and on the realtime socket. An
     * open socket is rebuilt to authenticate with it. A token getter, when one
     * is installed, still comes first.
     */
    setToken: (token: string | null) => void;
    /**
     * Ask `getter` for the token each time one is needed — every HTTP request
     * and every time the realtime socket authenticates. This is how a host
     * that signs users in with its own provider (Clerk, Firebase Auth, a
     * session of its own) authenticates the client:
     *
     * ```ts
     * client.setAuthTokenGetter(() => clerk.session?.getToken() ?? Promise.resolve(null));
     * ```
     *
     * It comes before the client's own session and the `token` option, which
     * are used when it answers `null` or throws. An open socket is rebuilt to
     * authenticate through it.
     */
    setAuthTokenGetter: (getter: () => Promise<string | null>) => void;
    /**
     * Answer a refused credential — a 401 over HTTP, an auth error on the
     * socket — with `handler`; resolve `true` to have the request or
     * subscription retried with the token resolved again. Replaces the
     * client's own session refresh.
     */
    setOnUnauthorized: (handler: () => Promise<boolean>) => void;
    /** The token the next request would carry, resolved as it would be. */
    resolveToken: () => Promise<string | null>;
    auth: ReturnType<typeof createAuth>;
    admin: ReturnType<typeof createAdmin>;
    cron: ReturnType<typeof createCron>;
    backups: ReturnType<typeof createBackups>;
    /** The backend's tables, as `GET /api/schema/tables` serves them to the caller. */
    schema: ReturnType<typeof createSchema>;
    apiKeys: ReturnType<typeof createApiKeys>;
    personalKeys: ReturnType<typeof createPersonalKeys>;
    functions: ReturnType<typeof createFunctionsClient>;
    /**
     * Call a SQL function the backend declares with `defineRpc` — `POST
     * /rpc/<name>` with the named arguments — as the signed-in user, or
     * anonymously. Resolves to the function's result: an array for a
     * set-returning function, the row or the value for any other.
     *
     * ```ts
     * const proposal = await client.rpc<Proposal | null>("get_public_proposal", { token });
     * ```
     */
    rpc: RpcCall;
    /** Web Push from the browser: subscribe and unsubscribe through a service worker. Needs `push: true` on the backend. */
    push: PushClient;
    ws?: CorabaseWebSocketClient;
    /**
     * Broadcast and presence channels.
     *
     * Was missing from this type while present on the returned object, which
     * made `client.realtime.channel(...)` a type error and forced every adopter
     * to cast around the feature before they could reach it.
     */
    realtime: {
        /**
         * Join a broadcast/presence channel. Repeated calls with the same name
         * return the same channel object. Throws only when the client was
         * created with `realtime: false`.
         *
         * Pass `{ history: true }` to have the channel replay what it missed on
         * join and on every reconnect, for channels the server retains.
         */
        channel: (name: string, options?: ChannelOptions) => CorabaseRealtimeChannel;
        /**
         * Name the group this client's socket belongs to, or clear it with
         * `null` — {@link RealtimeClientOptions.affinity}, for a key that is
         * only known after the client is created. Call it before the first
         * `join()` or `listen()`: a socket already open stays where it is
         * until it next connects. Does nothing with `realtime: false`.
         */
        setAffinity: (key: string | null) => void;
    };
    /**
     * Release everything this client holds that can keep a process alive: the
     * realtime socket and its reconnect timer, channel presence heartbeats, the
     * offline manager, and the scheduled token refresh.
     *
     * Each of those keeps the Node event loop alive on its own, so a script
     * that does not call this will not exit — and, until the refresh timer was
     * included, one that *did* call it still would not if it had signed in.
     *
     * Safe when realtime was never started (`realtime: false`), safe when
     * signed out, and safe to call twice. It does not sign the user out: a
     * persisted session survives for the next client to restore.
     */
    close: () => void;
    /** The default storage source. Its upload takes any `Blob`, and a key only when you want to name the object. */
    storage: ClientStorageSource;
    storageRegistry: StorageSourceRegistry;
    createStorageSource: (storageId: string) => StorageSource;
    fetchStorageSources: () => Promise<StorageSourceDefinition[]>;
    /**
     * POST to an arbitrary endpoint on this backend, returning its body
     * verbatim.
     *
     * The shorthand for {@link FunctionsClient.invoke} — `call("functions/x",
     * p)` is `functions.invoke("x", p)` — and it unwraps exactly as little.
     * Neither reaches into the response for a `data` key.
     */
    call: <T = unknown>(endpoint: string, payload?: unknown) => Promise<T>;
    /**
     * A table by slug — the same client `data.table(slug)` returns,
     * typed from the generated `Database` when the slug is one of its
     * tables, or by the row type passed explicitly.
     */
    table: {
        <S extends string>(slug: S): TableClient<
            RowOf<DBEntry<DB, S>>,
            InsertOf<DBEntry<DB, S>>,
            UpdateOf<DBEntry<DB, S>>,
            IncludeOf<DBEntry<DB, S>, DB>
        >;
        <M extends Record<string, unknown> = Record<string, unknown>>(slug: string): TableClient<M>;
    };
    /**
     * Write across tables in one transaction.
     *
     * `createMany` and friends are one table at a time, which is the wrong
     * shape for the writes that most need to be atomic: an order and its line
     * items, a user and their membership row, a document and its audit entry.
     * Sent as separate calls those can half-succeed, and the recovery — read
     * back, work out which half landed, undo it — is code nobody writes.
     *
     * Operations run in order, each through the pipeline its single-row
     * equivalent uses: the same validation, callbacks and row-level security,
     * as the same user. All of them land or none do.
     *
     * Name an operation with `ref` and a later one can stand
     * `{ $ref: "<name>.<field>" }` wherever a value goes — which is the only
     * way to express "insert the parent, then point the children at it" in a
     * single request, since the parent's id does not exist until the server
     * assigns it. Only backward references resolve.
     *
     * `data` is aligned to `operations`: the written row for a create, upsert
     * or update, and `null` for a delete.
     *
     * `table` is the accessor `client.data.<accessor>` takes — `orderItems`
     * for the slug `order_items` — and is sent as the slug through the
     * `tables` dictionary. A name that is not an accessor goes out as
     * written, so an untyped client can still pass the slug.
     *
     * @example
     * ```ts
     * await client.batch([
     *     { op: "create", table: "orders", values: { total: 40 }, ref: "order" },
     *     { op: "create", table: "orderItems",
     *       values: { orderId: { $ref: "order.id" }, sku: "A-1" } },
     *     { op: "update", table: "stock", id: "A-1", values: { count: { $inc: -1 } } }
     * ]);
     * ```
     */
    batch: (
        operations: BatchOperation<DB>[],
        options?: WriteOptions
    ) => Promise<BatchResult>;
    data: TypedDataLayer<DB>;
    /** Present only when the client was created with `offline` enabled. */
    offline?: OfflineApi;
};

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Derive a WebSocket URL from an HTTP base URL.
 * `http://` → `ws://`, `https://` → `wss://`.
 *
 * A backend mounted under a path is the reason `baseUrl` accepts one, so the
 * path is kept. It used to be kept for an absolute `baseUrl` and dropped for a
 * relative one — resolved through `.origin` — so one deployment dialled two
 * different sockets depending on whether its config said `"/backend"` or
 * `"https://app.example.com/backend"`.
 *
 * Returns `""` when there is nothing to resolve against: a relative `baseUrl`
 * outside a browser has no origin, and inventing one would dial somewhere
 * arbitrary. The caller warns rather than leaving that silent.
 */
function deriveWebSocketUrl(baseUrl?: string): string {
    const toWsProtocol = (url: string): string => {
        const secure = /^(https|wss):/i.test(url);
        return url
            .replace(/^https?:\/\//i, secure ? "wss://" : "ws://")
            .replace(/^wss?:\/\//i, secure ? "wss://" : "ws://")
            .replace(/\/$/, "");
    };

    if (typeof window !== "undefined") {
        let absoluteUrl: string;
        if (!baseUrl) {
            absoluteUrl = window.location.origin;
        } else if (/^https?:\/\//i.test(baseUrl) || /^wss?:\/\//i.test(baseUrl)) {
            absoluteUrl = baseUrl;
        } else {
            try {
                const resolved = new URL(baseUrl, window.location.href);
                absoluteUrl = resolved.origin + resolved.pathname;
            } catch {
                absoluteUrl = window.location.origin;
            }
        }
        return toWsProtocol(absoluteUrl);
    }

    if (!baseUrl) return "";
    if (!/^https?:\/\//i.test(baseUrl) && !/^wss?:\/\//i.test(baseUrl)) {
        return "";
    }
    return toWsProtocol(baseUrl);
}

export function createCorabaseClient<DB = Record<string, unknown>>(options: CreateCorabaseClientOptions): CreateCorabaseClientResult<DB> {
    // `credentialOutOfBand`: in cookie auth mode the credential is an httpOnly
    // cookie, so a tokenless transport is not an anonymous client and must not
    // trip the server-side anonymous guard (see `CorabaseClientConfig.anonymous`).
    const transport = createTransport(options, { credentialOutOfBand: resolveAuthFlowMode(options.auth) === "cookie" });
    const auth = createAuth(transport, options.auth);
    const admin = createAdmin(transport, options.admin);
    const cron = createCron(transport, options.cron);
    const backups = createBackups(transport);
    const schema = createSchema(transport);
    const apiKeys = createApiKeys(transport, options.apiKeys);
    const personalKeys = createPersonalKeys(transport, options.personalKeys);
    const storage = createStorage(transport);
    const functions = createFunctionsClient(transport);
    const rpc = createRpcCall(transport);
    const push = createPushClient(transport);

    // Build a server-backed StorageSource for a given storage-source key.
    const createStorageSource = (storageId: string): StorageSource =>
        storageId === DEFAULT_STORAGE_SOURCE_KEY ? storage : createStorage(transport, storageId);

    // Storage registry: always holds the default source, plus any declared
    // server-transport sources. `direct` sources are registered app-side.
    const storageRegistry = new ClientStorageSourceRegistry();
    storageRegistry.register(DEFAULT_STORAGE_SOURCE_KEY, storage);
    for (const def of options.storageSources ?? []) {
        if (def.transport === "server" && def.key !== DEFAULT_STORAGE_SOURCE_KEY) {
            storageRegistry.register(def.key, createStorageSource(def.key));
        }
    }

    // Discover storage sources from the backend, making the server the single
    // source of truth. Server-transport sources are auto-wired into the
    // registry; `direct` sources are returned for the app to register. The
    // promise is cached on success and reset on failure so it can be retried
    // (e.g. once the user authenticates).
    let storageSourcesPromise: Promise<StorageSourceDefinition[]> | undefined;
    const fetchStorageSources = (): Promise<StorageSourceDefinition[]> => {
        if (storageSourcesPromise) return storageSourcesPromise;
        storageSourcesPromise = transport
            .request<{ data: StorageSourceDefinition[] }>("/storage/sources")
            .then((res) => {
                const defs = res.data ?? [];
                for (const def of defs) {
                    if (def.transport === "server"
                        && def.key !== DEFAULT_STORAGE_SOURCE_KEY
                        && !storageRegistry.has(def.key)) {
                        storageRegistry.register(def.key, createStorageSource(def.key));
                    }
                }
                return defs;
            })
            .catch((e) => {
                storageSourcesPromise = undefined; // allow retry
                throw e;
            });
        return storageSourcesPromise;
    };

    // Opting out has to happen before the URL is derived: `deriveWebSocketUrl`
    // always produces one, so a truthy check alone can never leave the socket
    // closed.
    const realtimeEnabled = options.realtime !== false;
    const resolvedWsUrl = realtimeEnabled
        ? (options.websocketUrl ?? deriveWebSocketUrl(options.baseUrl))
        : undefined;

    // Realtime is on unless it was switched off, so "on, but no URL could be
    // derived" is a misconfiguration and not a choice. It used to be silent:
    // the client simply had no socket, `observe()` quietly degraded to a
    // one-shot fetch, and `realtime.channel()` blamed `realtime: false` — an
    // option the caller had not passed.
    const realtimeUnreachable = realtimeEnabled && !resolvedWsUrl;
    const unreachableReason =
        "no WebSocket URL could be derived from baseUrl " +
        `${JSON.stringify(options.baseUrl ?? null)} — outside a browser there is no page origin ` +
        "to resolve a relative URL against. Pass an absolute `baseUrl`, set `websocketUrl` " +
        "explicitly, or pass `realtime: false` to say this was intended.";
    if (realtimeUnreachable) {
        console.warn(
            `[Corabase] Realtime is enabled but ${unreachableReason} ` +
            "Live queries will fall back to a single fetch and channels will throw."
        );
    }

    /**
     * What a refused credential is answered with, on HTTP and on the socket:
     * the handler passed as `onUnauthorized` or set with `setOnUnauthorized()`,
     * otherwise the auth module's `handleUnauthorized` — not a bare
     * `refreshSession`, so that a refresh the server rejects outright drops the
     * session and emits SIGNED_OUT instead of leaving every view rendering
     * "Invalid or expired token". One variable so that setting it reaches
     * both: a host whose own auth provider can mint a fresh token says so once.
     */
    let onUnauthorized: () => Promise<boolean> = options.onUnauthorized ?? (() => auth.handleUnauthorized());
    transport.setOnUnauthorized(() => onUnauthorized());

    let ws: CorabaseWebSocketClient | undefined;
    /** One channel object per name — see `realtime.channel`. */
    const realtimeChannels = new Map<string, CorabaseRealtimeChannel>();
    if (resolvedWsUrl) {
        ws = new CorabaseWebSocketClient({
            websocketUrl: resolvedWsUrl,
            affinity: options.realtime && options.realtime !== true ? options.realtime.affinity : undefined,
            // The socket's token is the one an HTTP request would carry now,
            // resolved by the same function: a token getter installed with
            // `setAuthTokenGetter()`, otherwise the token held — the session's,
            // refreshed first when it is about to expire, one set with
            // `setToken()`, or the `token` option. Resolving it separately is
            // how a host signing users in with its own provider got an
            // authenticated HTTP client and an anonymous socket.
            getAuthToken: () => transport.resolveToken(),
            onUnauthorized: () => onUnauthorized(),
            impersonate: options.impersonate,
            debug: options.debug
        });

        // The account the socket's server-side state belongs to. The server
        // re-scopes a socket's subscriptions and channel memberships when it
        // authenticates again (`rescopeClient`), but a change of account still
        // rebuilds the socket here: a fresh socket carries nothing the previous
        // account's socket held, so this does not depend on the server alone.
        let realtimeUid: string | null = auth.getSession()?.user?.uid ?? null;

        auth.onAuthStateChange((event, session) => {
            if (!ws) return;
            if (event === "SIGNED_OUT") {
                realtimeUid = null;
                // Not permanent: the client stays usable, and a later subscribe
                // should reconnect anonymously. It also drops what the socket
                // cached, so none of it is replayed to whoever comes next.
                ws.disconnect();
            } else if (event === "SIGNED_IN" || event === "TOKEN_REFRESHED" || event === "USER_UPDATED") {
                // `USER_UPDATED` included: a guest that becomes an account
                // keeps its uid and gets a token without the guest claim, and
                // a socket left on the guest's would be read as a guest by RLS
                // until the next refresh.
                const uid = session?.user?.uid ?? null;
                if (uid !== realtimeUid) {
                    // A different account — signed in over a session (which
                    // emits no SIGNED_OUT), or a visitor signing in. Rebuild
                    // the socket rather than re-authenticate it: a new socket
                    // starts with nothing on the server, authenticates as this
                    // account on open, and re-sends every live subscription and
                    // channel as it. Only when there was a socket, for the same
                    // reason as below.
                    realtimeUid = uid;
                    const hadSocket = ws.hasSocket;
                    ws.disconnect();
                    if (hadSocket) ws.ensureConnected();
                    return;
                }
                // Only re-authenticate a socket that already exists. Signing in
                // is not a request for realtime, and dialling here would undo
                // lazy connect for every app with a login. A socket opened
                // later authenticates itself from `getAuthToken` on open.
                //
                // With the token HTTP would now send: the session's, unless a
                // token getter is installed, which HTTP asks first.
                if (session?.accessToken && ws.hasSocket) {
                    const socket = ws;
                    transport.resolveToken()
                        .then((token) => (token && socket.hasSocket ? socket.authenticate(token) : undefined))
                        .catch(console.warn);
                }
            }
        });
    }

    /**
     * Suggest the closest known table key for a mistyped accessor.
     * Uses edit-distance-1 and prefix matching — no external dependency.
     */
    function suggestTable(prop: string, knownKeys: string[]): string | undefined {
        // Prefix match (e.g. "prod" → "products")
        const prefixMatch = knownKeys.find(k => k.startsWith(prop) || prop.startsWith(k));
        if (prefixMatch) return prefixMatch;

        // Edit-distance-1: deletions, insertions, substitutions, transpositions
        for (const key of knownKeys) {
            if (Math.abs(key.length - prop.length) > 1) continue;
            let diffs = 0;
            const longer = key.length >= prop.length ? key : prop;
            const shorter = key.length >= prop.length ? prop : key;
            if (longer.length === shorter.length) {
                // Same length: allow 1 substitution or 1 transposition
                for (let i = 0; i < longer.length; i++) {
                    if (longer[i] !== shorter[i]) {
                        // Check for transposition
                        if (
                            i + 1 < longer.length &&
                            longer[i] === shorter[i + 1] &&
                            longer[i + 1] === shorter[i]
                        ) {
                            diffs++;
                            i++; // skip next char (already accounted for)
                            if (diffs > 1) break;
                            continue;
                        }
                        diffs++;
                    }
                    if (diffs > 1) break;
                }
            } else {
                // Length differs by 1: allow 1 insertion/deletion
                let li = 0;
                let si = 0;
                while (li < longer.length) {
                    if (si < shorter.length && longer[li] === shorter[si]) {
                        si++;
                    } else {
                        diffs++;
                    }
                    li++;
                    if (diffs > 1) break;
                }
            }
            if (diffs <= 1) return key;
        }

        return undefined;
    }

    // Offline layer: wraps every table client with a read cache and a
    // write queue. Replay goes through *unwrapped* clients (the factory below)
    // so a failing replay can never re-queue itself.
    const offlineManager = options.offline
        ? new LazyOfflineManager(
            typeof options.offline === "object" ? options.offline : {},
            (slug) => createTableClient(transport, slug)
        )
        : undefined;

    if (offlineManager) {
        // Cache and queue are partitioned per user: cached rows are RLS-scoped
        // to whoever fetched them, and queued writes must replay as the user
        // who made them — a shared browser must never mix the two.
        //
        // Who that is, is not known until auth has restored the session or
        // found there is none. In cookie mode nothing is stored on the device,
        // so that takes the refresh request made on load; an expired stored
        // token takes one too, and may turn out to be refused. Until then the
        // manager has no scope, and everything offline waits. Reading the
        // missing session as "signed out" would queue the user's own writes
        // as the signed-out user's, which no sign-in replays; reading the
        // stored one as the answer would keep a refused session's user in
        // scope for a client that is signed out.
        offlineManager.holdScope();
        auth.onAuthStateChange((event, session) => {
            offlineManager.setScope(event === "SIGNED_OUT" ? undefined : session?.user?.uid);
        });
        void auth.isInitialized().then(() => {
            const uid = auth.getSession()?.user?.uid;
            // No session, and only because the server could not be asked:
            // with `keepLastUser`, the last user's data rather than the
            // signed-out user's. Never when the server answered.
            if (!uid && auth.restoreOutcome() === "unreachable" && offlineManager.keepsLastUser) {
                void offlineManager.resumeLastUser();
                return;
            }
            offlineManager.setScope(uid);
        });
        if (offlineManager.keepsLastUser) {
            // Once the connection is back, ask again — the restore on load
            // could not. Success announces the session, which confirms the
            // user (or switches to whoever it really is); a refusal means
            // there is no session, and the device is signed out.
            let confirming = false;
            const confirm = () => {
                if (confirming || auth.getSession()) return;
                confirming = true;
                auth.refreshSession().catch((error: unknown) => {
                    const refused = error instanceof CorabaseApiError
                        && error.status !== undefined && error.status >= 400 && error.status < 500;
                    if (refused && !auth.getSession()) offlineManager.setScope(undefined);
                }).finally(() => {
                    confirming = false;
                });
            };
            offlineManager.api.onStatusChange((status) => {
                if (status.online && status.unverifiedUser) confirm();
            });
            // A read made while unconfirmed reached the server — the
            // connection is back even when the status never said it was gone.
            offlineManager.onReachedUnconfirmed(confirm);
        }
    }

    /**
     * `setToken()` or `setAuthTokenGetter()` changed the credential HTTP
     * sends, and a socket may be open as whoever the previous one named.
     *
     * Rebuilt rather than re-authenticated, as on a change of account: a raw
     * token does not say whose it is, and a new socket carries nothing the
     * previous identity held — on the server or in this client's cache. It
     * authenticates on open with the token HTTP now sends and re-sends every
     * live subscription and channel as it. With no socket there is nothing to
     * do: one opened later authenticates itself.
     */
    function credentialChanged(): void {
        if (!ws?.hasSocket) return;
        ws.disconnect();
        ws.ensureConnected();
    }

    const tableClients = new Map<string, TableClient<Record<string, unknown>>>();
    let untypedWarned = false;

    function table(slug: string): TableClient<Record<string, unknown>> {
        if (!tableClients.has(slug)) {
            const inner = createTableClient(transport, slug, ws);
            tableClients.set(slug, offlineManager ? offlineManager.wrap(slug, inner) : inner);
        }
        return tableClients.get(slug)!;
    }

    /**
     * `client.batch()`, and `client.data.batch()` — the same function, so the
     * HTTP client's data layer is the `CorabaseSdkData` that `<Corabase>` and the
     * in-process `context.data` take.
     */
    const batch = async (operations: unknown[], batchOptions?: WriteOptions): Promise<BatchResult> => {
        if (!Array.isArray(operations)) {
            throw invalidBulkBody("batch expects an array of operations.");
        }
        // Answered locally rather than sent: an empty transaction is a
        // round trip that cannot do anything, and the server would have to
        // answer this same shape anyway.
        if (operations.length === 0) return { data: [], meta: { operations: 0 } };

        const headers: Record<string, string> = {};
        if (batchOptions?.idempotencyKey) headers["Idempotency-Key"] = batchOptions.idempotencyKey;
        if (batchOptions?.returning === false) headers.Prefer = "return=minimal";

        // `table` is typed as the generated accessor (`orderItems`),
        // the name `client.data.<accessor>` takes; the route resolves it by
        // slug (`order_items`). The dictionary is the one place that knows
        // both, so it is resolved here — and a name that is not an accessor
        // goes out as written, so a slug still works.
        const dictionary = options.tables;
        const wire = dictionary
            ? operations.map((operation) => {
                if (!operation || typeof operation !== "object") return operation;
                const name = (operation as { table?: unknown }).table;
                return typeof name === "string" && Object.hasOwn(dictionary, name)
                    ? { ...operation, table: dictionary[name] }
                    : operation;
            })
            : operations;

        return transport.request<BatchResult>("/data/_batch", {
            method: "POST",
            body: JSON.stringify({ operations: wire }),
            ...(Object.keys(headers).length > 0 ? { headers } : {})
        });
    };

    const dataTarget = { table, batch } as Record<string, unknown>;

    /**
     * Names the proxy never serves as a table: the ones promise and
     * serialisation machinery probe for (`then`, `toJSON`, React's
     * `$$typeof`), and everything a plain object inherits — so
     * `client.data.toString` is `Object.prototype.toString`, not a table
     * client, and `String(client.data)` is `"[object Object]"` rather than a
     * throw. `prop in tables` used to walk the prototype too, which is how
     * `toString` and `constructor` became "tables" under a dictionary.
     */
    const isProbedName = (prop: string) => prop === "then" || prop === "toJSON" || prop === "$$typeof";
    const isReservedName = (prop: string) => isProbedName(prop) || prop in Object.prototype;

    const dataProxy = new Proxy(dataTarget, {
        get(_target, prop: string | symbol) {
            if (prop === "table") {
                return table;
            }
            // Reserved, as `table` is, and before the dictionary: a
            // table whose accessor is `batch` is reached with
            // `data.table("batch")`.
            if (prop === "batch") return batch;
            if (typeof prop === "symbol") return undefined;
            if (isProbedName(prop)) return undefined;
            if (options.tables && Object.hasOwn(options.tables, prop)) {
                return table(options.tables[prop]);
            }
            if (prop in Object.prototype) return Reflect.get(_target, prop);
            if (options.tables) {
                // Strict mode: the developer supplied a typed dictionary,
                // so we know the full set of valid accessors.
                const knownKeys = Object.keys(options.tables);
                const suggestion = suggestTable(prop, knownKeys);
                const knownList = knownKeys.join(", ");
                let msg = `Unknown table accessor "${prop}". Known tables: ${knownList}.`;
                if (suggestion) msg += ` Did you mean "${suggestion}"?`;
                msg += ` Use data.table("<slug>") for dynamic slugs.`;
                throw new CorabaseClientError(msg, {
                    code: "UNKNOWN_TABLE",
                    details: { accessor: prop, known: knownKeys }
                });
            }
            // Untyped fallback: convert camelCase property names to snake_case slugs.
            // e.g. `companyMembers` → `company_members`
            const slug = toSnakeCase(prop);
            if (!untypedWarned) {
                untypedWarned = true;
                // Once per client, and it names everything needed to act:
                // which accessor, where it went, and the two fixes. A typed
                // client (`createCorabaseClient<Database>`) without the
                // dictionary compiles every accessor and 404s on any slug that
                // is not the accessor in snake_case.
                console.warn(
                    `[Corabase] Untyped data access detected: client.data.${prop} was sent to /data/${slug}, ` +
                    `its name in snake_case, because this client has no \`tables\` dictionary. ` +
                    `A table whose slug is not that (a kebab-case slug, a renamed accessor) answers 404. ` +
                    `With generated types, pass \`tables: tablesDictionary\` (from generated/sdk/database.types) ` +
                    `to createCorabaseClient(); a typed client needs it. Otherwise use client.data.table("<slug>").`
                );
            }
            return table(slug);
        },
        // `"posts" in client.data` answers what `get` serves: with a
        // dictionary, its own accessors; without one, any name that is not
        // reserved, since every such name reaches a table by its slug.
        has(_target, prop: string | symbol) {
            if (prop === "table" || prop === "batch") return true;
            if (typeof prop === "symbol") return false;
            if (isProbedName(prop)) return false;
            if (options.tables) return Object.hasOwn(options.tables, prop);
            return !isReservedName(prop);
        }
    });

    // `data` and `table` are typed by `DB`, which exists only at the type
    // level: at runtime the proxy resolves any accessor through the dictionary,
    // so nothing here can check them against a generated `Database`.
    type Result = CreateCorabaseClientResult<DB>;
    const target: Result = {
        auth,
        admin,
        cron,
        backups,
        schema,
        apiKeys,
        personalKeys,
        functions,
        rpc,
        push,
        storage,
        storageRegistry,
        createStorageSource,
        fetchStorageSources,
        ws,
        realtime: {
            /**
             * Join a broadcast/presence channel.
             *
             * Repeated calls with the same name return the same channel, so
             * separate components can attach handlers without each opening its
             * own membership — and `leave()` from one would otherwise silently
             * cut off the others.
             */
            channel: (name: string, options?: ChannelOptions): CorabaseRealtimeChannel => {
                // Being merely *unconnected* is not an error: the socket opens
                // on the first channel operation, which is the whole point of
                // asking for a channel before you use one. Having no socket at
                // all is, and there are two reasons for it — say which.
                if (!ws) {
                    throw new CorabaseClientError(
                        realtimeUnreachable
                            ? `Realtime is enabled but ${unreachableReason}`
                            : "Realtime is disabled on this client (realtime: false), so channels are unavailable.",
                        { code: "REALTIME_DISABLED" }
                    );
                }
                let existing = realtimeChannels.get(name);
                if (!existing) {
                    existing = new CorabaseRealtimeChannel(name, ws, options);
                    realtimeChannels.set(name, existing);
                } else if (options?.history) {
                    // Same object by name, so options on a later call have no
                    // new channel to apply to. Asking for history upgrades the
                    // one that exists rather than being quietly ignored — but
                    // never the reverse, so a caller that omits the option
                    // cannot switch it off under one that asked for it.
                    existing.enableHistory();
                }
                return existing;
            },
            setAffinity: (key: string | null) => ws?.setAffinity(key)
        },
        /**
         * Release every handle that can keep a process alive — see the
         * `close` docblock on the client interface.
         *
         * Safe to call when realtime was never started, safe when signed out,
         * and safe to call twice.
         */
        close: () => {
            // Channels hold presence heartbeat timers, which would otherwise
            // keep firing (and keep a Node process alive) after the socket
            // they publish over is gone.
            for (const channel of realtimeChannels.values()) void channel.leave();
            realtimeChannels.clear();
            // Permanent: nothing queued afterwards may redial and keep the
            // event loop alive, which is the reason this method exists.
            ws?.disconnect(true);
            // The offline retry timer is unref'd but the `online` listener is
            // not, and neither should outlive the client.
            offlineManager?.dispose();
            // The scheduled token refresh is a plain setTimeout up to a token
            // lifetime away, and not unref'd — so on Node it holds the event
            // loop open all by itself. Without this, closing a SIGNED-IN client
            // released the socket and the process still never exited, which is
            // the opposite of what this method exists to guarantee.
            auth.stopAutoRefresh();
        },
        setToken: (token: string | null) => {
            transport.setToken(token);
            credentialChanged();
        },
        setAuthTokenGetter: (getter: () => Promise<string | null>) => {
            transport.setAuthTokenGetter(getter);
            credentialChanged();
        },
        setOnUnauthorized: (handler: () => Promise<boolean>) => {
            onUnauthorized = handler;
        },
        resolveToken: transport.resolveToken,
        simulate: (simulation: AccessSimulation): CreateCorabaseClientResult<DB> => {
            // A data client and nothing more: no socket (the server honours
            // the headers over HTTP only), no offline store (simulated rows
            // must never land in the administrator's cache), no session of its
            // own — the token is this client's, asked for on every request, so
            // this client's session is the one that refreshes.
            const derived = createCorabaseClient<DB>({
                baseUrl: options.baseUrl,
                apiPath: options.apiPath,
                fetch: options.fetch,
                tables: options.tables,
                schemaVersion: options.schemaVersion,
                headers: { ...(options.headers ?? {}), ...simulationHeaders(simulation) },
                realtime: false,
                auth: { storage: createMemoryStorage(), persistSession: false, autoRefresh: false }
            });
            derived.setAuthTokenGetter(() => transport.resolveToken());
            derived.setOnUnauthorized(() => onUnauthorized());
            return derived;
        },
        baseUrl: transport.baseUrl,
        apiPath: transport.apiPath,
        table: table as Result["table"],
        call: async <T = unknown>(endpoint: string, payload?: unknown): Promise<T> => {
            const prefix = endpoint.startsWith("/") ? "" : "/";
            // The body, verbatim — the same thing `functions.invoke()` returns.
            //
            // This used to end `return res.data ?? (res as T)`, unwrapping a
            // top-level `data` key when it saw one. The docs present `call()`
            // as a shorthand for `invoke()`, which does not, so the two
            // returned *different values* for the one function that happens to
            // answer `{ data: … }` — and silently, since the unwrap only fires
            // on the shape it fires on. A caller who wants `.data` can write
            // it; a caller whose function legitimately returns a `data` field
            // could not get it back at all.
            //
            // For the same reason the body goes out whenever there is one, as
            // `invoke()` sends it: `false`, `0`, `""` and `null` are all bodies
            // a function can switch on, and a truthiness test sent none.
            return transport.request<T>(`${prefix}${endpoint}`, {
                method: "POST",
                body: payload !== undefined ? JSON.stringify(payload) : undefined
            });
        },
        batch,
        data: dataProxy as Result["data"],
        ...(offlineManager ? { offline: offlineManager.api } : {}),
    };

    return target;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CreateCorabaseClientOptions` in 0.39. */
export type { CreateCorabaseClientOptions as CreateRebaseClientOptions };
/** @deprecated Renamed to `CreateCorabaseClientResult` in 0.39. */
export type { CreateCorabaseClientResult as CreateRebaseClientResult };
/** @deprecated Renamed to `createCorabaseClient` in 0.39. */
export { createCorabaseClient as createRebaseClient };
