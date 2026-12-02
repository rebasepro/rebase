import type { SubscriptionAuthContext } from "./services/realtimeService";
import { BranchingUnsupportedError } from "./services/BranchService";
import { SQL_RESULT_BYTE_BUDGET, SqlResultTooLargeError } from "./services/sql-script";
import { effectiveSqlRole, sqlRoleRanAs } from "./PostgresBackendDriver";
import { assertReadRequestReadable } from "./services/read-field-access";
import { isNestedPath, resolveNestedPath } from "./services/nested-path";
import type { PostgresTableRegistry } from "./model/PostgresTableRegistry";
import type { RuntimeTable } from "./model/runtime-table";
import type { DataDriver, DeleteProps, FetchCollectionProps, TableDescriptor, FetchOneProps, SaveProps, TableMetadata, BranchInfo, AuthAdapter, DataRateLimitCaller, RealtimeProvider, RealtimeSocketOptions, WebSocketMessage } from "@corabase/types";
import type { SqlScriptResult, SqlStatementResult } from "@corabase/types";
import { deserializeFilter, redactSqlLiterals, relationOf, UnknownFilterOperatorError } from "@corabase/common";
import { budgetSendBuffers, reapSilentSockets, terminateIfBacklogged } from "./services/socket-liveness";
import { closerOf, noteServerClose, socketStats } from "./services/socket-stats";
import { DEFAULT_HEARTBEAT_INTERVAL_MS, HEARTBEAT_FRAME, LEGACY_SOCKET_OPT_IN_PARAM, SOCKET_OPT_IN_PARAM, helloFrame, requestedOptIns, startHeartbeats, type SocketOptIn } from "./socket-opt-ins";
import { ANONYMOUS_USER_ID, hasAdminRole, isSQLAdmin, isSchemaAdmin, resolveClientListLimit, ListLimitError, scopeGrants, scopesForRoles, type AccessModel, type AdminScope } from "@corabase/types";
import type { CallerCredential, User } from "@corabase/types";

import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { Server, IncomingMessage } from "http";
import type { Duplex } from "stream";
import { inspect } from "util";
import { extractUserFromToken, AccessTokenPayload, safeCompare, resolveRequireAuth, assertWriteRequestValid, assertFieldOpsValid, assertNoFieldOpsOnCreate, declaredErrorAnswer, RUNTIME_DEFAULT_MAX_BODY_SIZE, ApiError, resolveConflictTarget, assertNestedWriteAllowed, assertNoUserUpsert, assertUserCreationBodyValid, createUserThroughAuthTable, isAuthTable, assertRelationReadScopes, assertRelationWriteScopes, type NestedWriteKind, type ServedTable } from "@corabase/server";
import { logger, getAccessModel, decideImpersonation, isDatabaseUnreachable, DATABASE_UNAVAILABLE_MESSAGE, type ImpersonationCredential } from "@corabase/server";

/**
 * What this socket calls on the realtime side, and all of it.
 *
 * One `RealtimeService`, or — on a project with several realtime-capable
 * sources — the routed composite over them (`createRoutedRealtimeService`).
 * The parameter used to be typed as the one implementation and the composite
 * was cast to it, so when `AUTHENTICATE` began calling `rescopeClient`, which
 * the composite never had, nothing failed until every multi-source sign-in
 * answered INTERNAL_ERROR. Declared here, by the caller, so what is handed in
 * is checked against what is called.
 */
export interface SocketRealtimeService {
    addClient(clientId: string, ws: WebSocket): void;
    rescopeClient(clientId: string, authContext: SubscriptionAuthContext): Promise<void>;
    handleClientMessage(clientId: string, message: WebSocketMessage, authContext?: SubscriptionAuthContext): Promise<void> | void;
    /**
     * What the client opted into when it opened the socket (see
     * `socket-opt-ins.ts`). Optional: a service that sends nothing that
     * depends on one need not hear about them.
     */
    setClientOptIns?(clientId: string, optIns: ReadonlySet<SocketOptIn>): void;
    /**
     * What a socket is in and what it was pushed, for the line its close
     * logs. Optional: without it the line names no channels.
     */
    describeClient?(clientId: string): { channels: string[]; framesOut: number; bytesOut: number };
}

/** How many channel names a socket's close line lists; the count is always there. */
const LOGGED_CHANNELS = 5;

/**
 * Narrow a bootstrapper's realtime provider to what the socket calls.
 *
 * The provider arrives typed as the engine-agnostic `RealtimeProvider`, which
 * declares none of the client-connection methods. Checked rather than cast, so
 * a provider missing one refuses at boot, naming it, instead of on a client's
 * first frame.
 */
export function socketRealtimeMissing(provider: RealtimeProvider): string[] {
    return (["addClient", "rescopeClient", "handleClientMessage"] as const)
        .filter((method) => !(method in provider) || typeof Reflect.get(provider, method) !== "function");
}

export function isSocketRealtimeService(provider: RealtimeProvider): provider is RealtimeProvider & SocketRealtimeService {
    return socketRealtimeMissing(provider).length === 0;
}

/** What a script run says besides its rows, which an `EXECUTE_SQL` answer carries as `result`. */
function scriptDescription({ rows: _rows, statements, ...description }: SqlScriptResult): Omit<SqlScriptResult, "rows" | "statements"> & {
    statements?: (Omit<SqlStatementResult, "rows"> & { rows?: SqlStatementResult["rows"] })[];
} {
    if (!statements) return description;
    // The last statement's rows are the top level's, already in `result`:
    // sent once, and put back by the client (`readSqlScriptResult`).
    return {
        ...description,
        statements: statements.map((statement, index) => {
            if (index < statements.length - 1) return statement;
            const { rows: _lastRows, ...rest } = statement;
            return rest;
        })
    };
}

/** Minimal subset of CorabaseAuthConfig used by the WebSocket layer. */
interface WsAuthConfig {
    requireAuth?: boolean;
    jwtSecret?: string;
    /**
     * Same static server-to-server secret the HTTP middleware accepts. Without
     * it here, a service key authenticates over HTTP but not over the socket —
     * so any SDK client using one (scripts, cron, server-to-server) connects,
     * fails realtime auth with "jwt malformed", and silently gets no events.
     */
    serviceKey?: string;
}

/**
 * Normalized user identity for WebSocket sessions.
 */
interface WsUserIdentity {
    uid: string;
    roles: string[];
    isAdmin: boolean;
    /**
     * What this session may do, when its credential narrows its person — an
     * API key. Absent for a person's own session, who holds what their roles
     * hold.
     */
    scopes?: string[];
    /**
     * Whether this session is a guest — anonymous sign-in rather than an
     * account. Read from the token, because a socket has no request to look
     * anything up on and every refetch it triggers needs the same principal the
     * initial HTTP fetch had. Required, so every way of signing in has to say:
     * the adapter path left it out, and its guests were accounts.
     */
    isAnonymous: boolean;
    /**
     * The token's custom claims, for the same reason `isAnonymous` is here: a
     * socket has no request to look anything up on, and every refetch it
     * triggers has to evaluate the same policies against the same principal.
     * A tenancy policy reads a claim.
     */
    claims?: Record<string, unknown>;
    /**
     * The administrator this session acts for, when it authenticated with
     * `impersonate`: every other field is then the impersonated user's.
     */
    impersonator?: string;
    /**
     * The API key this session authenticated with: its frames count in the
     * key's own rate-limit bucket, at the key's own `rate_limit`, as its HTTP
     * requests do.
     */
    apiKey?: { id: string; rate_limit: number | null };
    /**
     * The same key as collection callbacks are told about it
     * (`context.credential`), so a write frame made with a personal key can be
     * told from its owner's own session.
     */
    credential?: CallerCredential;
}

/**
 * The uid the service key authenticates as, here and through the built-in
 * auth adapter — which is how the socket tells that credential apart from a
 * person's session.
 */
const SERVICE_KEY_UID = "service";

/**
 * The `id`s of the built-in auth adapter (`createBuiltinAuthAdapter` in
 * `@corabase/server`): its name, and its name before the rename to Corabase.
 */
const BUILTIN_AUTH_ADAPTER_IDS: ReadonlySet<string> = new Set(["corabase-builtin", "rebase-builtin"]);

interface ClientSession {
    ws: WebSocket;
    user?: WsUserIdentity;
    authenticated: boolean;
    /**
     * The credential `user` was resolved from, kept so the identity can be
     * re-read: every frame asks again, and so does the sweep for a socket
     * that only listens. See `recheckIdentity`.
     */
    credential?: string;
    /**
     * The uid `AUTHENTICATE` asked to act as, kept beside the credential so
     * every re-check decides the impersonation again — a demoted
     * administrator, or a disabled target, ends the session.
     */
    impersonate?: string;
    /** When `user` was last confirmed against the credential, in ms. */
    checkedAt: number;
    /** After a check the auth store could not answer: no channel frame asks again before this, in ms. */
    recheckAfter?: number;
    /** Ends the session the instant the credential expires. */
    expiryTimer?: ReturnType<typeof setTimeout>;
    /** Sliding window message counter for rate limiting */
    messageCount: number;
    messageWindowStart: number;
    /** The same window, counted separately for channel frames. */
    channelMessageCount: number;
    channelWindowStart: number;
    /**
     * How many more fetching realtime frames this socket may send before
     * they count in its caller's data bucket, and when that was last topped
     * up. See {@link SOCKET_FETCH_ALLOWANCE}.
     */
    fetchAllowance: number;
    fetchAllowanceAt: number;
}


/** Maximum messages per client per window */
const WS_RATE_LIMIT = 2000;
/** Rate limit window in milliseconds (60 seconds) */
const WS_RATE_WINDOW_MS = 60_000;

/**
 * Channel frames get their own budget, because they are a different workload.
 *
 * 2000/minute is 33/second, which is generous for queries and subscriptions and
 * an order of magnitude below what the documented channel idiom asks for: the
 * capacity note in `docs/backend/realtime.md` uses 60 fps cursor movement as
 * its worked example, and the presence idiom re-`track()`s on every move, so
 * one client sustaining that sends ~120 frames/second — 7200 a minute. Sharing
 * one counter meant the cursor stream ate the query budget and then froze for
 * the rest of the window.
 *
 * The number is sized to that documented workload and nothing more; it is not
 * a considered product limit (see `docs/channel-authorization.md`).
 */
const WS_CHANNEL_RATE_LIMIT = 7200;

/**
 * Realtime frames that read the database as they arrive: a subscription's
 * first frame is a fetch and a count, run as the subscriber, and a history
 * request reads the channel's retained messages. Each is a data request by
 * another name, and counts in the caller's data bucket like a
 * `FETCH_COLLECTION` — past the socket's own allowance.
 */
const FETCHING_REALTIME_TYPES = new Set(["subscribe_collection", "subscribe_one", "channel_history"]);

/**
 * How many fetching realtime frames one socket may send without counting them
 * in its caller's data bucket: at least as many as a socket may hold
 * subscriptions, so a reconnect that re-subscribes everything it held is
 * never refused, and never spends the budget the person's next request needs.
 * The default data bucket is 1,000 requests per 15 minutes, so counting a
 * reconnect against it would have refused most of one, or locked the person
 * out of the data API until the window turned.
 */
const SOCKET_FETCH_ALLOWANCE = 1000;

/**
 * How long a spent allowance takes to come back in full, in ms — the data
 * API's default window. A socket churning subscriptions gets its allowance
 * once, and then this much a quarter-hour; past that, every subscribe is a
 * request in its person's bucket, which their HTTP requests and other sockets
 * share.
 */
const SOCKET_FETCH_ALLOWANCE_REFILL_MS = 15 * 60_000;

/**
 * The largest frame a socket that has not authenticated may send, in bytes.
 *
 * All such a socket can usefully say is `AUTHENTICATE` with a token — a few
 * KiB with custom claims — and everything else is answered `UNAUTHORIZED`.
 * Without this, each of those answers came after the whole frame was buffered,
 * stringified and parsed, up to the body limit: a handful of connections that
 * never signed in could hold the process's memory. A larger frame closes the
 * socket with 1009 before it is read.
 */
const MAX_UNAUTHENTICATED_FRAME_BYTES = 64 * 1024;

/**
 * How often a socket that only listens has its identity re-read, in ms.
 *
 * A socket that sends frames is re-checked before each one, as an HTTP request
 * is; a socket that only receives pushes sends none, so without this a
 * subscription opened by an identity that has since signed out everywhere, been
 * demoted or deleted went on receiving rows as that identity for as long as the
 * connection lasted.
 */
const DEFAULT_IDENTITY_RECHECK_MS = 30_000;

/**
 * How many auth-store lookups the sweep runs at once. It shares the pool with
 * every REST request — 20 connections by default — so it takes a few of them,
 * however many sockets are due: 5,000 sockets at ~0.3 ms a lookup is under
 * half a second of sweep, rather than a burst that held the whole pool.
 */
const IDENTITY_SWEEP_CONCURRENCY = 4;

/**
 * Channel frames are re-checked at most this often, in ms. They are the
 * high-rate traffic (see `WS_CHANNEL_RATE_LIMIT`): a database read for every
 * cursor position would make realtime presence the busiest query a backend
 * runs, for a window no wider than this.
 *
 * At one second a busy backend's channel traffic was its busiest query all the
 * same: a socket that answers a ping every few seconds and sends a state now
 * and then is checked on nearly every frame, so 800 game sockets were several
 * hundred auth lookups a second on the shared pool, and the lookups were what
 * starved it (a load test of 100 rooms). Five seconds keeps a revocation's reach
 * well inside the idle sweep's 30 s while taking that traffic down fivefold.
 */
const CHANNEL_RECHECK_MIN_MS = 5_000;

/**
 * How long a channel frame is still honoured on the strength of a successful
 * check, in ms, while the auth store cannot answer.
 *
 * A lookup that fails because the database is busy (the pool's acquire
 * timeout, a statement timeout) says nothing about the identity, yet dropping
 * the frame lost a join or a broadcast without the client knowing to resend it,
 * and every following frame asked again, adding to the load that made it fail.
 * Within this window of the last confirmed check, a channel frame goes through
 * and the next check waits {@link CHANNEL_RECHECK_MIN_MS}; past it, the frame
 * is refused as before. Data frames get no grace: they read the database anyway.
 */
const CHANNEL_STALE_GRACE_MS = 60_000;

/**
 * The close code for a socket whose identity ended: signed out, revoked,
 * demoted out of existence, deleted or expired. In the 4000–4999 range the
 * protocol leaves to applications. The SDK reconnects and authenticates with
 * whatever session it holds now — a refreshed token, or none.
 */
export const SESSION_ENDED_CLOSE_CODE = 4001;

/**
 * The close code for a socket refused because its user already holds
 * `REALTIME_MAX_SOCKETS_PER_USER` sockets on this server. The SDK reconnects
 * with backoff, so a tab refused this way gets in once another one closes.
 */
export const TOO_MANY_SOCKETS_CLOSE_CODE = 4002;

/**
 * What a socket counts against under `REALTIME_MAX_SOCKETS_PER_USER`: the
 * credential that opened it. That is the user it signed in as; for an API key,
 * that key; and for an administrator impersonating someone, the administrator.
 *
 * A key acts as the account that made it, and a fleet of workers holding
 * sockets under its keys counted against that account's ceiling, locking out
 * its people and each other; each key is a credential of its own, with its own
 * ceiling. An impersonating socket counted against the user it acts as: an
 * administrator checking on someone spent that person's places, and could
 * hold any number of sockets by spreading them over users. It is the
 * administrator's traffic, as its rate-limit bucket already says.
 */
function socketCeilingBucket(user: Pick<WsUserIdentity, "uid" | "apiKey" | "impersonator">): string {
    if (user.impersonator) return `user:${user.impersonator}`;
    return user.apiKey ? `key:${user.apiKey.id}` : `user:${user.uid}`;
}

/**
 * When a JWT expires, in ms, or undefined for a credential that is not one
 * (an API key, the service key, an adapter's opaque token).
 *
 * Read without verifying, and only ever for a token that was verified a moment
 * ago by the same request: the signature is not in question, only the instant.
 */
function jwtExpiryMs(token: string): number | undefined {
    const parts = token.split(".");
    if (parts.length !== 3) return undefined;
    try {
        const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        if (typeof claims !== "object" || claims === null || !("exp" in claims)) return undefined;
        return typeof claims.exp === "number" ? claims.exp * 1000 : undefined;
    } catch {
        return undefined;
    }
}

/**
 * A socket's identity, asked again: still honoured, ended, or not answerable
 * right now — with the refusal that says why.
 */
type IdentityCheck = "live" | "ended" | { unavailable: { code: string; message: string } };

/**
 * The refusal for an auth store that could not answer, as the HTTP doors give
 * it: the 503 the store's own error declares (`DATABASE_UNAVAILABLE`,
 * `ROLE_LOOKUP_FAILED`), else the database unreachable when that is what the
 * error says, else the lookup failing.
 */
function storeUnavailableAnswer(error: unknown): { code: string; message: string } {
    const declared = declaredErrorAnswer(error);
    if (declared && declared.status === 503) return { code: declared.code, message: declared.message };
    if (isDatabaseUnreachable(error)) return { code: "DATABASE_UNAVAILABLE", message: DATABASE_UNAVAILABLE_MESSAGE };
    return { code: "ROLE_LOOKUP_FAILED", message: "Could not verify your permissions. Please try again." };
}

/** Everything about an identity that decides what its frames may do. */
function identityFingerprint(user: WsUserIdentity): string {
    return JSON.stringify([user.uid, [...user.roles].sort(), user.isAdmin, user.isAnonymous, user.scopes ?? null, user.claims ?? null, user.apiKey ?? null]);
}

/** Frames counted against the channel budget rather than the general one. */
const CHANNEL_MESSAGE_TYPES = new Set([
    "join_channel",
    "leave_channel",
    "broadcast",
    "presence_track",
    "presence_untrack",
    "presence_state",
    "channel_history"
]);

/**
 * WebSocket message types on the admin plane, and the scope each needs.
 *
 * Exported so the test can READ it. A privileged verb added without a scope
 * check is what this list exists to make impossible: `PUBLIC_TYPES` below is
 * its counterpart, and a test asserts that every `case` this file handles
 * appears in exactly one of the two — so a verb added to neither fails rather
 * than defaulting to reachable.
 *
 * All of these run on the owner connection, outside RLS. `database:read`
 * covers the catalogue — including `FETCH_APPLICATION_ROLES`, which runs
 * `SELECT DISTINCT unnest(roles)` over the users table — and
 * `database:write` covers running SQL and creating or deleting branches.
 */
export const ADMIN_PLANE_TYPES: ReadonlyMap<string, AdminScope> = new Map<string, AdminScope>([
    ["EXECUTE_SQL", "database:write"],
    // Stops a console run of the same socket, which `EXECUTE_SQL` started.
    ["CANCEL_SQL", "database:write"],
    ["CREATE_BRANCH", "database:write"],
    ["DELETE_BRANCH", "database:write"],
    ["FETCH_DATABASES", "database:read"],
    ["FETCH_ROLES", "database:read"],
    ["FETCH_APPLICATION_ROLES", "database:read"],
    ["FETCH_UNMAPPED_TABLES", "database:read"],
    ["FETCH_TABLE_METADATA", "database:read"],
    ["FETCH_CURRENT_DATABASE", "database:read"],
    ["LIST_BRANCHES", "database:read"]
]);

/**
 * The data scope each data verb needs, for a session whose credential narrows
 * it. A person's own session holds the whole data plane; RLS decides its rows.
 */
const DATA_VERB_SCOPES: ReadonlyMap<string, string> = new Map([
    ["FETCH_COLLECTION", "data:read"],
    ["FETCH_ONE", "data:read"],
    ["COUNT", "data:read"],
    ["CHECK_UNIQUE_FIELD", "data:read"],
    ["subscribe_collection", "data:read"],
    ["subscribe_one", "data:read"],
    ["SAVE", "data:write"],
    ["DELETE", "data:delete"]
]);

/**
 * Message types deliberately reachable by a non-admin session.
 *
 * Data operations, gated per row by RLS and per request by the same write
 * checks the REST layer applies — not by this list. It exists so that "which
 * bucket is this verb in" is a question with an answer for every verb, and
 * adding one without answering it is a test failure.
 */
export const PUBLIC_TYPES = new Set([
    "FETCH_COLLECTION",
    "FETCH_ONE",
    "COUNT",
    "SAVE",
    "DELETE",
    "CHECK_UNIQUE_FIELD"
]);

/**
 * Refuse a path whose collection — its first segment, for a nested path — this
 * server does not have, with the answer REST gives (`NOT_FOUND`).
 */
function assertKnownCollection(
    registry: Pick<PostgresTableRegistry, "tableNamed"> | undefined,
    path: unknown
): void {
    if (!registry || typeof path !== "string") return;
    const root = path.split("/").find(segment => segment !== "");
    if (root !== undefined && !registry.tableNamed(root)) {
        throw ApiError.notFound(`Unknown table '${root}'.`);
    }
}

/**
 * Recursively extract the deepest error message from an error's cause chain (e.g., Drizzle wrapping a PG error).
 */
function extractErrorMessage(error: unknown): string {
    if (!error) return "Unknown error";
    if (error instanceof Error) {
        if ("cause" in error && error.cause) {
            return extractErrorMessage(error.cause);
        }
        return error.message;
    }
    if (typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string") {
        return (error as { message: string }).message;
    }
    return String(error);
}

/**
 * Who a socket reads and writes as, for its request frames and its
 * subscriptions alike.
 *
 * One answer because there were two, and they disagreed about guests. The
 * subscriptions carried the session's `isAnonymous`; the request frames wrote
 * `false` for every signed-in session, so a guest read and wrote as an account
 * through `FETCH_*`, `SAVE` and `DELETE` while its subscriptions did not. And a
 * socket with no session was a guest on the request frames (`true`) but not on
 * its subscriptions or over REST: an unauthenticated caller is not a guest
 * session.
 */
function sessionAuthContext(session: ClientSession | undefined): SubscriptionAuthContext {
    if (!session?.user) {
        return { uid: ANONYMOUS_USER_ID, roles: ["anon"], isAnonymous: false };
    }
    return {
        uid: session.user.uid,
        roles: session.user.roles ?? [],
        isAnonymous: session.user.isAnonymous === true,
        // A tenancy policy reads a claim, so a frame without them answers
        // from the tenant of nobody.
        ...(session.user.claims ? { claims: session.user.claims } : {})
    };
}

/**
 * Everything a session may do: its credential's scopes, or what its roles hold
 * in `model` — the backend's access model.
 */
function sessionScopes(session: ClientSession | undefined, model: AccessModel): string[] {
    if (!session?.user) return [];
    return session.user.scopes ?? scopesForRoles(session.user.roles, model);
}

/**
 * The collection a data frame addresses, for a narrowed session's scope check.
 * A nested path (`authors/1/posts`) answers undefined: its target is a
 * relation's, not a slug on the wire, so only an unqualified scope covers it.
 */
function frameCollection(type: string, payload: unknown): string | undefined {
    if (typeof payload !== "object" || payload === null) return undefined;
    let path: unknown = "path" in payload ? payload.path : undefined;
    if (type === "DELETE" && "row" in payload && typeof payload.row === "object" && payload.row !== null && "path" in payload.row) {
        path = payload.row.path;
    }
    if (typeof path !== "string" || path === "" || isNestedPath(path)) return undefined;
    return path;
}

/**
 * A URL path with its trailing `/` dropped, so `/app` and `/app/` are one
 * path — and `/` stays `/`.
 */
function normalizeSocketPath(path: string): string {
    const withLeadingSlash = path.startsWith("/") ? path : `/${path}`;
    const trimmed = withLeadingSlash.replace(/\/+$/, "");
    return trimmed === "" ? "/" : trimmed;
}

/** The path an upgrade request asks for, without its query. */
function upgradePathOf(request: IncomingMessage): string {
    const url = request.url ?? "/";
    const queryAt = url.indexOf("?");
    return normalizeSocketPath(queryAt === -1 ? url : url.slice(0, queryAt));
}

/**
 * Answer an upgrade nobody will take with a plain HTTP 404 and close it, so
 * the client sees a refusal instead of a socket that never opens.
 */
function refuseUpgrade(socket: Duplex): void {
    if (!socket.writable) {
        socket.destroy();
        return;
    }
    // Destroyed once the answer is flushed — destroying straight away could
    // drop it, and the client would read a reset instead of the 404.
    socket.once("finish", () => socket.destroy());
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}

/** A frame's size in bytes, however `ws` delivered it. */
/** One query parameter of a socket's upgrade URL, cut to a length a log line can carry. */
function socketQueryParam(url: string | undefined, name: string): string | undefined {
    if (!url) return undefined;
    const query = url.indexOf("?");
    if (query === -1) return undefined;
    return new URLSearchParams(url.slice(query + 1)).get(name)?.slice(0, 80) ?? undefined;
}

function frameBytes(data: RawData): number {
    if (Array.isArray(data)) return data.reduce((total, chunk) => total + chunk.length, 0);
    return data.byteLength;
}

/**
 * Where a connection comes from, as the data API's rate limiter reads an
 * address: the upgrade request's headers (believed only as far as proxies are
 * declared) and the socket's own address.
 */
function connectionOrigin(request: IncomingMessage | undefined): Omit<DataRateLimitCaller, "uid"> {
    return {
        header: (name) => {
            const value = request?.headers[name];
            return Array.isArray(value) ? value.join(", ") : value;
        },
        socketAddress: request?.socket?.remoteAddress
    };
}

/**
 * A request frame with its `filter` decoded by the codec every other door uses.
 *
 * REST, MCP and the in-process SDK read `where` through `deserializeFilter`,
 * so `{ title: ["foo", "bar"] }` is an implicit `in` and `["!!", "x"]` is
 * refused by name. The socket handed the frame's filter to the driver raw,
 * which read the first element as an operator: one filter, two meanings,
 * depending on the transport. A typed `[op, value]` tuple decodes to itself.
 */
function withDecodedFilter(request: FetchCollectionProps): FetchCollectionProps {
    if (!request?.filter) return request;
    try {
        return { ...request, filter: deserializeFilter(request.filter) };
    } catch (e) {
        if (e instanceof UnknownFilterOperatorError) throw ApiError.badRequest(e.message, e.code, e.details);
        throw e;
    }
}

/**
 * What the socket calls on its driver: the data methods every driver has, the
 * registry it resolves paths with, and `withAuth` for a delegate scoped to the
 * session's identity. `PostgresBackendDriver` is one; naming only these lets a
 * test hand in a typed fake instead of casting a partial object to the class.
 */
export type SocketDataDriver = DataDriver & {
    readonly registry?: PostgresTableRegistry;
    withAuth?(user: User): Promise<DataDriver>;
};

/**
 * `options` carry the data API's limits, for the same rows reached through this door:
 * frames larger than its body limit close the socket with 1009 before they are
 * read, and every data frame counts in the caller's data-API bucket — the one
 * their HTTP requests count in — rather than only in a budget per connection,
 * which a caller multiplied by opening more.
 */
export function createPostgresWebSocket(
    server: Server,
    realtimeService: SocketRealtimeService,
    driver: SocketDataDriver,
    authConfig?: WsAuthConfig,
    authAdapter?: AuthAdapter,
    options?: RealtimeSocketOptions
) {
    // Session map scoped to this factory invocation — prevents stale sessions
    // leaking across hot reloads or multiple factory calls.
    const clientSessions = new Map<string, ClientSession>();

    /** The sockets that opted into heartbeats — see `socket-opt-ins.ts`. */
    const heartbeatSockets = new Set<WebSocket>();
    const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    /** How many sockets one identity may hold here; unset is no ceiling. See `REALTIME_MAX_SOCKETS_PER_USER`. */
    const maxSocketsPerUser = options?.maxSocketsPerUser;

    const isProduction = process.env.NODE_ENV === "production";
    /**
     * Debug tracing for this socket.
     *
     * Through `logger.debug`, not `console.debug`. A bare console call sits
     * outside the one level system, so `LOG_LEVEL=warn` — a line the scaffold's
     * own `.env.example` ships — silenced every structured line in the process
     * and left these ones printing; the deletion of the old `console.debug`
     * override is what exposed that. It also skipped the redactor, and the
     * extras these calls carry are rows.
     *
     * The production guard stays on top of the level gate rather than being
     * replaced by it: these lines trace requests and their payloads, and
     * `LOG_LEVEL=debug` on a deployment is not consent to put a user's row on
     * stdout.
     */
    const wsDebug = (message: string, ...extras: unknown[]) => {
        if (isProduction) return;
        if (extras.length === 0) logger.debug(message);
        else logger.debug(message, { details: extras.length === 1 ? extras[0] : extras });
    };
    // `ws` defaults to 100 MiB. The data API refuses a body over its limit
    // before any handler runs; this is the same limit, enforced by `ws` while
    // it reads the frame. `0` is "none" to both.
    const maxPayload = options?.maxPayload ?? RUNTIME_DEFAULT_MAX_BODY_SIZE;
    const wss = new WebSocketServer({ noServer: true, maxPayload: maxPayload > 0 ? maxPayload : 0 });

    wss.on("error", (err: Error) => {
        logger.error("❌ [WebSocket Server] Error", { error: err });
    });

    // The host's `http.Server` is shared, so this socket takes the upgrades
    // on its own path and no others. Given the server, `ws` would claim every
    // upgrade on it — and refuse a path it was not given with a 400 — so a
    // host's own WebSocket on `/chat` had both servers answering one socket.
    //
    // An upgrade to another path is left alone for whichever listener it is
    // for. When this listener is the only one, nothing else will answer it,
    // so it is refused rather than left open until the client gives up. A
    // dispatcher that lifts this listener off and calls it for the upgrades
    // it does not claim itself (the cloud control plane does) is then the
    // only listener, and gets the same refusal.
    const socketPath = normalizeSocketPath(options?.path ?? "/");
    // The backend this socket belongs to, entered for each connection and each
    // frame, so a hook a frame reaches — `afterRead`, `beforeSave`, a publish —
    // sees that backend as `corabase`, as it does over REST. The events arrive
    // in the context the HTTP connection was accepted in, which is no
    // backend's: with two backends in one process a hook on B's socket wrote
    // to the process default's database, or threw "not initialized".
    const runInScope = options?.runInScope;
    const inBackendScope = <A extends unknown[], R>(listener: (...args: A) => R) =>
        runInScope ? (...args: A): R => runInScope(() => listener(...args)) : listener;
    const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (upgradePathOf(request) !== socketPath) {
            if (server.listenerCount("upgrade") <= 1) refuseUpgrade(socket);
            return;
        }
        wss.handleUpgrade(request, socket, head, inBackendScope((client: WebSocket) => wss.emit("connection", client, request)));
    };
    if (typeof server.on === "function") {
        server.on("upgrade", onUpgrade);
        wss.on("close", () => server.off("upgrade", onUpgrade));
    }

    // The same predicate the HTTP data routes use, from the same function —
    // this socket is the other enforcement point for one product decision, and
    // while it computed the answer itself it computed a different one. See
    // `resolveRequireAuth` for what its local copy got wrong and why a `false`
    // here grants access rather than skipping a check.
    const requireAuth = !!authAdapter || resolveRequireAuth(authConfig);

    // The backend's own keys and roles, as the server passes them; a socket
    // built by hand without them answers for the process default.
    const verifySessionToken = options?.verifyAccessToken ?? extractUserFromToken;
    const accessModel = (): AccessModel => options?.accessModel ?? getAccessModel();

    if (requireAuth && !authAdapter && !authConfig?.jwtSecret && !authConfig?.serviceKey) {
        logger.warn(
            "🔐 [WebSocket Server] Authentication is required but no adapter, jwtSecret or " +
            "serviceKey is configured — no client can complete AUTH, so every realtime " +
            "message will be refused with UNAUTHORIZED."
        );
    }

    /**
     * Who a credential is, now: the same verification `AUTHENTICATE` runs, so
     * re-asking it later answers what signing in would answer. A refusal is a
     * value; a store that cannot answer throws.
     */
    async function resolveCaller(token: string): Promise<{ user: WsUserIdentity; credential: ImpersonationCredential } | { refused: string; apiKey?: true; code?: string }> {
        if (token.startsWith("rk_")) {
            // An API key: the same verification the HTTP middlewares run, so a
            // key means one thing on both — revoked or expired included.
            const resolved = options?.resolveApiKey ? await options.resolveApiKey(token) : undefined;
            if (!resolved || !("uid" in resolved)) {
                return { refused: resolved?.message ?? "API keys are not enabled on this server", apiKey: true };
            }
            return {
                credential: "api-key",
                user: {
                    uid: resolved.uid,
                    roles: resolved.roles,
                    isAdmin: hasAdminRole(resolved.roles),
                    isAnonymous: false,
                    scopes: resolved.scopes,
                    ...(resolved.apiKey ? { apiKey: { id: resolved.apiKey.id, rate_limit: resolved.apiKey.rate_limit } } : {}),
                    ...(resolved.apiKey?.name !== undefined && resolved.apiKey.kind !== undefined
                        ? { credential: { kind: resolved.apiKey.kind, id: resolved.apiKey.id, name: resolved.apiKey.name } }
                        : {})
                }
            };
        }

        if (authAdapter) {
            // Custom auth, Clerk, the built-in auth — anything that is an
            // adapter. One that throws could not answer (its store is
            // unreachable); that is not a refusal, and the caller decides
            // what a question nobody could answer means.
            //
            // The built-in adapter is asked through `verifyRequest`: the same
            // judgement as its `verifyToken`, which answers a refusal with
            // null, but thrown as the 401 that says why — `SESSION_REVOKED`,
            // `ACCOUNT_DISABLED`. So a refused session is refused here in the
            // words the HTTP routes use for the same token, and the SDK reads
            // it as they do. Its 503 is still a throw: the store could not
            // answer.
            const builtIn = BUILTIN_AUTH_ADAPTER_IDS.has(authAdapter.id);
            let adapterUser: Awaited<ReturnType<AuthAdapter["verifyRequest"]>>;
            try {
                adapterUser = authAdapter.verifyToken && !builtIn
                    ? await authAdapter.verifyToken(token)
                    : await authAdapter.verifyRequest(new Request("http://localhost/_ws_auth", {
                        headers: { Authorization: `Bearer ${token}` }
                    }));
            } catch (error) {
                const declared = builtIn ? declaredErrorAnswer(error) : undefined;
                if (declared?.status === 401) return { refused: declared.message, code: declared.code };
                throw error;
            }
            if (!adapterUser) return { refused: "Invalid or expired token" };
            return {
                // The built-in adapter verifies the service key as its own
                // identity rather than as a person.
                credential: adapterUser.uid === SERVICE_KEY_UID ? "service-key" : "session",
                user: {
                    uid: adapterUser.uid,
                    roles: adapterUser.roles,
                    isAdmin: adapterUser.isAdmin,
                    // Read, as the JWT path reads it: dropped here, a guest
                    // signed in through an adapter subscribed as an account.
                    // Absent from an adapter with no such concept, and absent
                    // reads as "not a guest".
                    isAnonymous: adapterUser.isAnonymous === true,
                    // Kept, as the JWT branch keeps them: the built-in auth is
                    // an adapter, so dropping them here left every
                    // claim-tenanted collection with no tenant on the socket.
                    ...(adapterUser.claims ? { claims: adapterUser.claims } : {}),
                    // Kept, as the HTTP routes keep them (`verifyCredential`
                    // reads `user.scopes` before the roles): an adapter that
                    // names what a session may do — an admin scope for a role
                    // other than `admin`, or a narrower set — meant it on HTTP
                    // only, and its people's admin-plane frames came back
                    // SCOPE_MISSING.
                    ...(adapterUser.scopes ? { scopes: [...adapterUser.scopes] } : {})
                }
            };
        }

        if (authConfig?.serviceKey && safeCompare(token, authConfig.serviceKey)) {
            // Service key: a static secret, not a JWT. Checked before
            // verification, mirroring the HTTP middleware — verifying it as a
            // JWT can only ever fail.
            return { credential: "service-key", user: { uid: SERVICE_KEY_UID, roles: ["admin"], isAdmin: true, isAnonymous: false } };
        }

        // Standard JWT path: the signature and the expiry, nothing more —
        // there is no account store on this path to ask. Verified with the
        // backend's own keys when the server handed them over.
        const jwtPayload = await verifySessionToken(token);
        if (!jwtPayload) return { refused: "Invalid or expired token" };
        return {
            credential: "session",
            user: {
                uid: jwtPayload.uid,
                roles: jwtPayload.roles ?? [],
                isAdmin: hasAdminRole(jwtPayload.roles ?? []),
                isAnonymous: jwtPayload.isAnonymous === true,
                claims: jwtPayload.claims
            }
        };
    }

    /**
     * Who this socket runs as: its caller, or — when it asked to `impersonate`
     * — the user it named, by the same decision the data API takes for
     * `x-corabase-impersonate`. A refusal carries the code to answer with.
     *
     * `audit` is passed by `AUTHENTICATE` only: the re-check before every frame
     * decides again without writing a security event each time.
     */
    async function resolveIdentity(
        token: string,
        impersonate?: string,
        audit?: Record<string, unknown>
    ): Promise<{ user: WsUserIdentity } | { refused: string; apiKey?: true; code?: string }> {
        const caller = await resolveCaller(token);
        if (!("user" in caller) || impersonate === undefined) return caller;

        const decision = await decideImpersonation({
            requestedUid: impersonate,
            credential: caller.credential,
            caller: caller.user,
            resolveUser: authAdapter?.resolveUser ? authAdapter.resolveUser.bind(authAdapter) : undefined,
            audit
        });
        if ("refused" in decision) return { refused: decision.refused.message, code: decision.refused.code };
        const target = decision.granted;
        return {
            user: {
                uid: target.uid,
                roles: target.roles,
                isAdmin: hasAdminRole(target.roles),
                isAnonymous: target.isAnonymous === true,
                ...(target.claims ? { claims: target.claims } : {}),
                impersonator: decision.impersonator
            }
        };
    }

    /** Stop honouring the session at the instant its token expires. */
    function scheduleExpiry(clientId: string, token: string): void {
        const session = clientSessions.get(clientId);
        if (!session) return;
        if (session.expiryTimer) clearTimeout(session.expiryTimer);
        session.expiryTimer = undefined;
        const expiresAt = jwtExpiryMs(token);
        if (expiresAt === undefined) return;
        // `setTimeout` overflows past 2^31-1 ms (~24.8 days) and fires at once;
        // a token living longer than that is re-checked by the sweep instead.
        const delay = Math.max(0, expiresAt - Date.now());
        if (delay > 2_147_483_647) return;
        session.expiryTimer = setTimeout(() => {
            const current = clientSessions.get(clientId);
            if (current?.credential === token) {
                endSession(clientId, "TOKEN_EXPIRED", "The token this socket authenticated with has expired.");
            }
        }, delay);
        session.expiryTimer.unref?.();
    }

    /**
     * The identity this socket authenticated as is over: say so, forget it,
     * and close. Closing rather than carrying on anonymously, because every
     * subscription the socket holds was opened as that identity — the SDK
     * reconnects, authenticates with whatever session it has now, and
     * re-subscribes as that.
     */
    function endSession(clientId: string, code: string, message: string): void {
        const session = clientSessions.get(clientId);
        if (!session) return;
        if (session.expiryTimer) clearTimeout(session.expiryTimer);
        session.expiryTimer = undefined;
        session.user = undefined;
        session.credential = undefined;
        session.authenticated = !requireAuth;
        wsDebug(`[WS] ${clientId} session ended: ${code}`);
        try {
            session.ws.send(JSON.stringify({ type: "AUTH_ERROR", payload: { error: { code, message } } }));
        } catch {
            // Already closing.
        }
        noteServerClose(session.ws, "session");
        session.ws.close(SESSION_ENDED_CLOSE_CODE, message.slice(0, 120));
    }

    /**
     * Is the identity this socket authenticated as still the one its
     * credential names?
     *
     * Asked of the database, through the same verification as
     * `AUTHENTICATE`, before each frame and by the sweep — never by an event
     * one instance publishes to the others. A sign-out, a demotion or a
     * deletion is written to the database by whichever instance served it;
     * re-reading there is correct on every instance with nothing in between,
     * where an event would reach only the instances a bus connects (and the
     * bus is opt-in).
     *
     * - `"live"`: still honoured; roles or claims that changed are applied,
     *   and the socket's subscriptions are re-scoped to them.
     * - `"ended"`: refused — revoked, signed out, deleted, expired. The
     *   socket is closed.
     * - `{ unavailable }`: the store could not answer, and this is the
     *   refusal that says why. The frame is refused, the session kept, and
     *   the next frame or sweep asks again.
     */
    async function recheckIdentity(
        clientId: string,
        resolve: (token: string, impersonate?: string) => ReturnType<typeof resolveIdentity> = resolveIdentity
    ): Promise<IdentityCheck> {
        const session = clientSessions.get(clientId);
        const credential = session?.credential;
        if (!session?.user || !credential) return "live";
        const impersonate = session.impersonate;
        let outcome: Awaited<ReturnType<typeof resolveIdentity>>;
        try {
            outcome = await resolve(credential, impersonate);
        } catch (error) {
            return { unavailable: storeUnavailableAnswer(error) };
        }
        // Re-authenticated while this was in flight: that answer is newer.
        // The same token asking to act as someone else, or no longer to, is
        // a re-authentication too: this answer is about the identity it held
        // before, and applied it would put that one back.
        if (session.credential !== credential || session.impersonate !== impersonate || !session.user) {
            return session.user ? "live" : "ended";
        }
        session.checkedAt = Date.now();
        if (!("user" in outcome)) {
            // An impersonation that no longer holds — the administrator was
            // demoted, the user disabled — says which; anything else is the
            // credential itself.
            if (outcome.code) endSession(clientId, outcome.code, outcome.refused);
            else endSession(clientId, "SESSION_ENDED", "This session has ended: it was signed out, revoked, or its account changed. Authenticate again.");
            return "ended";
        }
        if (identityFingerprint(outcome.user) !== identityFingerprint(session.user)) {
            session.user = outcome.user;
            await realtimeService.rescopeClient(clientId, sessionAuthContext(session));
        }
        return "live";
    }

    /** The per-frame check in flight on each socket, and what it asks. */
    const frameChecks = new Map<string, { credential: string; impersonate?: string; outcome: Promise<IdentityCheck> }>();

    /**
     * {@link recheckIdentity} for a frame, shared by the frames of one socket
     * that arrive while it is in flight.
     *
     * A client that reconnects after a deploy re-sends all its subscriptions
     * at once, and each frame asked the auth store the same question at the
     * same moment: a thousand clients with ten subscriptions were ten thousand
     * lookups where a thousand answer. A frame that arrives while this
     * socket's check of the same credential and impersonation target is under
     * way waits for that answer instead. The answer is the flight's only:
     * dropped as it settles, so the next frame asks afresh. What this trades
     * is bounded by one lookup: a demotion that lands while the shared lookup
     * runs is seen by the next frame rather than by these.
     */
    function recheckIdentityForFrame(clientId: string): Promise<IdentityCheck> {
        const session = clientSessions.get(clientId);
        const credential = session?.credential;
        if (!session || !credential) return recheckIdentity(clientId);
        const inFlight = frameChecks.get(clientId);
        if (inFlight && inFlight.credential === credential && inFlight.impersonate === session.impersonate) {
            return inFlight.outcome;
        }
        const outcome = recheckIdentity(clientId).finally(() => {
            if (frameChecks.get(clientId)?.outcome === outcome) frameChecks.delete(clientId);
        });
        frameChecks.set(clientId, { credential, impersonate: session.impersonate, outcome });
        return outcome;
    }

    /**
     * A socket's whole allowance of fetching realtime frames: the default, or
     * the realtime service's subscription ceiling where a deployment raised
     * it, so a full socket still re-subscribes without being charged.
     */
    function fetchAllowanceCapacity(): number {
        const ceiling: unknown = Reflect.get(realtimeService, "maxSubscriptionsPerSocket");
        return typeof ceiling === "number" && Number.isFinite(ceiling)
            ? Math.max(SOCKET_FETCH_ALLOWANCE, ceiling)
            : SOCKET_FETCH_ALLOWANCE;
    }

    /**
     * Take one fetching realtime frame from the socket's own allowance,
     * topped up for the time since it was last asked. False when none is
     * left: the frame then counts in the caller's data bucket.
     */
    function spendFetchAllowance(clientId: string): boolean {
        const session = clientSessions.get(clientId);
        if (!session) return false;
        const now = Date.now();
        const capacity = fetchAllowanceCapacity();
        const refilled = Math.max(0, now - session.fetchAllowanceAt) * capacity / SOCKET_FETCH_ALLOWANCE_REFILL_MS;
        session.fetchAllowance = Math.min(capacity, session.fetchAllowance + refilled);
        session.fetchAllowanceAt = now;
        if (session.fetchAllowance < 1) return false;
        session.fetchAllowance -= 1;
        return true;
    }

    // The sweep: a socket that only listens sends nothing to be re-checked
    // before, so it is re-checked on a timer instead.
    const identityRecheckMs = Math.max(250, options?.identityRecheckIntervalMs ?? DEFAULT_IDENTITY_RECHECK_MS);

    /**
     * Re-check every socket that is due, asking the auth store once per
     * question.
     *
     * Each socket used to be asked about on its own, all in the same tick: S
     * listening sockets were S concurrent lookups on the pool REST shares,
     * and a person with five tabs was five identical lookups of one token.
     * Sockets are grouped by what they would ask — their credential and the
     * user they impersonate — and each group asks once, at most
     * {@link IDENTITY_SWEEP_CONCURRENCY} groups at a time.
     *
     * The answer is the group's alone, made when the group's turn comes and
     * dropped when it is done; nothing is kept from one sweep to the next, so
     * a credential revoked after a sweep is asked about afresh, and refused,
     * by the next one. A socket that authenticated again while its group
     * waited is asked about the credential it holds now — see `answerFor`.
     */
    async function sweepIdentities(): Promise<void> {
        const now = Date.now();
        const groups = new Map<string, { credential: string; impersonate?: string; clientIds: string[] }>();
        for (const [id, session] of clientSessions) {
            if (!session.user || !session.credential || now - session.checkedAt < identityRecheckMs / 2) continue;
            const key = JSON.stringify([session.credential, session.impersonate ?? null]);
            const group = groups.get(key);
            if (group) group.clientIds.push(id);
            else groups.set(key, { credential: session.credential, impersonate: session.impersonate, clientIds: [id] });
        }
        const queue = [...groups.values()];
        const work = async (): Promise<void> => {
            for (let group = queue.shift(); group; group = queue.shift()) {
                let answer: ReturnType<typeof resolveIdentity> | undefined;
                // The group's question is answered once. Any other — a socket
                // that has since authenticated with another token, or asked to
                // act as someone else — is asked on its own.
                const answerFor = (token: string, impersonate?: string): ReturnType<typeof resolveIdentity> => {
                    if (token !== group!.credential || impersonate !== group!.impersonate) return resolveIdentity(token, impersonate);
                    answer ??= resolveIdentity(token, impersonate);
                    return answer;
                };
                for (const id of group.clientIds) {
                    await recheckIdentity(id, answerFor).catch(() => undefined);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(IDENTITY_SWEEP_CONCURRENCY, queue.length) }, work));
    }

    // A sweep still working through a large number of sockets when the next
    // is due lets that one pass, rather than asking about them twice at once.
    let sweeping = false;
    const identitySweep = setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        void sweepIdentities().catch(() => undefined).finally(() => {
            sweeping = false;
        });
    }, identityRecheckMs);
    // Unref'd, so it never holds a process open; stopped with whichever goes
    // first, the socket server or the HTTP server it is attached to.
    identitySweep.unref?.();
    const stopSweep = () => clearInterval(identitySweep);
    wss.on("close", stopSweep);
    if (typeof server.on === "function") server.on("close", stopSweep);

    wss.on("connection", (ws, request?: IncomingMessage) => {
        const clientId = `client_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        const origin = connectionOrigin(request);
        wsDebug(`WebSocket client connected: ${clientId}`);
        const openedAt = Date.now();
        let framesIn = 0;
        let bytesIn = 0;
        /** Who it signed in as last, kept after a session that ended forgets it. */
        let lastUid: string | undefined;
        socketStats.noteOpened();
        logger.info("[WebSocket Server] Socket opened", {
            clientId,
            affinity: socketQueryParam(request?.url, "affinity"),
            caps: socketQueryParam(request?.url, SOCKET_OPT_IN_PARAM) ?? socketQueryParam(request?.url, LEGACY_SOCKET_OPT_IN_PARAM)
        });
        // One line per socket that closes, naming who closed it and what it
        // carried: what "the connection keeps dropping" is read against. Then
        // the session goes. Registered before the realtime service's own close
        // handler, which forgets what the socket was in.
        ws.on("close", (code: number, reasonBuffer?: Buffer) => {
            const closedBy = closerOf(ws, code);
            socketStats.noteClosed(closedBy, code);
            if (code === 1009) socketStats.noteRefused("FRAME_TOO_LARGE");
            const described = realtimeService.describeClient?.(clientId);
            const channels = described?.channels ?? [];
            const tcp = request?.socket;
            logger.info("[WebSocket Server] Socket closed", {
                clientId,
                uid: clientSessions.get(clientId)?.user?.uid ?? lastUid,
                closedBy,
                code,
                reason: reasonBuffer && reasonBuffer.length > 0 ? reasonBuffer.toString("utf8").slice(0, 120) : undefined,
                ageMs: Date.now() - openedAt,
                channelCount: channels.length,
                channels: channels.slice(0, LOGGED_CHANNELS),
                framesIn,
                framesOut: described?.framesOut,
                bytesIn: tcp?.bytesRead ?? bytesIn,
                bytesOut: tcp?.bytesWritten ?? described?.bytesOut
            });
            wsDebug(`WebSocket client disconnected: ${clientId}`);
            const session = clientSessions.get(clientId);
            if (session?.expiryTimer) clearTimeout(session.expiryTimer);
            clientSessions.delete(clientId);
        });

        // What the client opted into on its URL, answered with a `hello`
        // before anything else. A client that named nothing — one that
        // predates the opt-ins — is sent neither the `hello` nor anything it
        // would have had to ask for.
        const optIns = requestedOptIns(request?.url);
        if (optIns) {
            ws.send(helloFrame(optIns, heartbeatIntervalMs, clientId));
            realtimeService.setClientOptIns?.(clientId, optIns);
            if (optIns.has("heartbeat")) {
                heartbeatSockets.add(ws);
                ws.once("close", () => heartbeatSockets.delete(ws));
            }
        }

        // Initialize client session
        clientSessions.set(clientId, { ws,
authenticated: !requireAuth,
checkedAt: Date.now(),
messageCount: 0,
messageWindowStart: Date.now(),
channelMessageCount: 0,
channelWindowStart: Date.now(),
fetchAllowance: fetchAllowanceCapacity(),
fetchAllowanceAt: Date.now() });
        realtimeService.addClient(clientId, ws);

        // This socket's console runs in flight, by the `requestId` that
        // started each: what `CANCEL_SQL` can stop. One socket's map, so a
        // frame can only ever stop a run its own socket started.
        const sqlRuns = new Map<string, AbortController>();

        // A frame over `maxPayload` is refused by `ws` as an `error` on this
        // socket, then closed with 1009. An `error` with no listener is thrown
        // by the emitter — out of the process — so the socket that set the
        // limit listens for it rather than trusting a realtime provider to.
        ws.on("error", (error: Error) => {
            wsDebug(`WebSocket client ${clientId} error: ${error.message}`);
        });

        // Route all messages through RealtimeService for unified handling
        ws.on("message", inBackendScope(async (message: RawData) => {
            // Every frame is answered, so one from a client that has not read
            // its earlier answers would only add to a backlog it is not draining.
            if (terminateIfBacklogged(ws, clientId)) return;
            const inBytes = frameBytes(message);
            framesIn++;
            bytesIn += inBytes;
            socketStats.noteFrameIn(inBytes);
            let requestId: string | undefined;
            try {
                if (!clientSessions.get(clientId)?.authenticated && frameBytes(message) > MAX_UNAUTHENTICATED_FRAME_BYTES) {
                    noteServerClose(ws, "oversized_frame");
                    ws.close(1009, "Authenticate before sending anything larger than a token.");
                    return;
                }
                const {
                    type,
                    payload,
                    requestId: reqId
                } = JSON.parse(message.toString());
                requestId = reqId; // Capture requestId for use in catch block

                wsDebug(`[WS] ${clientId} → ${type}`, requestId ? `(${requestId})` : "");

                // Handle authentication first
                // Helper: send a canonical error frame
                // `channel` is carried for a channel frame so the client can
                // deliver the error to the channel it is about. Channel frames
                // are fire-and-forget — no pending request to reject, no
                // subscription id — so without it a `RATE_LIMITED` on a
                // broadcast had nowhere to go but a console warning.
                const sendError = (errType: "ERROR" | "AUTH_ERROR", code: string, msg: string) => {
                    const channel = CHANNEL_MESSAGE_TYPES.has(type)
                        ? (payload as { channel?: unknown } | undefined)?.channel
                        : undefined;
                    ws.send(JSON.stringify({
                        type: errType,
                        requestId,
                        ...(typeof channel === "string" && { channel }),
                        payload: {
                            error: { message: msg, code },
                            ...(typeof channel === "string" && { channel })
                        }
                    }));
                };

                // Rate limiting: reject if client exceeds message limit.
                // Channel frames are counted against their own budget — see
                // WS_CHANNEL_RATE_LIMIT for why one shared counter starved them.
                //
                // Counted before the session is asked whether it has
                // authenticated, so a socket that never does — sending
                // `AUTHENTICATE` after `AUTHENTICATE`, each a token
                // verification — spends this budget like any other.
                {
                    const session = clientSessions.get(clientId);
                    if (session) {
                        const now = Date.now();
                        const isChannelFrame = CHANNEL_MESSAGE_TYPES.has(type);
                        if (isChannelFrame) {
                            if (now - session.channelWindowStart > WS_RATE_WINDOW_MS) {
                                session.channelMessageCount = 0;
                                session.channelWindowStart = now;
                            }
                            session.channelMessageCount++;
                            if (session.channelMessageCount > WS_CHANNEL_RATE_LIMIT) {
                                socketStats.noteRefused("RATE_LIMITED");
                                sendError("ERROR", "RATE_LIMITED", "Too many channel messages. Please slow down.");
                                return;
                            }
                        } else {
                            if (now - session.messageWindowStart > WS_RATE_WINDOW_MS) {
                                session.messageCount = 0;
                                session.messageWindowStart = now;
                            }
                            session.messageCount++;
                            if (session.messageCount > WS_RATE_LIMIT) {
                                socketStats.noteRefused("RATE_LIMITED");
                                sendError("ERROR", "RATE_LIMITED", "Too many requests. Please slow down.");
                                return;
                            }
                        }
                    }
                }

                // A page that just woke asks whether its socket is still
                // here (see `ping` in socket-opt-ins.ts): answered before any
                // sign-in check, since being here is all it asks.
                if (type === "ping" && optIns?.has("ping")) {
                    ws.send(HEARTBEAT_FRAME);
                    return;
                }

                if (type === "AUTHENTICATE") {
                    const { token, impersonate } = payload || {};
                    if (!token) {
                        sendError("AUTH_ERROR", "INVALID_INPUT", "Token is required");
                        return;
                    }
                    if (impersonate !== undefined && typeof impersonate !== "string") {
                        sendError("AUTH_ERROR", "INVALID_INPUT", "impersonate must be the uid of the user to act as");
                        return;
                    }

                    // A lookup for an impersonation that throws is refused
                    // with the answer it carries when it has one, and is never
                    // authenticated as the caller. A store that cannot answer
                    // at all — the database unreachable — is said as that, in
                    // an `ERROR`: an `AUTH_ERROR` would tell the SDK the token
                    // is bad and send it to refresh a session that is fine.
                    // Any other throw is an invalid token, as it always was:
                    // there is no session yet to keep.
                    let resolved: Awaited<ReturnType<typeof resolveIdentity>>;
                    try {
                        resolved = await resolveIdentity(token, impersonate, impersonate === undefined ? undefined : { door: "socket", clientId });
                    } catch (error) {
                        const declared = declaredErrorAnswer(error);
                        if ((declared && declared.status === 503) || isDatabaseUnreachable(error)) {
                            const unavailable = storeUnavailableAnswer(error);
                            sendError("ERROR", unavailable.code, unavailable.message);
                            return;
                        }
                        const answer = impersonate === undefined ? undefined : declared;
                        if (answer) {
                            sendError("AUTH_ERROR", answer.code, answer.message);
                            return;
                        }
                        if (token.startsWith("rk_") || !authAdapter) throw error;
                        resolved = { refused: "Invalid or expired token" };
                    }
                    if ("refused" in resolved && (resolved.apiKey || resolved.code)) {
                        sendError("AUTH_ERROR", resolved.code ?? "INVALID_TOKEN", resolved.refused);
                        return;
                    }
                    const verifiedUser = "user" in resolved ? resolved.user : null;

                    if (verifiedUser) {
                        const session = clientSessions.get(clientId);
                        // The per-identity ceiling, when one is set: a socket
                        // re-authenticating as whom it already is does not
                        // count against itself. Refused with an `ERROR`, not
                        // an `AUTH_ERROR` — the credential is fine, and an
                        // auth error sends the SDK to refresh the session —
                        // then closed, so the tab does not run on as nobody.
                        if (maxSocketsPerUser !== undefined && session) {
                            const bucket = socketCeilingBucket(verifiedUser);
                            let held = 0;
                            for (const other of clientSessions.values()) {
                                if (other !== session && other.user && socketCeilingBucket(other.user) === bucket) held++;
                            }
                            if (held >= maxSocketsPerUser) {
                                logger.warn(`[WebSocket Server] Refused a socket for ${verifiedUser.uid} (counted as ${bucket}): ${held} already open, ceiling ${maxSocketsPerUser}`);
                                sendError(
                                    "ERROR",
                                    "TOO_MANY_SOCKETS",
                                    `This user already has ${held} realtime connections open on this server, the most it allows ` +
                                    "(REALTIME_MAX_SOCKETS_PER_USER). Close another tab or client and try again."
                                );
                                noteServerClose(ws, "ceiling");
                                ws.close(TOO_MANY_SOCKETS_CLOSE_CODE, "Too many realtime connections for this user");
                                return;
                            }
                        }
                        lastUid = verifiedUser.uid;
                        if (session) {
                            session.user = verifiedUser;
                            session.authenticated = true;
                            // Kept to be asked again: before every frame, by
                            // the sweep, and — for a token that expires — at
                            // the instant it does.
                            session.credential = token;
                            session.impersonate = impersonate;
                            session.checkedAt = Date.now();
                            scheduleExpiry(clientId, token);
                            // What this socket already holds open — a session
                            // refresh, a demotion, another account — is read
                            // as the identity it has now, before it is told
                            // the sign-in took.
                            await realtimeService.rescopeClient(clientId, sessionAuthContext(session));
                        }
                        wsDebug(`[WS] replying AUTH_SUCCESS for requestId ${requestId}`);
                        ws.send(JSON.stringify({
                            type: "AUTH_SUCCESS",
                            requestId,
                            payload: { uid: verifiedUser.uid,
roles: verifiedUser.roles }
                        }));
                        wsDebug(`🔐 [WebSocket Server] Client ${clientId} authenticated as ${verifiedUser.uid}`);
                    } else {
                        wsDebug(`[WS] replying AUTH_ERROR for requestId ${requestId} (invalid token)`);
                        sendError("AUTH_ERROR", "INVALID_TOKEN", "Invalid or expired token");
                    }
                    return;
                }

                // The identity this socket authenticated as is asked again
                // before the frame runs, as an HTTP request asks on every
                // request: a sign-out everywhere, a revoked session, a
                // demotion, a deleted account or an expired token stops being
                // honoured here, not when the socket happens to reconnect.
                {
                    const session = clientSessions.get(clientId);
                    const channelFrame = CHANNEL_MESSAGE_TYPES.has(type);
                    const now = Date.now();
                    if (session?.user && session.credential
                        && now - session.checkedAt >= (channelFrame ? CHANNEL_RECHECK_MIN_MS : 0)
                        && !(channelFrame && session.recheckAfter !== undefined && now < session.recheckAfter)) {
                        const outcome = await recheckIdentityForFrame(clientId);
                        if (outcome === "ended") return;
                        if (outcome === "live") session.recheckAfter = undefined;
                        else if (channelFrame && Date.now() - session.checkedAt < CHANNEL_STALE_GRACE_MS) {
                            // the store is busy, not the identity in doubt: honour the last answer for now
                            session.recheckAfter = Date.now() + CHANNEL_RECHECK_MIN_MS;
                            wsDebug(`[WebSocket Server] Auth store unavailable (${outcome.unavailable.code}); honouring ${clientId}'s last check for a channel frame`);
                        } else {
                            socketStats.noteRefused("AUTH_UNAVAILABLE");
                            if (channelFrame) {
                                // Past the grace: the client is told only on the channel, and an
                                // app that rebuilds its link on it reads as a dropped connection.
                                logger.warn(`[WebSocket Server] Refused a channel frame from ${clientId}: the auth store has not answered for ${Math.round((Date.now() - session.checkedAt) / 1000)} s (${outcome.unavailable.code})`);
                            }
                            sendError("ERROR", outcome.unavailable.code, outcome.unavailable.message);
                            return;
                        }
                    }
                }

                // Check authentication for protected operations
                if (requireAuth) {
                    const session = clientSessions.get(clientId);
                    if (!session?.authenticated) {
                        socketStats.noteRefused("UNAUTHORIZED");
                        sendError("ERROR", "UNAUTHORIZED", "Authentication required");
                        return;
                    }
                }

                // Admin-plane verbs need their scope; a narrowed session needs
                // the data scope for the collection a data frame addresses, and
                // cannot use channels, which no scope covers.
                const adminScope = ADMIN_PLANE_TYPES.get(type);
                if (adminScope) {
                    const session = clientSessions.get(clientId);
                    if (!scopeGrants(sessionScopes(session, accessModel()), adminScope)) {
                        sendError("ERROR", "SCOPE_MISSING", `This operation needs the "${adminScope}" scope`);
                        return;
                    }
                }
                /**
                 * A narrowed session's scopes, held against every table a data
                 * frame reaches through a relation: an `include`, a filter
                 * path or a relation-aggregate sort on a read, a relation key
                 * in a SAVE's values. The rule REST applies, from the same
                 * functions. Silent when the path names no served table: the
                 * driver answers that.
                 */
                const assertFrameRelationScopes = (
                    held: readonly string[],
                    frameType: string,
                    // The frame's JSON as the client sent it, read defensively.
                    frame: (Partial<Pick<FetchCollectionProps, "path" | "filter" | "logical" | "orderBy" | "include">> & { values?: unknown; name?: unknown }) | undefined
                ): void => {
                    if (typeof frame !== "object" || frame === null || typeof frame.path !== "string") return;
                    const registry = driver.registry;
                    if (!registry) return;
                    let table: TableDescriptor | undefined;
                    try {
                        table = registry.tableAt(frame.path)?.descriptor;
                    } catch {
                        // A malformed nested path: the driver refuses it with its own message.
                        return;
                    }
                    if (!table) return;
                    const lookup = registry.relatedTables();
                    if (frameType === "SAVE") {
                        const values = frame.values;
                        if (typeof values === "object" && values !== null && !Array.isArray(values)) {
                            assertRelationWriteScopes(held, { ...values }, table, lookup);
                        }
                        return;
                    }
                    if (frameType === "CHECK_UNIQUE_FIELD") {
                        if (typeof frame.name === "string") assertRelationReadScopes(held, { where: { [frame.name]: true } }, table, lookup);
                        return;
                    }
                    assertRelationReadScopes(held, {
                        where: typeof frame.filter === "object" && frame.filter !== null ? frame.filter : undefined,
                        logical: frame.logical,
                        orderBy: frame.orderBy,
                        include: frame.include
                    }, table, lookup);
                };
                const narrowedScopes = clientSessions.get(clientId)?.user?.scopes;
                if (narrowedScopes) {
                    const dataScope = DATA_VERB_SCOPES.get(type);
                    if (dataScope) {
                        const collection = frameCollection(type, payload);
                        if (!scopeGrants(narrowedScopes, dataScope, collection)) {
                            const wanted = collection ? `${dataScope}:${collection}` : dataScope;
                            sendError("ERROR", "SCOPE_MISSING", `This API key does not hold the "${wanted}" scope`);
                            return;
                        }
                        assertFrameRelationScopes(narrowedScopes, type, payload);
                    } else if (CHANNEL_MESSAGE_TYPES.has(type)) {
                        sendError("ERROR", "SCOPE_MISSING", "An API key cannot use channels");
                        return;
                    }
                }

                // A data frame is a data-API request by another door, and
                // counts in the bucket that request would: this person's — or
                // the API key's, at its own rate limit, or with no account this
                // address's — shared with their HTTP requests and their other
                // sockets. The counter above is per connection, so on its own
                // a caller bought budget by opening sockets.
                //
                // A subscribe and a history read are reads too, and count the
                // same way once the socket's own allowance is spent — see
                // SOCKET_FETCH_ALLOWANCE for why a socket has one.
                if (options?.dataRateLimit && (PUBLIC_TYPES.has(type)
                    || (FETCHING_REALTIME_TYPES.has(type) && !spendFetchAllowance(clientId)))) {
                    // An impersonating socket is the administrator's traffic,
                    // and counts in their bucket, not the impersonated user's.
                    const sessionUser = clientSessions.get(clientId)?.user;
                    const decision = await options.dataRateLimit({
                        ...origin,
                        uid: sessionUser?.impersonator ?? sessionUser?.uid,
                        apiKey: sessionUser?.impersonator ? undefined : sessionUser?.apiKey
                    });
                    if (decision && !decision.allowed) {
                        sendError("ERROR", "RATE_LIMITED", "Too many requests, please try again later.");
                        return;
                    }
                }

                /**
                 * Apply the REST layer's write checks to a socket payload.
                 *
                 * Silent when the path names no registered collection: the
                 * driver decides what a path means, and refusing here would
                 * turn "unknown collection" into a validation error.
                 */
                const assertWriteRequest = (path: string | undefined, values: unknown, status?: SaveProps["status"]): void => {
                    if (!path || !values || typeof values !== "object") return;
                    const table = driver.registry?.tableAt(path)?.descriptor;
                    if (!table) return;
                    // The session's roles, and `["anon"]` for a socket that
                    // never authenticated — the same list `getScopedDelegate`
                    // below scopes such a socket's driver with. Never
                    // `undefined`: that means the trusted server plane, which
                    // satisfies every role list, and a socket is not it.
                    const session = clientSessions.get(clientId);
                    const registry = driver.registry;
                    assertWriteRequestValid(values as Record<string, unknown>, table, {
                        viewer: { roles: session?.user?.roles ?? ["anon"] },
                        // `required` holds on a create, as on `POST`.
                        status,
                        // A `hasMany` / `hasOne` in the body writes the related rows' key;
                        // a many-to-many, a declared junction's link columns (named by SQL name).
                        relatedTables: (name) => (registry?.getTable(name) ?? registry?.getTableBySqlName(name))?.descriptor
                    });
                    // Field operations (`{ views: { $inc: 1 } }`) reach the
                    // driver through this door exactly as they reach it through
                    // `PATCH`, and are compiled to SQL in the same place. What
                    // the REST route adds is the type check — `$push` on a
                    // number is a 400 naming the field, not a Postgres error
                    // from inside the transaction — so the socket runs it too,
                    // or the same payload is refused at one boundary and
                    // accepted at the other.
                    assertFieldOpsValid(values as Record<string, unknown>, table);
                };

                /**
                 * Apply the REST layer's read check to a socket request: no
                 * filter, sort, projection or uniqueness probe over a field
                 * this caller may not read. The strip keeps the value off the
                 * wire; without this a `COUNT` still answers whether a hidden
                 * value matches a pattern, one character at a time.
                 *
                 * Same viewer as `assertWriteRequest`, and silent in the same
                 * case: a path that names no registered collection is the
                 * driver's to answer.
                 */
                const assertReadRequest = (
                    path: string | undefined,
                    request: Parameters<typeof assertReadRequestReadable>[0]
                ): void => {
                    if (!path) return;
                    let served;
                    try {
                        served = driver.registry?.tableAt(path);
                    } catch {
                        // A malformed nested path: the driver refuses it with
                        // its own message.
                        return;
                    }
                    if (!served || !driver.registry) return;
                    const session = clientSessions.get(clientId);
                    assertReadRequestReadable(request, served, {
                        roles: session?.user?.roles ?? ["anon"]
                    }, driver.registry);
                };

                /**
                 * Refuse a write through a nested path that sets a relation
                 * this caller may not write — the rule REST's nested routes
                 * apply, from the same function. The body is checked by
                 * `assertWriteRequest`; this is what the address writes.
                 *
                 * Silent only for a root path. A nested path this check cannot
                 * judge is refused here, never waved through to the driver: a
                 * path the registry cannot walk throws the walk's own error
                 * (the one the driver would answer with), and a hop whose
                 * parent, relation or target has no served table is refused
                 * outright — a skipped check is a write nobody judged.
                 */
                const assertNestedWrite = (path: unknown, kind: NestedWriteKind): void => {
                    if (typeof path !== "string" || !isNestedPath(path)) return;
                    const registry = driver.registry;
                    if (!registry) throw ApiError.forbidden(`A write through '${path}' cannot be checked: this server has no table registry.`, "FIELD_NOT_WRITABLE");
                    const hop = resolveNestedPath(path, registry);
                    const parent = hop?.parent.descriptor;
                    const relation = parent && hop && relationOf(parent, hop.relation.name);
                    const target = relation && registry.getTable(relation.target)?.descriptor;
                    if (!parent || !relation || !target) {
                        throw ApiError.forbidden(
                            `A write through '${path}' is refused: its parent table, relation or target table is not served here.`,
                            "FIELD_NOT_WRITABLE"
                        );
                    }
                    const session = clientSessions.get(clientId);
                    assertNestedWriteAllowed({ parent, relation, target }, kind, path, { roles: session?.user?.roles ?? ["anon"] },
                        // A declared junction is named by its SQL name.
                        (name) => (registry.getTable(name) ?? registry.getTableBySqlName(name))?.descriptor);
                };

                /** The auth table at `path`, or `undefined` for any other. */
                const authCollectionAt = (path: unknown): ServedTable | undefined => {
                    if (typeof path !== "string") return undefined;
                    let served: RuntimeTable | undefined;
                    try {
                        served = driver.registry?.tableAt(path);
                    } catch {
                        return undefined;
                    }
                    return served && isAuthTable(served.descriptor)
                        ? { table: served.descriptor }
                        : undefined;
                };
                /**
                 * The auth collection's rows are the users, so a write to one
                 * is user administration — the auth adapter's to check, as it
                 * is on the REST routes and `/admin/users`. `undefined` for any
                 * other collection, or an adapter with nothing to say.
                 */
                const userAdminFor = (path: unknown): AuthAdapter | undefined =>
                    authAdapter && authCollectionAt(path) ? authAdapter : undefined;

                /**
                 * An upsert's options, under the rules `POST /api/data`
                 * applies to `?on_conflict=`: refused on a nested path,
                 * whose insert branch stamps the parent's key into the
                 * DO UPDATE and so moves the row it matched under this
                 * parent; and a target that is a declared unique key of
                 * the registry's collection, or a 400 naming the ones
                 * there are rather than Postgres's 42P10.
                 */
                const upsertOptions = (request: SaveProps): Pick<SaveProps, "upsert" | "onConflict"> => {
                    if (request.upsert !== true) return {};
                    if (typeof request.path === "string" && isNestedPath(request.path)) {
                        throw ApiError.badRequest(
                            "An upsert is not accepted on a nested path: a row it matched would be moved " +
                            "under this parent. Send the upsert to the table directly.",
                            "INVALID_CONFLICT_TARGET"
                        );
                    }
                    const table = driver.registry?.tableAt(request.path)?.descriptor;
                    const onConflict = table
                        ? resolveConflictTarget(request.onConflict, table, { where: "`onConflict`" })
                        : undefined;
                    return { upsert: true, ...(onConflict && { onConflict }) };
                };

                // Helper to get correctly scoped delegate for the current request
                const getScopedDelegate = async (): Promise<DataDriver> => {
                    // Check if the driver supports RLS-scoped delegates
                    if (typeof driver.withAuth === "function") {
                        try {
                            const session = clientSessions.get(clientId);
                            const who = sessionAuthContext(session);
                            const credential = session?.user?.impersonator ? undefined : session?.user?.credential;
                            const userForAuth: User = {
                                uid: who.uid,
                                displayName: null,
                                email: null,
                                photoURL: null,
                                providerId: "websocket",
                                isAnonymous: who.isAnonymous === true,
                                roles: who.roles,
                                ...(who.claims ? { claims: who.claims } : {}),
                                ...(credential ? { credential } : {})
                            };
                            return await driver.withAuth(userForAuth);
                        } catch (e) {
                            logger.error("Failed to create RLS scoped delegate for WS request", { error: e });
                            throw new Error("Internal authentication error");
                        }
                    }
                    return driver;
                };

                // A data frame naming a collection this server does not have
                // is the 404 REST gives for it. Left to the driver it was a
                // plain error — `INTERNAL_ERROR`, logged as an incident, its
                // message replaced in production.
                if (PUBLIC_TYPES.has(type)) {
                    assertKnownCollection(driver.registry, type === "DELETE" ? payload?.row?.path : payload?.path);
                }

                switch (type) {
                    case "FETCH_COLLECTION": {
                        wsDebug("📋 [WebSocket Server] Processing FETCH_COLLECTION request");
                        const request: FetchCollectionProps = withDecodedFilter(payload);
                        assertReadRequest(request.path, request);
                        const delegate = await getScopedDelegate();
                        // Bound the client-supplied limit with the SAME guarantee
                        // the REST ingress and `subscribe_collection` apply
                        // (`resolveClientListLimit`). Without it an absent limit
                        // reached the driver as `undefined`, which emits no LIMIT
                        // clause — one socket frame streamed the whole table, on
                        // the one transport that skipped the ceiling every other
                        // read path enforces.
                        const rows = await delegate.fetchCollection({
                            ...request,
                            limit: resolveClientListLimit(request.limit, {
                                vectorSearch: !!request.vectorSearch
                            })
                        });
                        wsDebug("📋 [WebSocket Server] FETCH_COLLECTION result - rows count:", rows.length);
                        const response = {
                            type: "FETCH_COLLECTION_SUCCESS",
                            payload: { rows },
                            requestId
                        };
                        wsDebug("📋 [WebSocket Server] Sending FETCH_COLLECTION_SUCCESS response");
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "FETCH_ONE": {
                        wsDebug("📄 [WebSocket Server] Processing FETCH_ENTITY request");
                        const request: FetchOneProps = payload;
                        // An `include` names relations, and a relation the
                        // caller may not read is refused here as it is on
                        // `FETCH_COLLECTION` and REST's `GET /:id`.
                        assertReadRequest(request.path, { include: request.include });
                        const delegate = await getScopedDelegate();
                        // The row REST serves (`GET /:id?include=…`): the
                        // admin panel builds its view model in the browser.
                        const row = await delegate.fetchOne(request);
                        wsDebug("📄 [WebSocket Server] FETCH_ENTITY result:", row);
                        const response = {
                            type: "FETCH_ONE_SUCCESS",
                            payload: { row: row ?? null },
                            requestId
                        };
                        wsDebug("📄 [WebSocket Server] Sending FETCH_ENTITY_SUCCESS response");
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "SAVE": {
                        wsDebug("💾 [WebSocket Server] Processing SAVE_ENTITY request");
                        const request: SaveProps = payload;
                        wsDebug("💾 [WebSocket Server] Saving row with request:", inspect(request, { depth: null,
colors: true }));
                        // The same two checks the REST write routes run, on the
                        // same input, at the same point. This socket is the
                        // other request boundary — the comment on `requireAuth`
                        // above says so — and it used to hand the client's
                        // payload straight to the driver, so a value the HTTP
                        // API answers 400 for was written when it arrived here.
                        //
                        // The collection comes from the registry by path, never
                        // from `request.collection`: that field is client-
                        // supplied, and reading the rules out of it would let
                        // the caller choose which rules to be checked against.
                        //
                        // A create on the auth collection is a user creation,
                        // as on `POST /users`: the adapter's step, not a plain
                        // insert, and the body checked against what that step
                        // consumes (`password` is not a column). An upsert
                        // there is refused, as over HTTP: it may be a create or
                        // an update, and each has its own rules.
                        const upsertedUsers = request.upsert === true ? authCollectionAt(request.path) : undefined;
                        if (upsertedUsers) assertNoUserUpsert(authAdapter, upsertedUsers.table);
                        const usersCollection = request.status !== "existing" && request.upsert !== true && authAdapter?.prepareUserCreation
                            ? authCollectionAt(request.path)
                            : undefined;
                        const caller = { roles: clientSessions.get(clientId)?.user?.roles ?? ["anon"] };
                        if (usersCollection) {
                            const body = (request.values ?? {}) as Record<string, unknown>;
                            assertUserCreationBodyValid(authAdapter, usersCollection, body, caller);
                            assertNoFieldOpsOnCreate(body, "A create", usersCollection.table);
                        } else {
                            assertWriteRequest(request.path, request.values as Record<string, unknown>, request.status);
                        }
                        // A create is one when the driver takes it for one:
                        // no id, or a status that asks for a new row.
                        assertNestedWrite(request.path, request.id === undefined || request.status !== "existing" ? "create" : "update");
                        const delegate = await getScopedDelegate();
                        // The address, the values and the status, and nothing
                        // else the frame says — the DELETE case below is
                        // narrowed for the same reason. A `collection` here was
                        // merged under the registry's in the driver, so a key
                        // the registry leaves unset was the caller's to set
                        // (`history: true` on a collection declaring none).
                        const userAdmin = request.status === "existing" && request.id !== undefined
                            ? userAdminFor(request.path)
                            : undefined;
                        const [values] = userAdmin?.prepareUserUpdates
                            ? await userAdmin.prepareUserUpdates([{ uid: String(request.id), values: request.values as Record<string, unknown> }])
                            : [request.values];
                        const write = (toWrite: SaveProps["values"]) => delegate.save({
                            path: request.path,
                            ...(request.id !== undefined && { id: request.id }),
                            values: toWrite,
                            status: request.status,
                            ...upsertOptions(request)
                        });
                        // The user creation answers with what `POST /users`
                        // does: the row, and whether an invitation went out or
                        // the temporary password that did not.
                        const created = usersCollection
                            ? await createUserThroughAuthTable(authAdapter, usersCollection, (values ?? {}) as Record<string, unknown>, caller, write)
                            : undefined;
                        const row = created ? { ...created.row, ...created.delivery } : await write(values);
                        wsDebug("💾 [WebSocket Server] SAVE_ENTITY result:", inspect(row, { depth: null,
colors: true }));
                        const response = {
                            type: "SAVE_SUCCESS",
                            payload: { row },
                            requestId
                        };
                        wsDebug("💾 [WebSocket Server] Sending SAVE_ENTITY_SUCCESS response");
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "DELETE": {
                        wsDebug("🗑️ [WebSocket Server] Processing DELETE_ENTITY request");
                        const request: DeleteProps = payload;
                        wsDebug("🗑️ [WebSocket Server] Deleting row:", request.row);
                        // Through a many-to-many path this drops the link — a
                        // write of the parent's relation.
                        assertNestedWrite(request.row?.path, "unlink");
                        const delegate = await getScopedDelegate();
                        // The address and `hard`, and nothing else the frame
                        // says. The driver reads the row itself, and resolves
                        // the collection from the registry by path — a
                        // `collection` passed along was merged under the
                        // registry's, so a key the registry does not declare
                        // survived: `softDelete: { field: "title" }` turned
                        // this DELETE into an UPDATE of `title` that no
                        // `beforeSave` and no write validator saw.
                        const userAdmin = userAdminFor(request.row?.path);
                        const uids = [String(request.row.id)];
                        await userAdmin?.prepareUserDeletions?.(uids);
                        await delegate.delete({
                            row: { id: request.row.id, path: request.row.path },
                            hard: request.hard
                        });
                        await userAdmin?.finalizeUserDeletions?.(uids);
                        wsDebug("🗑️ [WebSocket Server] DELETE_ENTITY completed successfully");
                        const response = {
                            type: "DELETE_SUCCESS",
                            payload: { success: true },
                            requestId
                        };
                        wsDebug("🗑️ [WebSocket Server] Sending DELETE_ENTITY_SUCCESS response");
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "CHECK_UNIQUE_FIELD": {
                        wsDebug("🔍 [WebSocket Server] Processing CHECK_UNIQUE_FIELD request");
                        const {
                            path,
                            name,
                            value,
                            id
                        } = payload;
                        // "Does anybody hold this value" is a read of the field,
                        // answered for every row in the table.
                        if (typeof name === "string") assertReadRequest(path, { filter: { [name]: ["==", value] } });
                        const delegate = await getScopedDelegate();
                        const isUnique = await delegate.checkUniqueField(path, name, value, id);
                        wsDebug("🔍 [WebSocket Server] CHECK_UNIQUE_FIELD result:", isUnique);
                        const response = {
                            type: "CHECK_UNIQUE_FIELD_SUCCESS",
                            payload: { isUnique },
                            requestId
                        };
                        wsDebug("🔍 [WebSocket Server] Sending CHECK_UNIQUE_FIELD_SUCCESS response");
                        ws.send(JSON.stringify(response));
                    }
                        break;


                    case "COUNT": {
                        // Deliberately NOT routed through `resolveClientListLimit`:
                        // this answers with a scalar, and the driver drops `limit`
                        // on the way to `SELECT count(*)`. Clamping here could only
                        // ever make `total` describe fewer rows than the collection
                        // holds — the page size is the caller's business, the total
                        // is not.
                        const request: FetchCollectionProps = withDecodedFilter(payload);
                        assertReadRequest(request.path, request);
                        const delegate = await getScopedDelegate();
                        const count = await delegate.count!(request);
                        const response = {
                            type: "COUNT_SUCCESS",
                            payload: { count },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "EXECUTE_SQL": {
                        const { sql, options, mode } = payload;
                        // A console run can be stopped by `CANCEL_SQL` while
                        // it is in flight — one with a requestId to name it.
                        const cancel = mode === "script" && typeof requestId === "string" && !sqlRuns.has(requestId)
                            ? new AbortController()
                            : undefined;
                        if (cancel && requestId) sqlRuns.set(requestId, cancel);
                        try {
                            const delegate = await getScopedDelegate();
                            const admin = delegate.admin;
                            if (!isSQLAdmin(admin)) {
                                sendError("ERROR", "NOT_SUPPORTED", "SQL execution is not available for this driver.");
                                break;
                            }
                            // The console's own runs: the result says, per
                            // column, which table column the database read it
                            // from — what an edit of a cell is written back
                            // by. The rows still go in `result`, where a
                            // client that reads nothing else finds them.
                            const script = mode === "script" && typeof admin.runSqlScript === "function"
                                ? await admin.runSqlScript(String(sql), {
                                    database: typeof options?.database === "string" ? options.database : undefined,
                                    role: typeof options?.role === "string" ? options.role : undefined,
                                    ...(cancel ? { signal: cancel.signal } : {})
                                })
                                : undefined;
                            // A session of its own, reset before it goes back
                            // to the pool: what a person types may `SET ROLE`,
                            // and that must not reach the next request on
                            // that connection. And a result past the byte
                            // budget refused, never sent in part. Both set
                            // here, after the client's options, so a frame
                            // cannot turn them off.
                            const result = script
                                ? script.rows
                                : await admin.executeSql(sql, { ...options, isolateSession: true, maxResultBytes: SQL_RESULT_BYTE_BUDGET });
                            // Which role the rows were read as, said beside them:
                            // the role picked, unless the server runs every
                            // statement as the connection owner.
                            const ranAs = typeof options?.role === "string" && options.role
                                ? await sqlRoleRanAs(admin, options.role, typeof options?.database === "string" ? options.database : undefined)
                                : undefined;
                            if (process.env.NODE_ENV !== "production") {
                                wsDebug(`⚡ [WebSocket Server] SQL executed. Returned ${Array.isArray(result) ? result.length : "non-array"} rows.`);
                            }
                            const auditSession = clientSessions.get(clientId);
                            // Through `logger`, not `console.log`: this line is
                            // emitted in production, and a bare console call
                            // has no severity, no timestamp, no JSON envelope
                            // and no LOG_LEVEL gate, so it lands in Cloud
                            // Logging as unstructured text the queries written
                            // for every other line cannot match.
                            //
                            // The bound values are counted, never written — the
                            // statement is the audit signal, the parameters are
                            // whatever row the operator was touching. (stdout is
                            // not an audit sink either; a real trail belongs in
                            // a table with an actor and a retention policy.)
                            //
                            // And for the same reason the values written inline
                            // as literals are masked: `ALTER ROLE app PASSWORD
                            // '…'` put the password in the production logs.
                            // Masked before the cut, so the cut cannot land
                            // inside a literal and keep half of it.
                            logger.info("[SQL Audit] WebSocket SQL execution", {
                                sql: redactSqlLiterals(String(sql)).substring(0, 500),
                                database: options?.database,
                                role: options?.role,
                                // The role the statement asked for is above;
                                // this is the one it ran as. They used to be
                                // assumed identical, so an execution that fell
                                // back to the owner was audited under the role
                                // it had failed to assume. That fallback is now
                                // an error everywhere except the documented
                                // `DISABLE_DB_ROLE_SWITCHING` opt-out — which is
                                // precisely the case this line still has to
                                // report honestly.
                                effectiveRole: effectiveSqlRole(options?.role),
                                paramCount: Array.isArray(options?.params) ? options.params.length : 0,
                                resultRows: Array.isArray(result) ? result.length : "unknown",
                                uid: auditSession?.user?.uid ?? "unknown",
                                roles: auditSession?.user?.roles ?? [],
                                isAdmin: auditSession?.user?.isAdmin ?? false,
                                ...(auditSession?.user?.impersonator ? { impersonatedBy: auditSession.user.impersonator } : {}),
                                requestId
                            });
                            const response = {
                                type: "EXECUTE_SQL_SUCCESS",
                                // The rows once, as `result`; the rest of the
                                // script's description beside them.
                                payload: {
                                    ...(script ? { ...scriptDescription(script), result } : { result }),
                                    ...(ranAs ? { effectiveRole: ranAs } : {})
                                },
                                requestId
                            };
                            ws.send(JSON.stringify(response));
                        } catch (sqlError: unknown) {
                            // A refusal, not a failure of the SQL: its own code,
                            // and a message that names the limit and the way
                            // round it.
                            if (sqlError instanceof SqlResultTooLargeError) {
                                ws.send(JSON.stringify({
                                    type: "ERROR",
                                    requestId,
                                    payload: { error: { message: sqlError.message, code: "RESULT_TOO_LARGE" } }
                                }));
                                break;
                            }
                            // This is a query execution error (e.g., syntax error, permission denied).
                            // We return it cleanly to the client without logging a server stack trace.
                            const errMsg = extractErrorMessage(sqlError);
                            sendError("ERROR", "SQL_ERROR", errMsg);
                        } finally {
                            if (cancel && requestId && sqlRuns.get(requestId) === cancel) sqlRuns.delete(requestId);
                        }
                    }
                        break;

                    case "CANCEL_SQL": {
                        // The run named is this socket's, or nothing: the map
                        // is per socket. `cancelled` says whether one was
                        // still in flight; the run itself answers on its own
                        // requestId, with the database's "canceling statement".
                        const target = (payload as { requestId?: unknown } | undefined)?.requestId;
                        const run = typeof target === "string" ? sqlRuns.get(target) : undefined;
                        run?.abort();
                        ws.send(JSON.stringify({
                            type: "CANCEL_SQL_SUCCESS",
                            requestId,
                            payload: { cancelled: run !== undefined }
                        }));
                    }
                        break;

                    case "FETCH_DATABASES": {
                        wsDebug("📚 [WebSocket Server] Processing FETCH_DATABASES request");
                        const delegate = await getScopedDelegate();
                        const admin = delegate.admin;
                        let databases: string[] = [];
                        if (isSQLAdmin(admin) && admin.fetchAvailableDatabases) {
                            databases = await admin.fetchAvailableDatabases();
                        }
                        wsDebug(`📚 [WebSocket Server] Fetched ${databases.length} databases.`);
                        const response = {
                            type: "FETCH_DATABASES_SUCCESS",
                            payload: { databases },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "FETCH_ROLES": {
                        wsDebug("👤 [WebSocket Server] Processing FETCH_ROLES request");
                        const delegate = await getScopedDelegate();
                        const admin = delegate.admin;
                        let roles: string[] = [];
                        if (isSQLAdmin(admin) && admin.fetchAvailableRoles) {
                            roles = await admin.fetchAvailableRoles();
                        }
                        wsDebug(`👤 [WebSocket Server] Fetched ${roles.length} roles.`);
                        const response = {
                            type: "FETCH_ROLES_SUCCESS",
                            payload: { roles },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "FETCH_APPLICATION_ROLES": {
                        wsDebug("👤 [WebSocket Server] Processing FETCH_APPLICATION_ROLES request");
                        const delegate = await getScopedDelegate();
                        const admin = delegate.admin;
                        let roles: string[] = [];
                        if (isSQLAdmin(admin) && admin.fetchApplicationRoles) {
                            roles = await admin.fetchApplicationRoles();
                        }
                        wsDebug(`👤 [WebSocket Server] Fetched ${roles.length} application roles.`);
                        const response = {
                            type: "FETCH_APPLICATION_ROLES_SUCCESS",
                            payload: { roles },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "FETCH_CURRENT_DATABASE": {
                        wsDebug("📚 [WebSocket Server] Processing FETCH_CURRENT_DATABASE request");
                        const delegate = await getScopedDelegate();
                        const admin = delegate.admin;
                        let database: string | undefined = undefined;
                        if (isSQLAdmin(admin) && admin.fetchCurrentDatabase) {
                            database = await admin.fetchCurrentDatabase();
                        }
                        const response = {
                            type: "FETCH_CURRENT_DATABASE_SUCCESS",
                            payload: { database },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "FETCH_UNMAPPED_TABLES": {
                        wsDebug("📋 [WebSocket Server] Processing FETCH_UNMAPPED_TABLES request");
                        const delegate = await getScopedDelegate();
                        const admin = delegate.admin;
                        let tables: string[] = [];
                        if (isSchemaAdmin(admin) && admin.fetchUnmappedTables) {
                            tables = await admin.fetchUnmappedTables(payload?.mappedPaths);
                        }
                        wsDebug(`📋 [WebSocket Server] Fetched ${tables.length} unmapped tables.`);
                        const response = {
                            type: "FETCH_UNMAPPED_TABLES_SUCCESS",
                            payload: { tables },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "FETCH_TABLE_METADATA": {
                        wsDebug("📋 [WebSocket Server] Processing FETCH_TABLE_METADATA request");
                        const { tableName } = payload;
                        const delegate = await getScopedDelegate();
                        const admin = delegate.admin;
                        let metadata: TableMetadata | undefined;
                        if (isSchemaAdmin(admin) && admin.fetchTableMetadata) {
                            metadata = await admin.fetchTableMetadata(tableName) as TableMetadata;
                        }
                        wsDebug(`📋 [WebSocket Server] Fetched metadata for table '${tableName}'. (${metadata?.columns?.length ?? 0} columns)`);
                        const response = {
                            type: "FETCH_TABLE_METADATA_SUCCESS",
                            payload: { metadata },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "CREATE_BRANCH": {
                        wsDebug("🌿 [WebSocket Server] Processing CREATE_BRANCH request");
                        const { name, options } = payload;
                        const delegate = await getScopedDelegate();
                        if (!delegate.admin?.createBranch) {
                            sendError("ERROR", "NOT_SUPPORTED", "Database branching is not available. Configure adminConnectionString.");
                            break;
                        }
                        const branch: BranchInfo = await delegate.admin.createBranch(name, options);
                        wsDebug(`🌿 [WebSocket Server] Branch created: ${branch.name}`);
                        const response = {
                            type: "CREATE_BRANCH_SUCCESS",
                            payload: { branch },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "DELETE_BRANCH": {
                        wsDebug("🗑️ [WebSocket Server] Processing DELETE_BRANCH request");
                        const { name: branchName } = payload;
                        const delegate = await getScopedDelegate();
                        if (!delegate.admin?.deleteBranch) {
                            sendError("ERROR", "NOT_SUPPORTED", "Database branching is not available.");
                            break;
                        }
                        await delegate.admin.deleteBranch(branchName);
                        wsDebug(`🗑️ [WebSocket Server] Branch deleted: ${branchName}`);
                        const response = {
                            type: "DELETE_BRANCH_SUCCESS",
                            payload: { success: true },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    case "LIST_BRANCHES": {
                        wsDebug("🌿 [WebSocket Server] Processing LIST_BRANCHES request");
                        const delegate = await getScopedDelegate();
                        let branches: BranchInfo[] = [];
                        if (delegate.admin?.listBranches) {
                            branches = await delegate.admin.listBranches();
                        }
                        wsDebug(`🌿 [WebSocket Server] Listed ${branches.length} branches.`);
                        const response = {
                            type: "LIST_BRANCHES_SUCCESS",
                            payload: { branches },
                            requestId
                        };
                        ws.send(JSON.stringify(response));
                    }
                        break;

                    // Route subscription messages, broadcast channels, and presence to RealtimeService
                    case "subscribe_collection":
                    case "subscribe_one":
                    case "unsubscribe":
                    case "join_channel":
                    case "leave_channel":
                    case "broadcast":
                    case "presence_track":
                    case "presence_untrack":
                    case "presence_state":
                    case "channel_history": {
                        wsDebug("🔄 [WebSocket Server] Routing realtime message to RealtimeService:", type);
                        // Attach auth context from the WS session so RLS-aware
                        // refetches read as the same principal the request
                        // frames do.
                        const authContext = sessionAuthContext(clientSessions.get(clientId));
                        // Let RealtimeService handle these messages
                        await realtimeService.handleClientMessage(clientId, {
                            type,
                            payload,
                            subscriptionId: payload?.subscriptionId
                        }, authContext);
                        break;
                    }

                    default:
                        // Answered, so the client's request settles with a
                        // reason rather than timing out on silence.
                        logger.warn("[WebSocket Server] Unknown message type", { detail: type });
                        throw ApiError.badRequest(
                            `Unknown message type '${String(type)}'.`,
                            "UNKNOWN_MESSAGE_TYPE"
                        );
                }
            } catch (error: unknown) {
                // A refused `limit` is the caller's mistake, not a server fault.
                // Left to the generic branch below it answers INTERNAL_ERROR
                // with the message suppressed in production — so the one thing
                // that would tell the caller what to send instead is exactly
                // what gets dropped. Answered here the way
                // `subscribe_collection` already answers it: INVALID_LIMIT,
                // message intact. The text names the ceiling and nothing else.
                if (error instanceof ListLimitError) {
                    logger.warn(`[WebSocket Server] Refused a list read: ${error.message}`);
                    ws.send(JSON.stringify({
                        type: "ERROR",
                        requestId,
                        payload: { error: { message: error.message,
code: "INVALID_LIMIT" } }
                    }));
                    return;
                }
                // "This server cannot branch" is a refusal too, and the same
                // reasoning applies twice over: the generic branch would drop
                // the text in production, and the text is the only thing that
                // says what to do instead. Studio renders it where the success
                // toast used to be.
                if (error instanceof BranchingUnsupportedError
                    || (error as Error)?.name === "BranchingUnsupportedError") {
                    const refusal = error as BranchingUnsupportedError;
                    logger.warn(`[WebSocket Server] Refused a branch operation: ${refusal.message}`);
                    ws.send(JSON.stringify({
                        type: "ERROR",
                        requestId,
                        payload: { error: { message: refusal.message,
code: "BRANCHING_UNSUPPORTED" } }
                    }));
                    return;
                }
                // A refused write is the caller's mistake, and its message is
                // the only thing that says what to send instead — the same
                // reasoning as `ListLimitError` above. Left to the generic
                // branch it becomes INTERNAL_ERROR with the text dropped in
                // production, so the socket would refuse the write and decline
                // to say why.
                //
                // "Refused" means whatever REST answers with the error's own
                // status, by the same predicate: an `ApiError`, and the
                // `CorabaseApiError` every collection-callback veto is. Listing
                // only the first here is how a `beforeDelete` veto reached the
                // admin panel as "An unexpected error occurred".
                // The database unreachable is said as that, the answer the
                // HTTP doors give, rather than as a server fault.
                const answer = declaredErrorAnswer(error)
                    ?? (isDatabaseUnreachable(error) ? declaredErrorAnswer(ApiError.databaseUnavailable()) : undefined);
                if (answer) {
                    const line = `[WebSocket Server] Refused: ${answer.code} ${answer.message}`;
                    if (answer.expected) logger.debug(line);
                    else logger.warn(line);
                    ws.send(JSON.stringify({
                        type: "ERROR",
                        requestId,
                        payload: { error: {
                            message: answer.message,
                            code: answer.code,
                            ...(answer.details !== undefined && { details: answer.details })
                        } }
                    }));
                    return;
                }
                logger.error("💥 [WebSocket Server] Error handling message", { error: error });
                if (error instanceof Error) {
                    logger.error("Stack trace", { detail: error.stack });
                }
                // Unwrap the cause chain: a Drizzle failure reports itself as
                // "Failed query: <sql> params:", which tells the user nothing and
                // echoes the statement back at them. The reason is in the cause.
                const errorMessage = process.env.NODE_ENV === "production"
                    ? "An unexpected error occurred"
                    : extractErrorMessage(error);
                const errorResponse = {
                    type: "ERROR",
                    requestId,
                    payload: {
                        error: {
                            message: errorMessage,
                            code: "INTERNAL_ERROR"
                        }
                    }
                };
                ws.send(JSON.stringify(errorResponse));
            }
        }));
    });

    // A peer that vanished without a close — lost signal, sleep, a forgotten
    // NAT mapping — is let go of once it stops answering pings. Stopped with
    // whichever goes first, like the identity sweep.
    const stopReaping = reapSilentSockets(wss);
    wss.on("close", stopReaping);
    if (typeof server.on === "function") server.on("close", stopReaping);

    // And what its sockets hold unread counts in the budget for all of the
    // process's sockets, not only in each one's own ceiling.
    const stopBudgeting = budgetSendBuffers(wss);
    wss.on("close", stopBudgeting);
    if (typeof server.on === "function") server.on("close", stopBudgeting);

    // The heartbeat a browser needs to notice a half-open socket, for the
    // sockets that asked for it. One timer for all of them.
    const stopHeartbeats = startHeartbeats(() => heartbeatSockets, heartbeatIntervalMs);
    wss.on("close", stopHeartbeats);
    if (typeof server.on === "function") server.on("close", stopHeartbeats);
}
