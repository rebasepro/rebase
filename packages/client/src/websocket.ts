import {
    DeleteProps,
    FetchCollectionProps,
    ListenCollectionProps,
    FetchOneProps,
    SaveProps,
    WebSocketMessage,
    WebSocketErrorPayload,
    CollectionUpdateMessage,
    CollectionUpdateMeta,
    SingleUpdateMessage,
    ChannelMessage,
    TableMetadata,
    BranchInfo,
    CorabaseApiError,
    type RealtimeConnectionState
} from "@corabase/types";
import { buildCompositeId, COMPOSITE_ID_SEPARATOR, warnDeprecated, withETag, type PrimaryKeyInfo } from "@corabase/common";
import { unref } from "@corabase/utils";
import { readSqlScriptResult } from "./sql-script";
import type { SqlScriptResult } from "@corabase/types";



/**
 * Extract error message and code from a WebSocket message payload.
 * Handles both `{ error: string }` and `{ error: { message, code } }` shapes.
 */
function extractMessageError(message: WebSocketMessage): { errorMessage: string; errorCode?: string } {
    const payload = message.payload as WebSocketErrorPayload | undefined;
    const errPayload = payload?.error;
    const errorMessage = typeof errPayload === "object"
        ? errPayload.message
        : payload?.message || (typeof errPayload === "string" ? errPayload : undefined) || message.error || "Unknown error";
    const errorCode = typeof errPayload === "object"
        ? errPayload.code
        : payload?.code;
    // Callers treat this as a string (`.toLowerCase()` in isAuthError). A frame
    // carrying a non-string here would throw inside the message handler, where
    // the surrounding try/catch would swallow it — and a subscription error that
    // never reaches its listener is a view stuck loading forever.
    const safeMessage = typeof errorMessage === "string"
        ? errorMessage
        : (errorMessage == null ? "Unknown error" : JSON.stringify(errorMessage));
    return { errorMessage: safeMessage,
errorCode };
}

/**
 * The error an `ERROR` frame describes, with the server's `details` when it
 * sent them — `{ stage, path }` for a collection-callback refusal, the object
 * the REST envelope carries for the same veto. `status` stays `undefined`:
 * a frame is not an HTTP response (see `CorabaseErrorInit.status`).
 */
function frameError(message: WebSocketMessage): CorabaseApiError {
    const { errorMessage, errorCode } = extractMessageError(message);
    const errPayload = (message.payload as WebSocketErrorPayload | undefined)?.error;
    const details = typeof errPayload === "object" && errPayload !== null ? errPayload.details : undefined;
    return new CorabaseApiError(errorMessage, { code: errorCode, details });
}

/**
 * A request whose socket closed after it was written and before the server
 * answered. The server may have run it. It is not re-sent — see `onclose`.
 */
function connectionLostError(): CorabaseApiError {
    return new CorabaseApiError(
        "The realtime connection closed before the server answered. The request may or may not have been applied, and it was not sent again.",
        { code: "CONNECTION_LOST" }
    );
}

/**
 * A request that got no answer within `requestTimeoutMs` of the call — whether
 * it waited in the queue for a socket the whole time, or was written and never
 * answered (a half-open connection looks exactly like that).
 */
function requestTimeoutError(written: boolean): CorabaseApiError {
    return new CorabaseApiError(
        written
            ? "The server did not answer the realtime request in time. It may or may not have been applied."
            : "The realtime request timed out before it could be sent. It was not applied.",
        { code: "REQUEST_TIMEOUT" }
    );
}

/**
 * What a live subscription or a joined channel is told, once, when the
 * connection has been down for longer than a blip. The registration is kept and
 * resumes when the socket is back.
 */
function realtimeLostError(refusal?: CorabaseApiError): CorabaseApiError {
    if (refusal) {
        return new CorabaseApiError(
            `The server refused this realtime connection (${refusal.code}: ${refusal.message}), so live data is not ` +
            "updating. The client keeps retrying, more slowly each time, and refreshes this subscription once it is let in.",
            { code: "CONNECTION_LOST", details: { reason: refusal.code }, cause: refusal }
        );
    }
    return new CorabaseApiError(
        "The realtime connection is down, so live data is not updating. The client keeps reconnecting and refreshes this subscription when the connection is back.",
        { code: "CONNECTION_LOST" }
    );
}

/**
 * Whether `error` is the server refusing this socket for its per-user ceiling
 * (`REALTIME_MAX_SOCKETS_PER_USER`): it answers AUTHENTICATE with
 * `TOO_MANY_SOCKETS` and closes the socket.
 */
function isSocketCeilingRefusal(error: unknown): error is CorabaseApiError {
    return error instanceof CorabaseApiError && error.code === "TOO_MANY_SOCKETS";
}

/** A global debugging switch, under its name or the one it had before the rename to Corabase. */
function globalSwitchOn(name: string, legacyName: string): boolean {
    return Reflect.get(globalThis, name) === true || Reflect.get(globalThis, legacyName) === true;
}

/**
 * Whether realtime debugging is on: `globalThis.__CORABASE_DEBUG_REALTIME__ = true`
 * (or the old `__REBASE_DEBUG_REALTIME__`), set from a console or a test. While
 * it is, each refetched row that differs from the one held is explained key by
 * key with `console.debug`.
 */
function realtimeDebugOn(): boolean {
    return globalSwitchOn("__CORABASE_DEBUG_REALTIME__", "__REBASE_DEBUG_REALTIME__");
}

/**
 * The `localStorage` key that turns connection logging on for one browser,
 * without a code change or a rebuild: `localStorage.setItem("corabase_debug", "1")`
 * in its console. For a page that loads the client as a plain script, where
 * `createCorabaseClient({ debug: true })` means editing and redeploying the site.
 */
const DEBUG_STORAGE_KEY = "corabase_debug";

/** {@link DEBUG_STORAGE_KEY} before the rename to Corabase, still read. */
const LEGACY_DEBUG_STORAGE_KEY = "rebase_debug";

/**
 * Whether connection logging was switched on from outside the code:
 * `globalThis.__CORABASE_DEBUG__`, `globalThis.__CORABASE_DEBUG_REALTIME__` (which
 * also explains refetched rows), or {@link DEBUG_STORAGE_KEY} in this
 * browser's `localStorage` — or any of them under its old `rebase` name. Read at each line, so it can be switched on in a
 * console without reloading a page whose socket is already open.
 */
function debugSwitchedOn(): boolean {
    if (globalSwitchOn("__CORABASE_DEBUG__", "__REBASE_DEBUG__") || realtimeDebugOn()) return true;
    // Only a browser's: Node 25 has a `localStorage` of its own, which warns
    // when it is touched without `--localstorage-file`.
    if (typeof window === "undefined" || typeof localStorage === "undefined") return false;
    try {
        const value = localStorage.getItem(DEBUG_STORAGE_KEY) ?? localStorage.getItem(LEGACY_DEBUG_STORAGE_KEY);
        return value === "1" || value === "true";
    } catch {
        // Storage refused: a sandboxed frame, blocked site data.
        return false;
    }
}

/**
 * The codes an `AUTHENTICATE` is refused with when the server will not honour
 * the session: the token does not verify or has expired, the session was
 * revoked or its account is gone (`SESSION_REVOKED`), the account is disabled
 * (`ACCOUNT_DISABLED`) — the codes the HTTP routes answer the same token with.
 * An answer, not a failure: asking again with the same token gets the same one.
 */
const SESSION_REFUSAL_CODES = new Set(["INVALID_TOKEN", "TOKEN_EXPIRED", "JWT_EXPIRED", "SESSION_REVOKED", "ACCOUNT_DISABLED", "SESSION_ENDED"]);

function isSessionRefusal(error: unknown): error is CorabaseApiError {
    return error instanceof CorabaseApiError && typeof error.code === "string" && SESSION_REFUSAL_CODES.has(error.code);
}

/** The ceiling of the reconnect backoff. */
const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * The shortest reconnect delay. Each delay is drawn from the whole of its step
 * (full jitter), so without a floor a redial could land the instant the socket
 * dropped — before a restarting server has any chance of being back.
 */
const MIN_RECONNECT_DELAY_MS = 250;

/**
 * How long the connection is down before the outage is reported: every
 * registration is told `CONNECTION_LOST` and {@link CorabaseWebSocketClient.state}
 * reads `disconnected`. The first three steps of the backoff, 2 + 4 + 8 s.
 *
 * Measured from the drop rather than counted in redials: with full jitter,
 * three redials can all fail within the first second, and a server restart
 * that short is a blip, not an outage.
 */
const OUTAGE_REPORT_AFTER_MS = 14_000;

/**
 * What this client opts into when it opens the socket, named on the URL as
 * `?corabase_caps=` — the server's `socket-opt-ins.ts` says what each one does.
 * A server that knows them answers with a `hello` listing the ones it will
 * honour; an older one ignores the parameter, sends no `hello`, and the
 * client goes on as it did before there were any.
 */
const SOCKET_OPT_IN_PARAM = "corabase_caps";
const SOCKET_OPT_INS = ["heartbeat", "channel_seq", "cancel_sql", "ping"];

/**
 * The query parameter naming the group a socket belongs to. A platform that
 * routes on it sends sockets with the same value to the same instance; the
 * server itself never reads it.
 */
const SOCKET_AFFINITY_PARAM = "affinity";

/** Slack on top of two heartbeat intervals before a silent socket is given up on. */
const HEARTBEAT_GRACE_MS = 5_000;

/**
 * How long a socket has to answer the `ping` sent when the page wakes, in ms,
 * before it is given up on. Long enough for a phone's radio to come back.
 */
const WAKE_PROBE_TIMEOUT_MS = 10_000;

/**
 * Who ended a socket, as the `disconnect` event says it.
 *
 * - `server`: a close frame or a dropped connection (deploy, scale-in, proxy
 *   reload, network) — the close code says which.
 * - `heartbeat`: this client gave up on it after two missed heartbeats.
 * - `probe`: this client gave up on it when it did not answer the `ping` sent
 *   as the page woke.
 * - `client`: this client closed it to sign in again (close code 4000).
 */
export type RealtimeDisconnectCause = "server" | "heartbeat" | "probe" | "client";

/** What the `disconnect` event carries. */
export interface RealtimeDisconnectInfo {
    /** The close code, when a close frame said one (1006 for a connection that just went). */
    code?: number;
    /** The close reason the other side gave, when it gave one. */
    reason?: string;
    cause: RealtimeDisconnectCause;
    /** How long the socket had been open, in ms (0 when it never opened). */
    openForMs: number;
    /** How long since anything arrived on it, in ms. */
    silentForMs: number;
}

/** The code and reason of a `close` event, read without trusting its shape. */
function closeEventDetails(event: unknown): { code?: number; reason?: string } {
    if (typeof event !== "object" || event === null) return {};
    const code = "code" in event && typeof event.code === "number" ? event.code : undefined;
    const reason = "reason" in event && typeof event.reason === "string" && event.reason !== "" ? event.reason : undefined;
    return { code, reason };
}

/**
 * `url` with the opt-ins named on it, and `affinity` when there is one.
 * Appended rather than rebuilt through `URL`, which would rewrite the address
 * the caller gave (a bare origin gains a `/`).
 *
 * `affinity` replaces one already in `url`: a router takes one value, and it
 * may not be the last.
 */
function withOptIns(url: string, affinity?: string): string {
    const queryAt = url.indexOf("?");
    const address = queryAt === -1 ? url : url.slice(0, queryAt);
    const params = queryAt === -1 ? [] : url.slice(queryAt + 1).split("&");
    return `${address}?${[
        ...(affinity ? params.filter((param) => !param.startsWith(`${SOCKET_AFFINITY_PARAM}=`)) : params),
        ...(affinity ? [`${SOCKET_AFFINITY_PARAM}=${encodeURIComponent(affinity)}`] : []),
        `${SOCKET_OPT_IN_PARAM}=${SOCKET_OPT_INS.join(",")}`
    ].join("&")}`;
}

/** A frame waiting in `messageQueue`, carrying the handlers of the promise its caller holds. */
type QueuedFrame = Record<string, unknown> & {
    _queuedResolve?: (value: unknown) => void;
    _queuedReject?: (error: Error) => void;
};

/**
 * A socket handler slot, declared with method syntax so its parameter is
 * compared bivariantly — the way an `on…` slot is assigned in practice. The
 * DOM `WebSocket` hands its handlers a `MessageEvent`/`CloseEvent`, Node's `ws`
 * its own event classes, a test fake a plain `{ data }`; the client reads
 * nothing but a message's `data`, so all of them fit.
 */
type SocketHandler<E> = { bivarianceHack(event: E): void }["bivarianceHack"];

/**
 * The part of a WebSocket this client uses: open/message/close/error slots,
 * `readyState`, `send` and `close`. The DOM `WebSocket`, Node's `ws` and a
 * hand-written fake all satisfy it — `typeof WebSocket` asked for the whole DOM
 * class, which `ws` is not, so a Node caller had to cast to pass one.
 */
export interface RealtimeSocket {
    readonly readyState: number;
    onopen: SocketHandler<unknown> | null;
    onmessage: SocketHandler<{ data: unknown }> | null;
    onclose: SocketHandler<unknown> | null;
    onerror: SocketHandler<unknown> | null;
    send(data: string): void;
    close(code?: number, reason?: string): void;
}

/** A constructor for a {@link RealtimeSocket}, with the `OPEN` state constant. */
export interface RealtimeSocketConstructor {
    new (url: string): RealtimeSocket;
    readonly OPEN: number;
}

export interface CorabaseWebSocketConfig {
    websocketUrl: string;
    /** The group this socket belongs to — see `RealtimeClientOptions.affinity`. */
    affinity?: string;
    /**
     * Where the token the socket authenticates with comes from, asked each
     * time it authenticates. A falsy answer leaves it anonymous.
     */
    getAuthToken?: () => Promise<string | null>;
    /** Optional WebSocket constructor to override globalThis.WebSocket (e.g. for Node environments) */
    WebSocket?: RealtimeSocketConstructor;
    /** Callback to handle unauthorized requests or token expiration (refreshes auth session) */
    onUnauthorized?: () => Promise<boolean>;
    /**
     * Sign in as this user rather than as the token's own — the socket half of
     * `CorabaseClientConfig.impersonate`. Sent with every `AUTHENTICATE`.
     */
    impersonate?: string;
    /**
     * Log the connection's progress — opened, signed in, closed, redialling —
     * with `console.debug`. Off by default. See `CreateCorabaseClientOptions.debug`.
     */
    debug?: boolean;
}


/**
 * Broadcast and presence frames.
 *
 * Fire-and-forget (the server sends no response envelope), and exempt from the
 * client-side auth gate — a public channel is usable without an account.
 */
const CHANNEL_MESSAGE_TYPES = new Set([
    "join_channel",
    "leave_channel",
    "broadcast",
    "presence_track",
    "presence_untrack",
    "presence_state",
    // The catch-up request. Like `presence_state`, its answer comes back as a
    // channel-addressed frame rather than a response envelope, so it must not
    // be given a pending request to wait on.
    "channel_history"
]);

/**
 * Subscription frames. Like channel frames they get no response envelope, and
 * like them they go out without an account when there is none: whether an
 * anonymous visitor may subscribe is the server's `requireAuth` to decide, and
 * a server that refuses answers the frame, which reaches the listener's
 * `onError`.
 */
const SUBSCRIPTION_MESSAGE_TYPES = new Set([
    "subscribe_collection",
    "subscribe_one",
    "unsubscribe"
]);

/**
 * The token getter's "there is no account" — an empty token, or its own
 * "not logged in". Distinct from a getter that failed, which says nothing about
 * whether there is one.
 */
function isNotSignedIn(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("not logged in");
}

/**
 * The other direction: the frame types the *server* addresses by channel.
 *
 * Not the mirror of {@link CHANNEL_MESSAGE_TYPES} — a request and its answer
 * have different names (`presence_state` is the one type in both) — so the two
 * sets are listed separately rather than derived from each other. These are
 * exactly the members of `ChannelMessage`; adding one here without declaring it
 * there leaves the handler with a frame it cannot read.
 */
const CHANNEL_FRAME_TYPES = new Set([
    "broadcast",
    // The number the sender's own retained broadcast took (`channel_seq`).
    "broadcast_ack",
    "presence_state",
    "presence_diff",
    "channel_history",
    // A refusal about a channel. Fire-and-forget frames have no pending request
    // to reject, so this is the only way one becomes visible to the caller.
    "error",
    "ERROR"
]);

/**
 * Low-level realtime WebSocket client.
 *
 * @internal Not a stable app-facing API. `createCorabaseClient()` constructs and
 * manages this internally (exposed as `client.ws`, typed by the minimal
 * `CorabaseWebSocket` contract in `@corabase/types`). It stays exported from the
 * package root for the same reason it always was — a data-source driver may
 * instantiate it directly — but nothing in this repo does since
 * `@corabase/client-postgres` was removed; its surface may change without a
 * major bump.
 */
/**
 * Narrow a frame to the collection-update shape. See its use below.
 *
 * `WebSocketMessage.type` is `string`, so the message types that extend it do
 * not form a discriminated union and `type === "collection_update"` narrows
 * nothing on its own.
 */
function isCollectionUpdate(message: WebSocketMessage): message is CollectionUpdateMessage {
    return message.type === "collection_update";
}

/**
 * Narrow a frame to one of the channel-addressed shapes.
 *
 * Both halves of the test are load-bearing. The type says which member of
 * {@link ChannelMessage} it is; `channel` is what a channel frame is *addressed
 * by*, and an `ERROR` from a server older than the change that names the
 * channel has none — it is a generic error, and falls through to the catch-all
 * warning rather than being delivered to a channel that was never named.
 */
function isChannelMessage(message: WebSocketMessage): message is ChannelMessage {
    return typeof message.channel === "string" && CHANNEL_FRAME_TYPES.has(message.type);
}

/** The code of a channel `ERROR` frame, if it is one and carries a code. */
export function channelErrorCode(message: ChannelMessage): string | undefined {
    if (message.type !== "ERROR" && message.type !== "error") return undefined;
    const raw: unknown = message.payload?.error;
    if (raw && typeof raw === "object" && "code" in raw && typeof raw.code === "string") return raw.code;
    return undefined;
}

/**
 * The name of the collection config an admin panel handed beside a data
 * call's path, if it handed one: what a subscription key carries of it.
 */
function viewCollectionName(value: unknown): string | undefined {
    return typeof value === "object" && value !== null && "name" in value && typeof value.name === "string" ? value.name : undefined;
}

export class CorabaseWebSocketClient {
    private websocketUrl: string;
    private affinity?: string;
    private ws: RealtimeSocket | null = null;
    /**
     * Where the socket's token comes from. A client built by
     * `createCorabaseClient()` resolves it through the HTTP transport, so
     * `client.setAuthTokenGetter()` and `client.setToken()` reach both.
     */
    public getAuthToken?: () => Promise<string | null>;
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    /** Channel-name → handlers, for broadcast and presence frames. */
    private channelHandlers = new Map<string, Set<(message: ChannelMessage) => void>>();

    /** Set by `close()`. Blocks any later operation from silently redialling. */
    private closedByCaller = false;

    /**
     * Set when the backoff budget ran out with nothing registered, cleared by
     * anything that earns a fresh one.
     *
     * Only reachable with nothing registered: while a subscription or a joined
     * channel exists the client never stops retrying (see `attemptReconnect`).
     * And it is not final like {@link closedByCaller} — nobody *asked* for the
     * socket to stay down, so the next subscribe dials again.
     */
    private gaveUp = false;

    /** See {@link state}. */
    private connectionState: RealtimeConnectionState = "idle";
    private stateListeners = new Set<(state: RealtimeConnectionState) => void>();

    /**
     * Whether the current outage has been reported to the registrations as
     * `CONNECTION_LOST`. Once per outage: cleared when a socket opens.
     */
    private outageReported = false;

    /**
     * Where the connection is.
     *
     * - `idle` — no socket, and none wanted yet (the connection is lazy), or
     *   the last one was dropped by a sign-out.
     * - `connecting` — dialling, with no outage in progress.
     * - `connected` — the socket is open.
     * - `reconnecting` — the socket dropped and the client is redialling. A
     *   blip, so far: nothing has been reported.
     * - `disconnected` — the outage has outlasted the blip budget. Every
     *   subscription and joined channel has been told `CONNECTION_LOST` once;
     *   the client keeps redialling (every 30 s at most) while any exists.
     * - `closed` — `client.close()`. Final.
     */
    public get state(): RealtimeConnectionState {
        return this.connectionState;
    }

    /** Called on every change of {@link state}. Returns the unsubscribe. */
    public onStateChange(listener: (state: RealtimeConnectionState) => void): () => void {
        this.stateListeners.add(listener);
        return () => {
            this.stateListeners.delete(listener);
        };
    }

    private setState(next: RealtimeConnectionState): void {
        if (next === this.connectionState) return;
        this.connectionState = next;
        for (const listener of [...this.stateListeners]) {
            try {
                listener(next);
            } catch (error) {
                console.error("Error in realtime state listener:", error);
            }
        }
    }

    /**
     * Whether a socket exists at all (open or still opening).
     *
     * Lets callers distinguish "authenticate the live socket" from "there is
     * nothing to authenticate yet", without that question forcing a dial.
     */
    public get hasSocket(): boolean {
        return this.ws !== null;
    }

    /** So the "no WebSocket in this environment" warning is said once, not per call. */
    private warnedNoWebSocket = false;

    /**
     * What the server said in its `hello` it does for this socket: empty
     * until then, after a close, and for a server that sends no `hello`.
     */
    private serverOptIns: ReadonlySet<string> = new Set();
    /** This socket's id on the server, from its `hello` (with `channel_seq`). */
    private serverClientId: string | undefined;
    /** When the current socket last delivered anything, heartbeats included. */
    private lastFrameAt = 0;
    /** When the current socket opened, for the `disconnect` event. */
    private socketOpenedAt = 0;
    private livenessTimer: ReturnType<typeof setInterval> | null = null;
    /** The current wake probe: when it was sent, and when it must have been answered by. */
    private wakeProbe: { sentAt: number; deadline: number } | null = null;
    /**
     * Why this client is about to close the current socket itself, read by its
     * close handler so the `disconnect` event names the cause.
     */
    private closingFor: RealtimeDisconnectCause | null = null;
    /** Give up on the current socket as though it had closed. Set per socket. */
    private dropSocket: ((cause: RealtimeDisconnectCause) => void) | null = null;

    /** Whether the server agreed, in its `hello`, to `name` for this socket. */
    public hasServerOptIn(name: string): boolean {
        return this.serverOptIns.has(name);
    }

    /**
     * This socket's id on the server, as its broadcasts' `senderId` in a
     * channel's history. Known once a server that numbers retained channels
     * for it (`channel_seq`) has said hello.
     */
    public get socketClientId(): string | undefined {
        return this.serverClientId;
    }

    /** Subscribe to broadcast/presence frames for one channel. */
    public onChannelMessage(channel: string, handler: (message: ChannelMessage) => void): () => void {
        if (!this.channelHandlers.has(channel)) this.channelHandlers.set(channel, new Set());
        this.channelHandlers.get(channel)!.add(handler);
        return () => {
            const handlers = this.channelHandlers.get(channel);
            if (!handlers) return;
            handlers.delete(handler);
            if (handlers.size === 0) this.channelHandlers.delete(channel);
        };
    }

    /** Notified after the socket comes back, so channels can re-join. */
    public onReconnect(handler: () => void): () => void {
        return this.on("reconnect", handler);
    }

    /**
     * Notified once per outage that outlasted a blip, with the
     * `CONNECTION_LOST` error — so a joined channel can tell its `onError`
     * handlers, as subscriptions are told through theirs.
     */
    public onConnectionLost(handler: (error: CorabaseApiError) => void): () => void {
        this.connectionLostHandlers.add(handler);
        return () => {
            this.connectionLostHandlers.delete(handler);
        };
    }

    private connectionLostHandlers = new Set<(error: CorabaseApiError) => void>();

    public on(event: "connect" | "disconnect" | "reconnect" | "error", cb: (...args: unknown[]) => void) {
        if (!this.listeners.has(event)) {
            this.listeners.set(event, new Set());
        }
        this.listeners.get(event)!.add(cb);
        return () => this.listeners.get(event)!.delete(cb);
    }

    private emit(event: string, ...args: unknown[]) {
        if (this.listeners.has(event)) {
            this.listeners.get(event)!.forEach(cb => cb(...args));
        }
    }

    // New: Subscription deduplication management with optimizations
    private collectionSubscriptions = new Map<string, {
        backendSubscriptionId: string;
        callbacks: Map<string, {
            onUpdate: (rows: Record<string, unknown>[], meta?: CollectionUpdateMeta) => void;
            onError?: (error: Error) => void;
        }>;
        props: Omit<ListenCollectionProps, "onUpdate" | "onError">;
        latestData?: Record<string, unknown>[]; // Cache the latest flat rows
        /**
         * The `meta` of the last frame — total, hasMore, nextCursor.
         *
         * Cached beside the rows so a listener attaching to an existing
         * subscription is replayed both, rather than the rows alone and a
         * `meta` it has to go and fetch.
         */
        latestMeta?: CollectionUpdateMeta;
        lastUpdated?: number; // Timestamp for cache invalidation
        isInitialDataReceived?: boolean; // Track if we got initial data
        /**
         * A `subscribe_collection` frame is on the wire and its initial payload
         * has not arrived yet. Without this, a subscription whose subscribe
         * failed is indistinguishable from one still loading, and every later
         * listener attaches to it and waits forever.
         */
        subscribeInFlight?: boolean;
        /**
         * Watchdog for the above. `subscribe_collection` expects no response
         * envelope, so it is not covered by `pendingRequests`' timeout — a lost
         * initial payload would otherwise hang the subscription indefinitely.
         */
        subscribeTimeout?: ReturnType<typeof setTimeout>;
        /**
         * The key columns of this collection, as told by the server on a patch.
         * Rows are columns only, and the SDK holds no collection config, so
         * without this there is nothing to derive an address from.
         */
        pks?: PrimaryKeyInfo[];
    }>();

    private singleSubscriptions = new Map<string, {
        backendSubscriptionId: string;
        callbacks: Map<string, {
            onUpdate: (row: Record<string, unknown> | null) => void;
            onError?: (error: Error) => void;
        }>;
        props: FetchOneProps;
        latestData?: Record<string, unknown> | null; // Cache the latest flat row
        lastUpdated?: number; // Timestamp for cache invalidation
        isInitialDataReceived?: boolean; // Track if we got initial data
        /** See the collection subscription counterparts. */
        subscribeInFlight?: boolean;
        subscribeTimeout?: ReturnType<typeof setTimeout>;
    }>();

    // Maps to quickly find subscription by backend subscription ID
    private backendToCollectionKey = new Map<string, string>();
    private backendToEntityKey = new Map<string, string>();


    private pendingRequests = new Map<string, {
        resolve: (p: unknown) => void;
        reject: (p: Error) => void;
        message?: Record<string, unknown> & { _queuedResolve?: (p: unknown) => void; _queuedReject?: (p: Error) => void }
    }>();
    private reconnectAttempts = 0;
    /**
     * With nothing registered, how many failed redials before the client stops
     * trying until something asks for the connection. With a registration it
     * never stops.
     */
    private maxReconnectAttempts = 5;
    /**
     * Reports the outage once the connection has been down for
     * {@link OUTAGE_REPORT_AFTER_MS}. Armed by the first redial after a drop,
     * cleared when a socket opens or the caller disconnects.
     */
    private outageTimer: ReturnType<typeof setTimeout> | null = null;
    /**
     * Whether a socket of this client has ever opened — what makes the next
     * open a *reconnect*, whose server has forgotten every subscription and
     * channel membership and must be told them again.
     *
     * Not `reconnectAttempts > 0`: that counter is a backoff budget, and a
     * fresh one (after giving up, or after a sign-out dropped the socket)
     * starts at zero, so the socket that finally came back looked like a first
     * connect and nothing was re-sent.
     */
    private hadConnection = false;
    private isConnected = false;
    private messageQueue: Record<string, unknown>[] = [];
    private requestTimeoutMs = 30000;
    private subscriptionTimeoutMs = 30000;
    private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;

    private isAuthenticated = false;
    private authPromise: Promise<void> | null = null;
    private WebSocketConstructor: RealtimeSocketConstructor | undefined;
    public onUnauthorized?: () => Promise<boolean>;
    private refreshInProgress: Promise<boolean> | null = null;
    private readonly impersonate?: string;
    private readonly debug: boolean;

    /**
     * Connection chatter: the socket opened, signed in, closed, is redialling.
     *
     * Silent unless asked for, with the `debug` option or
     * {@link debugSwitchedOn}. It used to go to `console.debug` in every
     * browser: a public page printed "Connected to PostgreSQL backend" and
     * "WebSocket auto-authenticated" to each visitor's console, naming the
     * backend on every load. In Node, where `console.debug` is `console.log`,
     * it opened a script's stdout ahead of what the script prints. Warnings and
     * errors are not chatter and are always written.
     */
    private connectionDebug(...args: unknown[]): void {
        if (!this.debug && !debugSwitchedOn()) return;
        console.debug(...args);
    }

    constructor(config: CorabaseWebSocketConfig) {
        this.websocketUrl = config.websocketUrl;
        this.affinity = config.affinity;
        this.getAuthToken = config.getAuthToken;
        this.onUnauthorized = config.onUnauthorized;
        this.impersonate = config.impersonate;
        this.debug = config.debug === true;
        this.WebSocketConstructor = config.WebSocket || (typeof WebSocket !== "undefined" ? WebSocket : undefined);

        // Deliberately does NOT dial here. Constructing the client is not a
        // statement that the app wants a socket — `createCorabaseClient` builds
        // one whenever realtime is not explicitly disabled, so connecting here
        // opened a socket on every page load of every app that merely *might*
        // subscribe later. Anonymous-first apps paid that on every visit, to
        // authenticate with nothing, which left them choosing between "socket
        // on every page load" and "no channels at all".
        //
        // The environment warning is also deferred: an app that never
        // subscribes should say nothing at all. See `ensureConnected`.
    }

    /**
     * Name the group this socket belongs to, or clear it with `null`. Read at
     * each dial, so a socket already open stays where it is until it redials.
     */
    public setAffinity(key: string | null): void {
        this.affinity = key ?? undefined;
    }

    /**
     * Open the socket if it is not open (or opening) already.
     *
     * Idempotent, synchronous, and safe to call on every operation that needs a
     * live socket — `initWebSocket` already no-ops on an open socket and is
     * re-entrant, since the reconnect path has always called it.
     */
    public ensureConnected(): void {
        // An explicit `close()` is final. Without this, one queued frame could
        // redial a socket the caller just released and keep a Node process
        // alive forever.
        if (this.closedByCaller) return;
        if (!this.WebSocketConstructor) {
            if (!this.warnedNoWebSocket) {
                this.warnedNoWebSocket = true;
                console.warn("WebSocket is not defined in this environment. Realtime subscriptions will not work unless you provide a WebSocket implementation in the config.");
            }
            return;
        }
        this.installNetworkListeners();
        if (this.ws || this.reconnectTimeout) return;
        // A caller asking for a connection is a fresh reason to try, so it also
        // buys a fresh backoff budget. Without this, the first `subscribe`
        // after a give-up would exhaust the counter on attempt one.
        if (this.gaveUp) {
            this.gaveUp = false;
            this.reconnectAttempts = 0;
            this.outageReported = false;
        }
        // A fresh dial — not a retry inside an outage, which keeps its state.
        if (!this.outageReported) this.setState("connecting");
        this.initWebSocket();
    }

    /**
     * Dial now rather than at the next backoff step — the browser says the
     * network is back, or the tab is in front of the user again. Both are the
     * usual end of an outage; neither fires for a server restart, which the
     * backoff covers.
     */
    private retryNow(reason: string): void {
        if (this.closedByCaller) return;
        if (this.connectionState !== "reconnecting" && this.connectionState !== "disconnected") return;
        // A dial is already on its way.
        if (this.ws) return;
        this.connectionDebug(`${reason} — retrying the realtime connection`);
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        this.gaveUp = false;
        this.reconnectAttempts = 0;
        this.initWebSocket();
    }

    /**
     * `online` and `visibilitychange`. Registered lazily so a Node client, or a
     * page that never subscribes, adds no listener.
     */
    private installNetworkListeners() {
        if (this.onlineListener || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
        this.onlineListener = () => this.retryNow("Network is back");
        window.addEventListener("online", this.onlineListener);
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
            this.visibilityListener = () => {
                if (document.visibilityState !== "visible") return;
                this.retryNow("Tab is visible again");
                // A socket that says it is open may have died while the page
                // slept: ask it, rather than judge it on a silence the page
                // itself caused.
                this.probeAfterWake();
            };
            document.addEventListener("visibilitychange", this.visibilityListener);
        }
    }

    private removeNetworkListeners() {
        if (this.onlineListener && typeof window !== "undefined") {
            window.removeEventListener("online", this.onlineListener);
        }
        if (this.visibilityListener && typeof document !== "undefined") {
            document.removeEventListener("visibilitychange", this.visibilityListener);
        }
        this.onlineListener = null;
        this.visibilityListener = null;
    }

    private onlineListener: (() => void) | null = null;
    private visibilityListener: (() => void) | null = null;

    /** The session this socket's server refused, and why. Cleared when a socket opens. */
    private refusedSession: { token: string; error: CorabaseApiError } | null = null;

    /**
     * Whether `error` is the server refusing the session `token` signs in as —
     * revoked, its account gone or disabled, a token that does not verify. Said
     * once per socket and token, as a warning that names the code.
     */
    private noteSessionRefused(token: string, error: unknown): boolean {
        if (!isSessionRefusal(error)) return false;
        if (this.refusedSession?.token !== token) {
            this.refusedSession = { token, error };
            console.warn(
                `[Corabase] Realtime: the server refused this session (${error.code}: ${error.message}). ` +
                "The socket is connected but not signed in, and what needs an account is refused with that code."
            );
        }
        return true;
    }

    /** Whether the current run of ceiling refusals has been said in the console. */
    private socketCeilingWarned = false;

    /**
     * The server refused this socket for its per-user ceiling. Said once per
     * run of refusals, as a warning, and reported to every registration at
     * once as an outage — a refusal is not a blip that the next dial fixes.
     */
    private noteSocketCeiling(error: CorabaseApiError): void {
        if (!this.socketCeilingWarned) {
            this.socketCeilingWarned = true;
            console.warn(
                `[Corabase] Realtime: the server refused this connection (${error.code}: ${error.message}). ` +
                "Live data is not updating; the client retries, more slowly each time, until another connection closes."
            );
        }
        this.clearOutageTimer();
        this.reportConnectionLost(error);
    }

    /**
     * Authenticate the WebSocket connection
     */
    /**
     * {@link authenticate}, asked again a few times when the server could not
     * answer (its auth store busy, `ROLE_LOOKUP_FAILED`, a timeout) — not when
     * it refused the session or the socket ceiling, which a retry cannot
     * change. Stops as soon as `socket` is no longer this client's.
     */
    private async authenticateRetrying(token: string, socket: RealtimeSocket): Promise<void> {
        const delays = [500, 1500, 3500];
        for (let attempt = 0; ; attempt++) {
            try {
                await this.authenticate(token);
                return;
            } catch (error) {
                if (attempt >= delays.length || this.ws !== socket || isSocketCeilingRefusal(error) || isSessionRefusal(error)) throw error;
                await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
                if (this.ws !== socket) throw error;
            }
        }
    }

    /** A sign-in again after a channel was refused for not being signed in, in flight. */
    private channelAuthRecovery: Promise<void> | null = null;

    /**
     * A channel frame refused `UNAUTHORIZED` while this client holds a way to
     * get a token: the socket is open but not signed in (an authentication that
     * failed on a reconnect, a token that expired). Nothing else signs it in —
     * channel frames expect no answer, so the refusal reaches only the channel —
     * and every later frame is refused the same way. Sign in again, once for
     * all the channels that noticed, and have them re-join.
     */
    private recoverChannelAuth(): void {
        if (this.channelAuthRecovery || !this.getAuthToken || this.isAuthenticated) return;
        const socket = this.ws;
        this.channelAuthRecovery = (async () => {
            try {
                const token = await this.getAuthToken!();
                if (!token || !socket || this.ws !== socket) return;
                await this.authenticateRetrying(token, socket);
                if (this.ws === socket) this.emit("reconnect");
            } catch (error) {
                this.connectionDebug("Could not sign the socket in again for a channel:", (error as Error)?.message || error);
            } finally {
                // a little apart, so a refusal storm is one attempt, not hundreds
                setTimeout(() => { this.channelAuthRecovery = null; }, 2000);
            }
        })();
    }

    async authenticate(token: string): Promise<void> {
        return new Promise((resolve, reject) => {
            // Random suffix, like every other request id here. Two auth
            // attempts started in the same millisecond produced the same id,
            // and `pendingRequests` is a Map: the second registration replaced
            // the first, so one caller's promise was never settled either way.
            const requestId = `auth_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

            const timeout = setTimeout(() => {
                this.pendingRequests.delete(requestId);
                // `authPromise` belongs to `ensureAuthenticated`, which clears
                // it when the whole attempt — retries included — settles.
                // Clearing it here let a second attempt start while this one
                // was still retrying.
                reject(new Error("Authentication timeout"));
            }, 30000);

            this.pendingRequests.set(requestId, {
                resolve: () => {
                    clearTimeout(timeout);
                    this.isAuthenticated = true;
                    resolve();
                },
                reject: (error) => {
                    clearTimeout(timeout);
                    reject(error);
                }
            });

            const message = {
                type: "AUTHENTICATE",
                requestId,
                payload: this.impersonate !== undefined ? { token, impersonate: this.impersonate } : { token }
            };

            if (!this.isConnected || !this.ws) {
                this.messageQueue.unshift(message); // Auth should be first
            } else {
                this.ws.send(JSON.stringify(message));
            }
        });
    }

    /**
     * Replace where this socket's token comes from, and authenticate an open,
     * unauthenticated socket with it.
     *
     * @deprecated Use `client.setAuthTokenGetter()` instead — on a client from
     * `createCorabaseClient()` the socket already resolves its token through it,
     * together with HTTP, and setting one here splits the two. Will be removed
     * in a future release.
     */
    setAuthTokenGetter(getAuthToken: () => Promise<string | null>): void {
        warnDeprecated(
            "CorabaseWebSocketClient.setAuthTokenGetter",
            "`client.ws.setAuthTokenGetter()` is deprecated; use `client.setAuthTokenGetter()`, " +
            "which authenticates HTTP requests and the realtime socket together."
        );
        this.getAuthToken = getAuthToken;
        // Auto-authenticate if we are already connected but didn't have the token getter yet
        if (this.isConnected && !this.isAuthenticated && !this.authPromise) {
            this.getAuthToken().then(token => {
                if (!this.ws) return; // Prevent memory leaks / actions after disconnect
                if (token) {
                    this.authenticate(token).catch(e => {
                        if (this.ws) this.connectionDebug("WebSocket auto-auth skipped:", e?.message || e);
                    });
                }
            }).catch(e => {
                // User not logged in or auth still loading — this is expected,
                // the WebSocket will authenticate on-demand when a request is made.
                if (this.ws) this.connectionDebug("WebSocket auto-auth skipped:", e?.message || e);
            });
        }
    }

    /**
     * Drop the socket.
     *
     * `permanent` distinguishes the two callers. Signing out drops the socket
     * but the client stays usable — a later subscribe should reconnect
     * anonymously. `client.close()` is the caller saying they are done, and
     * must not be undone by a stray queued frame.
     */
    public disconnect(permanent = false): void {
        if (permanent) this.closedByCaller = true;
        if (permanent) this.removeNetworkListeners();
        this.isAuthenticated = false;
        this.authPromise = null;
        this.refusedSession = null;
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        // Whatever outage there was ends here: the next dial is a fresh one.
        this.reconnectAttempts = 0;
        this.clearOutageTimer();
        this.outageReported = false;
        this.gaveUp = false;
        this.setState(permanent ? "closed" : "idle");
        // The subscribe watchdogs too, and for the same reason as the reconnect
        // timer: nothing armed for a socket the caller just released may still
        // go off.
        //
        // It has to be here rather than left to `onclose`, because the line
        // below deliberately nulls that handler — so an explicit disconnect was
        // the one close that did NOT suspend them. They then fired up to
        // `subscriptionTimeoutMs` later: on sign-out, killing a subscription the
        // non-permanent disconnect had deliberately kept so a later subscribe
        // could resume it; on `close()`, calling a consumer's `onError` after
        // they were done, and holding the Node event loop open with a timer that
        // is not unref'd — which is the one thing `close()` exists to prevent.
        this.suspendSubscribeWatchdogs();
        // What the socket delivered was read as the identity it was
        // authenticated as, and a sign-out is exactly that identity going away.
        // The registrations stay so a later dial can resume them; their rows do
        // not, or the next `listen()` on the same query is handed the previous
        // user's rows as already loaded — and, since a loaded registration
        // needs no subscribe, never asks the server at all.
        this.forgetCachedData();
        this.stopLivenessWatch();
        this.forgetServerOptIns();
        if (this.ws) {
            this.ws.onclose = null; // Prevent reconnect on explicit disconnect
            this.ws.onerror = null; // Prevent errors on explicit disconnect
            this.ws.onopen = null;
            this.ws.onmessage = null;
            this.ws.close();
            this.ws = null;
        }
    }

    // Initialize WebSocket connection
    private initWebSocket() {
        if (!this.WebSocketConstructor) return;
        if (this.ws?.readyState === this.WebSocketConstructor.OPEN) return;

        // Guard against race condition: if a previous socket is still connecting, tear it down
        if (this.ws) {
            this.ws.onclose = null;
            this.ws.close();
            this.ws = null;
        }

        try {
            // Captured so each handler can tell "my socket" from a later one:
            // a close arriving after a redial must not clear the new socket.
            const socket = new this.WebSocketConstructor(withOptIns(this.websocketUrl, this.affinity));
            this.ws = socket;

            this.ws!.onopen = async () => {
                this.connectionDebug("Connected to PostgreSQL backend");
                const wasReconnect = this.hadConnection;
                this.hadConnection = true;
                this.isConnected = true;
                this.gaveUp = false;
                this.socketOpenedAt = Date.now();
                this.lastFrameAt = this.socketOpenedAt;
                // Connected, unless an outage is being reported: then only once
                // the socket is let in, below.
                if (!this.outageReported) this.setState("connected");
                // A new socket asks the server afresh.
                this.refusedSession = null;

                // Auto-authenticate if token getter is available
                if (this.getAuthToken && !this.isAuthenticated) {
                    let token: string | null = null;
                    try {
                        token = await this.getAuthToken();
                        if (token) {
                            await this.authenticateRetrying(token, socket);
                            this.connectionDebug("WebSocket auto-authenticated");
                        }
                    } catch (error) {
                        // Refused for the per-user socket ceiling: the server
                        // closes this socket, and the redial waits on the
                        // growing schedule — nothing below runs, since this
                        // open was not a connection.
                        if (isSocketCeilingRefusal(error)) {
                            this.noteSocketCeiling(error);
                            return;
                        }
                        // A refused session is said as that — once, as a
                        // warning — and not as a connect that went without
                        // signing in. Anything else (not logged in, auth still
                        // loading) is expected: authentication happens on
                        // demand.
                        if (!(token && this.noteSessionRefused(token, error))) {
                            this.connectionDebug("WebSocket connected, not signed in yet:", (error as Error)?.message || error);
                            // A token the server could not check (its auth store
                            // busy, the answer timed out) is not a session that
                            // ended: carrying on unsigned had every channel frame
                            // refused "Authentication required" for as long as
                            // the socket lived, with nothing to sign in again.
                            // Close it, and the redial signs in afresh.
                            if (token && this.ws === socket && !this.refusedSession) {
                                this.closingFor = "client";
                                socket.close(4000, "Could not authenticate; reconnecting");
                                return;
                            }
                        }
                    }
                }
                // Closed while signing in: the next socket starts over.
                if (this.ws !== socket) return;

                // Only now is the outage over and the backoff reset: on `open`
                // they were reset before a refusal could arrive, so a refused
                // socket redialled at the first step forever and its outage
                // was never reported. The registrations hear the outage ended
                // through the re-subscribe below: each one's next `onUpdate`
                // carries what was written meanwhile.
                this.reconnectAttempts = 0;
                this.clearOutageTimer();
                this.outageReported = false;
                this.socketCeilingWarned = false;
                this.setState("connected");

                this.emit(wasReconnect ? "reconnect" : "connect");
                this.processMessageQueue(wasReconnect);

                // Re-subscribe all active subscriptions after reconnect.
                // The server-side subscription state was lost when the connection dropped,
                // so we need to re-register every active subscription.
                if (wasReconnect) {
                    this.resubscribeAll();
                }

                // Subscribes requested while offline have just gone out; they
                // could not be watchdogged at request time.
                this.armPendingSubscribeWatchdogs();
            };

            this.ws!.onmessage = (event) => {
                this.lastFrameAt = Date.now();
                try {
                    // Plain JSON: a Corabase server serves the wire row, with no
                    // `{ __type }` envelope to revive (the admin builds its
                    // view model from the row and the table descriptor).
                    const message: WebSocketMessage = JSON.parse(String(event.data));
                    this.handleWebSocketMessage(message);
                } catch (error) {
                    console.error("Error parsing WebSocket message:", error);
                }
            };

            const onClosed = (event?: unknown, cause?: RealtimeDisconnectCause) => {
                this.connectionDebug("Disconnected from PostgreSQL backend");
                const now = Date.now();
                const info: RealtimeDisconnectInfo = {
                    ...closeEventDetails(event),
                    cause: cause ?? this.closingFor ?? "server",
                    openForMs: this.socketOpenedAt ? now - this.socketOpenedAt : 0,
                    silentForMs: this.lastFrameAt ? now - this.lastFrameAt : 0
                };
                this.closingFor = null;
                this.socketOpenedAt = 0;
                // The next socket says hello again; nothing agreed for this one carries over.
                this.stopLivenessWatch();
                this.forgetServerOptIns();
                // Release the dead socket. `ensureConnected` returns early
                // while `this.ws` is set, so holding a closed one made the
                // "give up after N attempts" state permanent: nothing could
                // ever redial, not even a fresh `subscribe`.
                if (this.ws === socket) this.ws = null;
                this.isConnected = false;
                this.isAuthenticated = false;
                this.authPromise = null;
                // The reconnect path re-subscribes everything; a watchdog firing
                // in the meantime would tear down healthy subscriptions.
                this.suspendSubscribeWatchdogs();
                this.emit("disconnect", info);

                // Every request still waiting here was written to this socket,
                // so the server may have run it: the answer is what got lost,
                // not necessarily the request. Re-sending it on the next socket
                // made socket requests at-least-once — one `save()` made two
                // rows, and a statement typed into the Studio SQL editor ran
                // twice behind a single success. They are at-most-once: the
                // caller is told the outcome is unknown, and decides. Frames
                // that never reached a socket are still in `messageQueue` and
                // are not affected.
                for (const [reqId, request] of this.pendingRequests.entries()) {
                    this.pendingRequests.delete(reqId);
                    if (reqId.startsWith("auth_")) {
                        request.reject(new Error("Connection closed during authentication"));
                    } else {
                        request.reject(connectionLostError());
                    }
                }

                this.setState(this.outageReported ? "disconnected" : "reconnecting");
                this.attemptReconnect();
            };
            this.ws!.onclose = onClosed;
            // A socket that went half-open never closes: a browser sees no TCP
            // reset and cannot send a ping. Dropped here instead, when the
            // heartbeats it asked for stop arriving — handlers first, so its
            // close (if one ever comes) does not run `onClosed` twice.
            this.dropSocket = (cause: RealtimeDisconnectCause) => {
                if (this.ws !== socket) return;
                socket.onclose = null;
                socket.onmessage = null;
                socket.onerror = null;
                socket.onopen = null;
                try {
                    // 4003: what the server's log says this client gave up on it for.
                    socket.close(4003, cause === "probe" ? "No answer to a ping after waking" : "Two heartbeats missed");
                } catch {
                    // Already closing.
                }
                onClosed(undefined, cause);
            };

            this.ws!.onerror = (error) => {
                console.error("WebSocket error:", error);
                this.isConnected = false;
                this.emit("error", error);
            };
        } catch (error) {
            console.error("Failed to initialize WebSocket:", error);
            this.attemptReconnect();
        }
    }

    /** Read the server's `hello`: what it agreed to, and start watching for heartbeats. */
    private receiveHello(message: WebSocketMessage): void {
        const capabilities = "capabilities" in message && Array.isArray(message.capabilities)
            ? message.capabilities.filter((name): name is string => typeof name === "string")
            : [];
        this.serverOptIns = new Set(capabilities);
        this.serverClientId = "clientId" in message && typeof message.clientId === "string" ? message.clientId : undefined;
        const heartbeatMs = "heartbeatMs" in message && typeof message.heartbeatMs === "number" && message.heartbeatMs > 0
            ? message.heartbeatMs
            : undefined;
        if (this.serverOptIns.has("heartbeat") && heartbeatMs !== undefined) this.watchLiveness(heartbeatMs);
    }

    /**
     * Redial when two heartbeats in a row have not arrived. Anything the
     * server sends counts as a beat, so a busy socket is never judged on them.
     *
     * Never on a silence the page caused. A phone that locked, a tab the
     * browser froze or a laptop that slept runs no timers and reads no frames,
     * and on waking this interval used to fire before the frames waiting on
     * the socket were read: it saw a minute of silence and tore down a socket
     * that was fine, and every app on it saw a disconnect. A tick that comes
     * far later than it was due is a wake: the socket is asked (`ping`, which
     * a server that offers it answers at once) and given
     * {@link WAKE_PROBE_TIMEOUT_MS} to say anything — or, from a server that
     * does not offer `ping`, a whole deadline from now.
     */
    private watchLiveness(heartbeatMs: number): void {
        this.stopLivenessWatch();
        const deadline = 2 * heartbeatMs + Math.min(HEARTBEAT_GRACE_MS, heartbeatMs);
        const period = Math.max(250, Math.floor(heartbeatMs / 2));
        this.lastFrameAt = Date.now();
        let lastTick = Date.now();
        this.livenessTimer = setInterval(() => {
            const now = Date.now();
            const late = now - lastTick > 2 * period + 1_000;
            lastTick = now;
            if (late) {
                this.probeAfterWake();
                return;
            }
            const probe = this.wakeProbe;
            if (probe) {
                if (this.lastFrameAt >= probe.sentAt) {
                    this.wakeProbe = null;
                } else if (now > probe.deadline) {
                    console.warn(`[Corabase] Realtime: no answer ${Math.round((now - probe.sentAt) / 1000)} s after waking. Reconnecting.`);
                    this.stopLivenessWatch();
                    this.dropSocket?.("probe");
                    return;
                } else {
                    return;
                }
            }
            const silentFor = now - this.lastFrameAt;
            if (silentFor <= deadline) return;
            console.warn(`[Corabase] Realtime: nothing from the server for ${Math.round(silentFor / 1000)} s, two missed heartbeats. Reconnecting.`);
            this.stopLivenessWatch();
            this.dropSocket?.("heartbeat");
        }, period);
        unref(this.livenessTimer);
    }

    /**
     * The page has just woken (a late liveness tick, or the tab shown again):
     * ask an open socket whether it is still there instead of judging it on
     * the silence of the sleep. Does nothing while no heartbeats are watched.
     */
    private probeAfterWake(): void {
        if (!this.livenessTimer || !this.ws || !this.isConnected) return;
        const now = Date.now();
        if (this.wakeProbe && now <= this.wakeProbe.deadline) return;
        if (this.serverOptIns.has("ping")) {
            try {
                this.ws.send(JSON.stringify({ type: "ping" }));
                this.wakeProbe = { sentAt: now, deadline: now + WAKE_PROBE_TIMEOUT_MS };
                return;
            } catch {
                // The send failed: the close that follows says so.
            }
        }
        // No way to ask: start the deadline over from the wake. A dead socket
        // is found one deadline later; a live one is never dropped for a sleep.
        this.lastFrameAt = now;
    }

    private stopLivenessWatch(): void {
        if (this.livenessTimer) {
            clearInterval(this.livenessTimer);
            this.livenessTimer = null;
        }
        this.wakeProbe = null;
    }

    private forgetServerOptIns(): void {
        this.serverOptIns = new Set();
        this.serverClientId = undefined;
    }

    private processMessageQueue(isReconnect: boolean) {
        while (this.messageQueue.length > 0 && this.isConnected) {
            const message = this.messageQueue.shift();
            if (!message) continue;
            if (!this.shouldSendQueued(message, isReconnect)) {
                // Fire-and-forget, so there is no answer to wait for: settle
                // it the way a sent one is settled.
                const resolveQueued = message._queuedResolve;
                if (typeof resolveQueued === "function") resolveQueued(undefined);
                continue;
            }
            this.sendMessage(message);
        }
    }

    /**
     * Whether a frame that waited in the queue should go out on the socket
     * that just opened. Only a subscribe can be refused, and one is exactly
     * when sending it would give the server a subscription this side will not
     * read:
     *
     * - Its registration is gone, or has been given a new id, while it waited.
     *   A listener that unmounted before the socket opened (a StrictMode double
     *   mount does exactly this) sends no `unsubscribe`, because there was no
     *   socket to send it on, so the server would keep that one forever.
     * - This open is a reconnect. `resubscribeAll` sends every registration
     *   under a fresh id right after the queue drains, so the queued copy would
     *   be the second of two. It is handed back to that pass instead.
     */
    private shouldSendQueued(message: Record<string, unknown>, isReconnect: boolean): boolean {
        if (message.type !== "subscribe_collection" && message.type !== "subscribe_one") return true;
        const payload = message.payload;
        if (!payload || typeof payload !== "object" || !("subscriptionId" in payload)) return true;
        const subscriptionId = payload.subscriptionId;
        if (typeof subscriptionId !== "string") return true;

        const registration = message.type === "subscribe_collection"
            ? this.collectionSubscriptions.get(this.backendToCollectionKey.get(subscriptionId) ?? "")
            : this.singleSubscriptions.get(this.backendToEntityKey.get(subscriptionId) ?? "");
        if (!registration || registration.backendSubscriptionId !== subscriptionId) return false;
        if (isReconnect) {
            registration.subscribeInFlight = false;
            return false;
        }
        return true;
    }

    private attemptReconnect() {
        if (this.closedByCaller) return;

        // A blip becomes an outage once it has lasted OUTAGE_REPORT_AFTER_MS.
        // Said once, to everything that is live, so a view can say its data is
        // stale instead of looking current.
        if (!this.outageReported && !this.outageTimer) {
            this.outageTimer = setTimeout(() => {
                this.outageTimer = null;
                this.reportConnectionLost();
            }, OUTAGE_REPORT_AFTER_MS);
        }

        // Giving up is only for a client nothing depends on. While anything is
        // registered the client keeps redialling at the capped interval:
        // stopping after five attempts (about a minute) left every live view
        // that had loaded frozen for the life of the page after any longer
        // outage — a deploy, a crash loop, a slow migration — because a server
        // restart fires no `online` event and Node has no `window` at all.
        if (this.reconnectAttempts >= this.maxReconnectAttempts && !this.hasRegistrations()) {
            console.warn("[Corabase] Realtime: the server is unreachable and nothing is subscribed. Not retrying until something asks for the connection.");
            this.gaveUp = true;
            // Given up is down, however soon the redials happened to fail.
            this.clearOutageTimer();
            this.reportConnectionLost();
            return;
        }

        this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 30);
        const ceiling = Math.min(1000 * Math.pow(2, this.reconnectAttempts), MAX_RECONNECT_DELAY_MS);
        // Anywhere in the step at random, above the floor ("full jitter"): a
        // deploy drops every client at the same instant, and the same schedule
        // would bring them all back at the same instant too. Drawn from the
        // last fifth of the step only, the first redials still landed in one
        // 400 ms window; spread over 250 ms – 2 s the peak is 4.4x lower.
        // Uniform above the floor rather than clamped to it, which would land
        // one client in eight on the same millisecond.
        const delay = MIN_RECONNECT_DELAY_MS + Math.floor(Math.random() * (ceiling - MIN_RECONNECT_DELAY_MS));

        this.connectionDebug(`Attempting to reconnect in ${delay}ms (attempt ${this.reconnectAttempts})`);

        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
        }

        this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = null;
            this.initWebSocket();
        }, delay);
    }

    /**
     * Whether anything depends on the socket coming back: a subscription, a
     * joined channel, or a request whose caller is still waiting for a socket.
     */
    private hasRegistrations(): boolean {
        return this.collectionSubscriptions.size > 0
            || this.singleSubscriptions.size > 0
            || this.channelHandlers.size > 0
            || this.messageQueue.some(frame => typeof frame._queuedReject === "function");
    }

    /**
     * Tell every subscription and joined channel, once per outage, that the
     * connection is down and their data is not updating.
     *
     * Registrations are kept — that is the difference from a subscribe that
     * failed. When the socket is back they are re-subscribed, and the fresh
     * `onUpdate` is the recovery.
     */
    private clearOutageTimer(): void {
        if (this.outageTimer) clearTimeout(this.outageTimer);
        this.outageTimer = null;
    }

    private reportConnectionLost(refusal?: CorabaseApiError): void {
        if (this.outageReported) return;
        this.outageReported = true;
        this.setState("disconnected");
        const error = realtimeLostError(refusal);
        for (const subscription of this.collectionSubscriptions.values()) {
            this.notifyError(subscription.callbacks, error);
        }
        for (const subscription of this.singleSubscriptions.values()) {
            this.notifyError(subscription.callbacks, error);
        }
        for (const handler of [...this.connectionLostHandlers]) {
            try {
                handler(error);
            } catch (handlerError) {
                console.error("Error in connection-lost handler:", handlerError);
            }
        }
    }

    private notifyError(callbacks: Map<string, { onError?: (error: Error) => void }>, error: Error): void {
        for (const callback of [...callbacks.values()]) {
            if (!callback.onError) continue;
            try {
                callback.onError(error);
            } catch (callbackError) {
                console.error("Error in subscription error callback:", callbackError);
            }
        }
    }

    /**
     * A listener attaching while an outage is being reported is told at once:
     * its subscribe waits for a socket that may be minutes away, and nothing
     * else would say so.
     */
    private reportOutageTo(onError: ((error: Error) => void) | undefined): void {
        if (!this.outageReported || !onError) return;
        queueMicrotask(() => {
            if (!this.outageReported) return;
            try {
                onError(realtimeLostError());
            } catch (callbackError) {
                console.error("Error in subscription error callback:", callbackError);
            }
        });
    }

    private isAuthError(message: WebSocketMessage): boolean {
        if (message.type === "AUTH_ERROR") return true;
        const { errorMessage, errorCode } = extractMessageError(message);
        if (errorCode === "UNAUTHORIZED" || errorCode === "JWT_EXPIRED" || errorCode === "AUTH_ERROR") return true;
        const lowerMessage = errorMessage.toLowerCase();
        return lowerMessage.includes("unauthorized") || lowerMessage.includes("token expired") || lowerMessage.includes("token is expired") || lowerMessage.includes("invalid token") || lowerMessage.includes("session expired") || lowerMessage.includes("auth error");
    }

    private async handleAuthFailure(): Promise<boolean> {
        if (this.refreshInProgress) {
            return this.refreshInProgress;
        }
        this.refreshInProgress = (async () => {
            this.isAuthenticated = false;
            this.authPromise = null;
            if (this.onUnauthorized) {
                try {
                    const refreshed = await this.onUnauthorized();
                    if (refreshed && this.getAuthToken) {
                        const token = await this.getAuthToken();
                        if (token) {
                            await this.authenticate(token);
                            return true;
                        }
                    }
                } catch (error) {
                    console.error("WebSocket auth refresh failed:", error);
                }
            }
            return false;
        })();
        try {
            return await this.refreshInProgress;
        } finally {
            this.refreshInProgress = null;
        }
    }

    /**
     * Shared logic for re-subscribing a collection or row subscription
     * after an auth error is resolved by refreshing credentials.
     */
    private resubscribeAfterAuthRefresh(
        message: WebSocketMessage,
        subscription: {
            backendSubscriptionId: string;
            callbacks: Map<string, { onUpdate: (...args: never[]) => void; onError?: (error: Error) => void }>;
            props: FetchCollectionProps | FetchOneProps;
        },
        subscriptionKey: string,
        idPrefix: "collection" | "row",
        backendKeyMap: Map<string, string>,
        messageType: "subscribe_collection" | "subscribe_one"
    ): void {
        this.handleAuthFailure().then(refreshed => {
            if (refreshed) {
                const oldBackendId = subscription.backendSubscriptionId;
                const newBackendId = `${idPrefix}_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
                subscription.backendSubscriptionId = newBackendId;
                backendKeyMap.delete(oldBackendId);
                backendKeyMap.set(newBackendId, subscriptionKey);

                // Route through the helpers so the retry is watchdogged too.
                if (messageType === "subscribe_collection") {
                    this.sendCollectionSubscribe(subscriptionKey);
                } else {
                    this.sendEntitySubscribe(subscriptionKey);
                }
                return;
            }

            // The refresh did not produce usable credentials. Report the original
            // error and drop the registration, so a later mount can try again
            // rather than attaching to a subscription that will never load.
            const error = frameError(message);
            if (messageType === "subscribe_collection") {
                this.failCollectionSubscription(subscriptionKey, error);
            } else {
                this.failEntitySubscription(subscriptionKey, error);
            }
        }).catch(err => {
            const error = err instanceof Error ? err : new Error(String(err));
            if (messageType === "subscribe_collection") {
                this.failCollectionSubscription(subscriptionKey, error);
            } else {
                this.failEntitySubscription(subscriptionKey, error);
            }
        });
    }

    private handleWebSocketMessage(message: WebSocketMessage) {
        const {
            type,
            requestId,
            subscriptionId
        } = message;

        // The socket's own frames. A heartbeat's work is done by arriving
        // (`lastFrameAt`); a server only sends either to a client that asked.
        if (type === "hello") {
            this.receiveHello(message);
            return;
        }
        if (type === "heartbeat") return;

        // Handle responses to pending requests
        if (requestId && this.pendingRequests.has(requestId)) {
            const pendingReq = this.pendingRequests.get(requestId)!;
            if (type === "ERROR" || type === "AUTH_ERROR" || message.error) {
                if (this.isAuthError(message)) {
                    this.pendingRequests.delete(requestId);
                    this.handleAuthFailure().then(refreshed => {
                        if (refreshed && pendingReq.message) {
                            this.doSendMessage(pendingReq.message, pendingReq.resolve, pendingReq.reject).catch(pendingReq.reject);
                        } else {
                            pendingReq.reject(frameError(message));
                        }
                    }).catch(err => {
                        pendingReq.reject(err);
                    });
                } else {
                    this.pendingRequests.delete(requestId);
                    pendingReq.reject(frameError(message));
                }
            } else {
                this.pendingRequests.delete(requestId);
                pendingReq.resolve(message.payload || message);
            }
            return;
        }

        // Channel traffic (broadcast / presence) is addressed by channel name
        // rather than by requestId or subscriptionId, so it is dispatched
        // before the subscription paths — none of which would match it, and
        // the message would otherwise fall through and be dropped silently.
        if (isChannelMessage(message)) {
            if (channelErrorCode(message) === "UNAUTHORIZED") this.recoverChannelAuth();
            const handlers = this.channelHandlers.get(message.channel);
            if (handlers) {
                for (const handler of [...handlers]) {
                    try {
                        handler(message);
                    } catch (error) {
                        console.error("Error in channel handler:", error);
                    }
                }
            }
            return;
        }

        // Handle subscription updates for collection subscriptions
        if (subscriptionId && isCollectionUpdate(message)) {
            // Narrowed, not asserted. `pks` and `meta` are declared on
            // `CollectionUpdateMessage` — they always were — but
            // `WebSocketMessage.type` is a `string` rather than a literal, so
            // the union does not discriminate on its own and both reads went
            // through a double cast of `message` to `{ … }`: a second, local
            // declaration of two wire fields, free to drift from the one in
            // `@corabase/types` that describes them.
            const collectionUpdate = message;
            const subscriptionKey = this.backendToCollectionKey.get(subscriptionId);
            if (subscriptionKey) {
                const collectionSub = this.collectionSubscriptions.get(subscriptionKey);
                if (collectionSub) {
                    const wireEntities = (message.rows || []) as Record<string, unknown>[];
                    const incomingRows = wireEntities;

                    // The keys arrive with the rows, so they are known before the
                    // first merge — a CDC-driven change never sends a patch, and
                    // learning them from patches alone would leave every
                    // externally-written collection unable to match a thing.
                    const updatePks = collectionUpdate.pks;
                    if (updatePks) collectionSub.pks = updatePks;

                    // The page metadata, beside the rows it describes.
                    //
                    // The frame used to carry rows and keys and nothing else, so
                    // every subscriber issued a `GET /<collection>/count` per
                    // push to recover a total it needed to render the list it
                    // had just been handed — one extra round trip per write, per
                    // subscriber, and a window in which the count and the rows
                    // described different states of the collection.
                    const updateMeta = collectionUpdate.meta;
                    if (updateMeta) collectionSub.latestMeta = updateMeta;

                    // Structural merge: preserve cached row references for rows
                    // whose values haven't changed. This prevents downstream React components
                    // from re-rendering (VirtualTableCell uses deepEqual on rowData —
                    // same reference = instant true, avoiding expensive deep comparison).
                    const rows = this.mergeRows(collectionSub.latestData, incomingRows, collectionSub.pks);

                    // Cache the latest data with optimizations
                    collectionSub.latestData = rows;
                    collectionSub.lastUpdated = Date.now();
                    collectionSub.isInitialDataReceived = true;
                    // The subscribe landed — stand the watchdog down.
                    if (collectionSub.subscribeTimeout) clearTimeout(collectionSub.subscribeTimeout);
                    collectionSub.subscribeTimeout = undefined;
                    collectionSub.subscribeInFlight = false;

                    // Notify all callbacks for this subscription
                    collectionSub.callbacks.forEach(callback => {
                        try {
                            callback.onUpdate(rows, collectionSub.latestMeta);
                        } catch (error) {
                            console.error("Error in table subscription callback:", error);
                            if (callback.onError) {
                                callback.onError(error instanceof Error ? error : new Error(String(error)));
                            }
                        }
                    });
                    return;
                }
            }
        }

        // `collection_patch` was handled here. Nothing sends it any more: the
        // server's immediate row patch was replaced by a scoped refetch, which
        // is the only delivery on any path — `realtime-patch-pks.test.ts` in
        // `@corabase/server-postgres` asserts zero patch frames, and says so.
        //
        // A branch for a message that cannot arrive is not harmless. It carried
        // its own copy of the cache-merge rules — insert-vs-update by derived
        // address, delete by filter — beside the refetch reconciliation that
        // now does the same job, so a fix to one of them was a fix to half the
        // client, in a half nobody could reach to notice.

        // Handle subscription updates for row subscriptions
        if (subscriptionId && type === "single_update") {
            const subscriptionKey = this.backendToEntityKey.get(subscriptionId);
            if (subscriptionKey) {
                const entitySub = this.singleSubscriptions.get(subscriptionKey);
                if (entitySub) {
                    const wireEntity = message.row ?? null;
                    // The row's version, when the server tags its frames (see
                    // `sendEntitySubscribe`): kept on the row the way a
                    // `findById` keeps it, so `etagOf(row)` is the `If-Match`
                    // of an edit made against exactly this frame.
                    const etag = "etag" in message && typeof message.etag === "string" ? message.etag : undefined;
                    const row = wireEntity ? withETag(wireEntity as Record<string, unknown>, etag) : null;
                    // Cache the latest data with optimizations
                    entitySub.latestData = row;
                    entitySub.lastUpdated = Date.now();
                    entitySub.isInitialDataReceived = true;
                    if (entitySub.subscribeTimeout) clearTimeout(entitySub.subscribeTimeout);
                    entitySub.subscribeTimeout = undefined;
                    entitySub.subscribeInFlight = false;

                    // Notify all callbacks for this subscription
                    entitySub.callbacks.forEach(callback => {
                        try {
                            callback.onUpdate(row);
                        } catch (error) {
                            console.error("Error in row subscription callback:", error);
                            if (callback.onError) {
                                callback.onError(error instanceof Error ? error : new Error(String(error)));
                            }
                        }
                    });
                    return;
                }
            }
        }

        // Handle subscription errors.
        //
        // A refusal the server issues before the frame reaches its realtime
        // service — UNAUTHORIZED on a `requireAuth` server, RATE_LIMITED —
        // carries the frame's `requestId` and no `subscriptionId`. A subscribe
        // is sent with its subscription id as its request id, so that still
        // names it; without this the refusal fell through to a console warning
        // and the listener waited out the watchdog for a "timed out".
        const erroredSubscriptionId = subscriptionId ?? requestId;
        if (erroredSubscriptionId && (type === "ERROR" || message.error)) {
            const collectionKey = this.backendToCollectionKey.get(erroredSubscriptionId);
            if (collectionKey) {
                const collectionSub = this.collectionSubscriptions.get(collectionKey);
                if (collectionSub) {
                    if (this.isAuthError(message)) {
                        this.resubscribeAfterAuthRefresh(
                            message,
                            collectionSub,
                            collectionKey,
                            "collection",
                            this.backendToCollectionKey,
                            "subscribe_collection"
                        );
                        return;
                    }

                    // The server answered, so nothing is in flight any more. Leave
                    // the registration in place (its listeners are still mounted
                    // and have been told), but marked idle so the next listener
                    // re-subscribes instead of attaching to a dead entry.
                    if (collectionSub.subscribeTimeout) clearTimeout(collectionSub.subscribeTimeout);
                    collectionSub.subscribeTimeout = undefined;
                    collectionSub.subscribeInFlight = false;

                    // Each listener told in turn: one whose handler throws
                    // must not leave the ones after it waiting.
                    this.notifyError(collectionSub.callbacks, frameError(message));
                    return;
                }
            }

            const entityKey = this.backendToEntityKey.get(erroredSubscriptionId);
            if (entityKey) {
                const entitySub = this.singleSubscriptions.get(entityKey);
                if (entitySub) {
                    if (this.isAuthError(message)) {
                        this.resubscribeAfterAuthRefresh(
                            message,
                            entitySub,
                            entityKey,
                            "row",
                            this.backendToEntityKey,
                            "subscribe_one"
                        );
                        return;
                    }

                    if (entitySub.subscribeTimeout) clearTimeout(entitySub.subscribeTimeout);
                    entitySub.subscribeTimeout = undefined;
                    entitySub.subscribeInFlight = false;

                    // Each listener told in turn: one whose handler throws
                    // must not leave the ones after it waiting.
                    this.notifyError(entitySub.callbacks, frameError(message));
                    return;
                }
            }
        }

        // An error that matched no waiter used to fall off the end of this
        // method and disappear. Channel frames are the ones that always did:
        // they are fire-and-forget by design, so no `pendingRequests` entry
        // exists to reject and the server's errors about them — RATE_LIMITED,
        // CHANNEL_FORBIDDEN, CHANNEL_HISTORY_WRITE_FAILED — were dropped while
        // `await channel.broadcast(...)` resolved as if it had been sent.
        //
        // The server now names the channel on those, and the channel-addressed
        // branch above delivers them to `channel.onError()`. This stays as the
        // floor for an error that names nothing — including one from a server
        // older than that change.
        if (type === "ERROR" || type === "error" || message.error) {
            const { errorMessage, errorCode } = extractMessageError(message);
            console.warn(
                `[Corabase] Realtime error from the server${errorCode ? ` (${errorCode})` : ""}: ${errorMessage}`
            );
        }
    }

    private async ensureAuthenticated(retryCount = 3): Promise<void> {
        // If already authenticated or no token getter, skip
        if (this.isAuthenticated || !this.getAuthToken) return;

        // If auth is in progress, wait for it.
        //
        // The share has to be published *before* the first await, which is why
        // the work lives in its own method. The guard used to be read here and
        // the promise only assigned after `await this.getAuthToken()` — so
        // every caller that arrived during that gap saw `null` and started an
        // attempt of its own. A queue flushing six subscriptions on connect
        // does exactly that, and each extra attempt raced the others through a
        // single `pendingRequests` slot: one settled, the rest hung until their
        // own 30s timeout, and the frames waiting behind them were never sent.
        // Their subscriptions then reported "Subscription timed out" — the
        // board's columns loading one at a time, or not at all.
        if (!this.authPromise) {
            this.authPromise = this.runAuthentication(retryCount);
            this.authPromise.finally(() => {
                this.authPromise = null;
            }).catch(() => undefined);
        }
        await this.authPromise;
    }

    private async runAuthentication(retryCount: number): Promise<void> {
        // Try to authenticate with retries
        let lastError: unknown = null;

        for (let attempt = 0; attempt < retryCount; attempt++) {
            let token: string | null = null;
            try {
                token = await this.getAuthToken!();
                if (!token) throw new Error("user not logged in");
                // Refused on this socket already: the same token gets the
                // same answer, so it is not asked again.
                if (this.refusedSession?.token === token) throw this.refusedSession.error;
                await this.authenticate(token);
                this.connectionDebug("WebSocket authenticated on demand");
                return; // Success
            } catch (error: unknown) {
                lastError = error;

                // A refused session is definitive. Retrying it with backoff
                // kept a `listen()` from hearing why for over three seconds.
                if (token && this.noteSessionRefused(token, error)) throw error;

                const errMsg = error instanceof Error ? error.message : String(error);
                // "not logged in" / "Session expired" are definitive - don't retry
                if (errMsg.includes("not logged in") || errMsg.includes("Session expired")) {
                    console.warn("WebSocket auth failed: user not logged in");
                    throw error;
                }

                // "still loading" is transient - retry with backoff (auth controller
                // is restoring tokens from localStorage; it will resolve shortly)
                if (errMsg.includes("still loading")) {
                    if (attempt < retryCount - 1) {
                        const delay = Math.min(500 * (attempt + 1), 2000);
                        await new Promise(resolve => setTimeout(resolve, delay));
                        continue;
                    }
                }

                // For other errors, retry with backoff
                if (attempt < retryCount - 1) {
                    const delay = Math.min(1000 * (attempt + 1), 3000);
                    this.connectionDebug(`WebSocket auth attempt ${attempt + 1} failed, retrying in ${delay}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                }
            }
        }

        console.warn("WebSocket on-demand auth failed after retries:", lastError);
        throw lastError;
    }

    async reauthenticate(): Promise<void> {
        if (!this.getAuthToken) return;

        this.isAuthenticated = false;
        try {
            const token = await this.getAuthToken();
            if (!token) throw new Error("user not logged in");
            await this.authenticate(token);
            this.connectionDebug("WebSocket reauthenticated successfully");
        } catch (error) {
            console.error("WebSocket reauthentication failed:", error);
            throw error;
        }
    }

    /**
     * Public because `CorabaseRealtimeChannel` sends channel frames through it.
     * Not part of the stable surface — prefer `client.realtime.channel(name)`.
     */
    public sendMessage(message: Record<string, unknown>): Promise<unknown> {
        // Drained from the queue: its caller already holds a promise.
        const queuedMsg: QueuedFrame = message;
        if (queuedMsg._queuedResolve && queuedMsg._queuedReject) {
            const resolve = queuedMsg._queuedResolve;
            const reject = queuedMsg._queuedReject;
            delete queuedMsg._queuedResolve;
            delete queuedMsg._queuedReject;
            return this.doSendMessage(message, resolve, reject);
        }

        return new Promise<unknown>((resolve, reject) => {
            // One deadline per request, armed at the call. It used to be armed
            // only when the frame was written, so a request queued while the
            // socket was down had none at all — and when the socket never came
            // back, its caller's promise stayed pending for the life of the
            // page. Running it from the call also keeps a request that waited
            // 25s for a socket from then getting another full 30s.
            let settled = false;
            let deadline: ReturnType<typeof setTimeout> | undefined;
            const onResolve = (value: unknown) => {
                if (settled) return;
                settled = true;
                if (deadline) clearTimeout(deadline);
                resolve(value);
            };
            const onReject = (error: Error) => {
                if (settled) return;
                settled = true;
                if (deadline) clearTimeout(deadline);
                this.abandonedFrames.add(message);
                reject(error);
            };
            if (this.expectsResponse(message)) {
                deadline = setTimeout(() => {
                    const queuedAt = this.messageQueue.indexOf(message);
                    if (queuedAt >= 0) this.messageQueue.splice(queuedAt, 1);
                    let written = false;
                    for (const [requestId, pending] of this.pendingRequests) {
                        if (pending.message !== message) continue;
                        this.pendingRequests.delete(requestId);
                        written = true;
                    }
                    onReject(requestTimeoutError(written));
                }, this.requestTimeoutMs);
            }

            if (!this.isConnected || !this.ws) {
                // The queue is only ever drained by a socket opening, so
                // something has to open one. Before lazy connect this was
                // guaranteed by the constructor; now the first frame is what
                // asks for it.
                this.ensureConnected();
                queuedMsg._queuedResolve = onResolve;
                queuedMsg._queuedReject = onReject;
                this.messageQueue.push(message);
                return;
            }

            void this.doSendMessage(message, onResolve, onReject);
        });
    }

    /**
     * Frames whose caller has already been answered — timed out, or rejected
     * by a close. One can still be on its way to the socket (awaiting
     * authentication), and must not be written after its caller was told it
     * failed.
     */
    private abandonedFrames = new WeakSet<Record<string, unknown>>();

    /** Whether the server answers this frame with a response envelope. */
    private expectsResponse(message: Record<string, unknown>): boolean {
        const type = message.type as string;
        return !(SUBSCRIPTION_MESSAGE_TYPES.has(type) || CHANNEL_MESSAGE_TYPES.has(type));
    }

    private async doSendMessage(message: Record<string, unknown>, resolve: (value: unknown) => void, reject: (error: Error) => void): Promise<void> {
        // Ensure authenticated before sending non-auth messages.
        //
        // Channel traffic is exempt. `ensureAuthenticated` throws "user not
        // logged in" when there is no token, which rejects the frame before it
        // is ever sent — so on an anonymous-first app (the kind this API was
        // added for) *every* channel operation failed client-side, and the
        // server never got to decide. Presence in a public room does not
        // require an account. A signed-in caller still authenticates: the
        // socket does it from `getAuthToken` on open, and the server authorizes
        // these frames either way.
        //
        // Subscription frames authenticate when there is an account and go out
        // without one when there is not. Refusing them here refused every
        // visitor's `listen()` on a server that serves visitors — `find()`
        // beside it worked — so the client was deciding `requireAuth` for a
        // server that had decided the other way.
        const isSubscriptionFrame = SUBSCRIPTION_MESSAGE_TYPES.has(message.type as string);
        if (message.type !== "AUTHENTICATE"
            && !CHANNEL_MESSAGE_TYPES.has(message.type as string)
            && this.getAuthToken && !this.isAuthenticated) {
            try {
                await this.ensureAuthenticated();
            } catch (error: unknown) {
                if (!(isSubscriptionFrame && isNotSignedIn(error))) {
                    // A refusal keeps its code (`SESSION_REVOKED`, …), so
                    // `onError` can tell a revoked session from a broken one.
                    if (error instanceof CorabaseApiError) {
                        reject(error);
                        return;
                    }
                    const errorMessage = error instanceof Error ? error.message : "Authentication required";
                    reject(new CorabaseApiError(errorMessage));
                    return;
                }
            }
        }

        // Its caller gave up while this waited for authentication.
        if (this.abandonedFrames.has(message)) return;

        // The socket went away while this waited for authentication. Nothing
        // was written, so it is still safe to send — on the next socket.
        if (!this.isConnected || !this.ws) {
            const queueable: QueuedFrame = message;
            queueable._queuedResolve = resolve;
            queueable._queuedReject = reject;
            this.messageQueue.push(message);
            this.ensureConnected();
            return;
        }

        const requestId = (message.requestId as string) || `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        message.requestId = requestId;

        const expectsResponse = this.expectsResponse(message);

        // The deadline is the caller's, armed in `sendMessage`; registering
        // here only says "written, waiting for its answer".
        if (expectsResponse && !this.pendingRequests.has(requestId)) {
            this.pendingRequests.set(requestId, { resolve, reject, message });
        }

        try {
            this.ws.send(JSON.stringify(message));
            if (!expectsResponse) {
                resolve(undefined);
            }
        } catch (error) {
            if (expectsResponse) {
                this.pendingRequests.delete(requestId);
            }
            reject(new CorabaseApiError("Failed to send message", { cause: error }));
        }
    }

    // Data source methods
    async fetchCollection<M extends Record<string, unknown>>(props: FetchCollectionProps<M>): Promise<Record<string, unknown>[]> {
        const response = await this.sendMessage({
            type: "FETCH_COLLECTION",
            payload: props
        }) as { rows?: Record<string, unknown>[] };
        return (response.rows || []);
    }

    async fetchOne<M extends Record<string, unknown>>(props: FetchOneProps<M>): Promise<Record<string, unknown> | undefined> {
        const response = await this.sendMessage({
            type: "FETCH_ONE",
            payload: props
        }) as { row?: Record<string, unknown> };
        const wireEntity = response.row;
        return wireEntity ?? undefined;
    }

    async save<M extends Record<string, unknown>>(props: SaveProps<M>): Promise<Record<string, unknown>> {
        const response = await this.sendMessage({
            type: "SAVE",
            payload: props
        }) as { row: Record<string, unknown> };
        return response.row;
    }

    async delete<M extends Record<string, unknown>>(props: DeleteProps<M>): Promise<void> {
        await this.sendMessage({
            type: "DELETE",
            payload: props
        });
    }

    /**
     * @deprecated Will leave the public `client.ws` type in the next minor.
     * Not part of the app-facing client: the admin UI's SQL console reaches it
     * through `<Corabase>`, and it answers only a caller with `database:write`.
     * App code has no supported SQL or branch path on the client; run SQL
     * server-side (`isSQLAdmin(driver.admin)`), and use `client.admin` for
     * users and roles.
     */
    async executeSql(sql: string, options?: { database?: string, role?: string }): Promise<Record<string, unknown>[]> {
        const response = await this.sendMessage({
            type: "EXECUTE_SQL",
            payload: { sql,
options }
        }) as { result?: Record<string, unknown>[] };
        return response.result || [];
    }

    /**
     * Run a script a person wrote — the Studio console — and get back what its
     * last statement returned, every value as the database's text, with the
     * table column each result column was read from. See
     * `SQLAdmin.runSqlScript`.
     */
    async runSqlScript(sql: string, options?: { database?: string, role?: string, signal?: AbortSignal }): Promise<SqlScriptResult> {
        const signal = options?.signal;
        if (signal?.aborted) throw abortReason(signal);
        const requestId = `sql_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        const message: Record<string, unknown> = {
            type: "EXECUTE_SQL",
            requestId,
            payload: {
                sql,
                options: { database: options?.database, role: options?.role },
                mode: "script"
            }
        };
        const answer = this.sendMessage(message);
        if (!signal) return readSqlScriptResult(await answer);
        // Aborting rejects at once, whatever the server can do; a server that
        // takes `CANCEL_SQL` also stops the statement. The run's own late
        // answer then settles a promise nobody waits on.
        return new Promise<SqlScriptResult>((resolve, reject) => {
            const onAbort = () => {
                reject(abortReason(signal));
                this.cancelSqlRun(message, requestId);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            answer.then(
                (response) => {
                    signal.removeEventListener("abort", onAbort);
                    try {
                        resolve(readSqlScriptResult(response));
                    } catch (error) {
                        reject(error);
                    }
                },
                (error: unknown) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(error);
                }
            );
        });
    }

    /**
     * Stop a console run its caller gave up on: never written if it has not
     * been yet, and cancelled on a server whose `hello` listed `cancel_sql`. A server
     * that does not is left to finish it, bounded by its `statement_timeout`.
     */
    private cancelSqlRun(message: Record<string, unknown>, requestId: string): void {
        const queuedAt = this.messageQueue.indexOf(message);
        if (queuedAt >= 0) {
            this.messageQueue.splice(queuedAt, 1);
            return;
        }
        // Still waiting on authentication in `doSendMessage`: it checks this
        // before writing.
        this.abandonedFrames.add(message);
        // Only to a server whose `hello` said it takes the frame; an older
        // server would answer an unknown type with an error nobody reads.
        if (this.isAuthenticated && this.serverOptIns.has("cancel_sql")) {
            this.sendMessage({ type: "CANCEL_SQL", payload: { requestId } }).catch(() => undefined);
        }
    }

    async fetchAvailableDatabases(): Promise<string[]> {
        const response = await this.sendMessage({
            type: "FETCH_DATABASES",
            payload: {}
        }) as { databases?: string[] };
        return response.databases || [];
    }

    async fetchAvailableRoles(): Promise<string[]> {
        const response = await this.sendMessage({
            type: "FETCH_ROLES"
        }) as { roles?: string[] };
        return response.roles || [];
    }

    async fetchApplicationRoles(): Promise<string[]> {
        const response = await this.sendMessage({
            type: "FETCH_APPLICATION_ROLES"
        }) as { roles?: string[] };
        return response.roles || [];
    }

    async fetchCurrentDatabase(): Promise<string | undefined> {
        const response = await this.sendMessage({
            type: "FETCH_CURRENT_DATABASE"
        }) as { database?: string };
        return response.database;
    }

    async checkUniqueField(path: string, name: string, value: unknown, id?: string): Promise<boolean> {
        const response = await this.sendMessage({
            type: "CHECK_UNIQUE_FIELD",
            payload: {
                path,
                name,
                value,
                id
            }
        }) as { isUnique: boolean };
        return response.isUnique;
    }

    async count<M extends Record<string, unknown>>(props: FetchCollectionProps<M>): Promise<number> {
        const response = await this.sendMessage({
            type: "COUNT",
            payload: props
        }) as { count: number };
        return response.count;
    }

    async fetchUnmappedTables(mappedPaths?: string[]): Promise<string[]> {
        const response = await this.sendMessage({
            type: "FETCH_UNMAPPED_TABLES",
            payload: { mappedPaths }
        }) as { tables?: string[] };
        return response.tables || [];
    }

    async fetchTableMetadata(tableName: string): Promise<TableMetadata> {
        const response = await this.sendMessage({
            type: "FETCH_TABLE_METADATA",
            payload: { tableName }
        }) as { metadata?: TableMetadata };

        return response.metadata || ({ columns: [],
foreignKeys: [],
junctions: [],
policies: [] } as TableMetadata);
    }

    /**
     * @deprecated Will leave the public `client.ws` type in the next minor.
     * Not part of the app-facing client: the admin UI's SQL console reaches it
     * through `<Corabase>`, and it answers only a caller with `database:write`.
     * App code has no supported SQL or branch path on the client; run SQL
     * server-side (`isSQLAdmin(driver.admin)`), and use `client.admin` for
     * users and roles.
     */
    async createBranch(name: string, options?: { source?: string }): Promise<BranchInfo> {
        const response = await this.sendMessage({
            type: "CREATE_BRANCH",
            payload: { name,
options }
        }) as { branch: BranchInfo };
        return response.branch;
    }

    /**
     * @deprecated Will leave the public `client.ws` type in the next minor.
     * Not part of the app-facing client: the admin UI's SQL console reaches it
     * through `<Corabase>`, and it answers only a caller with `database:write`.
     * App code has no supported SQL or branch path on the client; run SQL
     * server-side (`isSQLAdmin(driver.admin)`), and use `client.admin` for
     * users and roles.
     */
    async deleteBranch(name: string): Promise<void> {
        await this.sendMessage({
            type: "DELETE_BRANCH",
            payload: { name }
        });
    }

    async listBranches(): Promise<BranchInfo[]> {
        const response = await this.sendMessage({
            type: "LIST_BRANCHES",
            payload: {}
        }) as { branches?: BranchInfo[] };
        return response.branches || [];
    }

    /**
     * Recursively compare two values a refetch can carry for structural
     * equality: primitives, null, undefined, Date, RegExp, arrays and objects.
     * In place — an unchanged row costs no copy. A row is wire values only, so
     * a relation is its key, or the related row an `include` named, compared
     * like any other value.
     */
    private deepEqual(a: unknown, b: unknown): boolean {
        // Same reference or same primitive
        if (a === b) return true;

        // Handle null/undefined
        if (a === null || b === null || a === undefined || b === undefined) return false;

        // Different types
        if (typeof a !== typeof b) return false;

        // Non-object primitives (number, string, boolean, bigint, symbol)
        // that weren't caught by === above (e.g. NaN !== NaN)
        if (typeof a !== "object") return false;

        // Date comparison
        if (a instanceof Date && b instanceof Date) {
            return a.getTime() === b.getTime();
        }
        if (a instanceof Date || b instanceof Date) return false;

        // RegExp comparison
        if (a instanceof RegExp && b instanceof RegExp) {
            return a.source === b.source && a.flags === b.flags;
        }
        if (a instanceof RegExp || b instanceof RegExp) return false;

        // Array comparison
        const aIsArray = Array.isArray(a);
        const bIsArray = Array.isArray(b);
        if (aIsArray !== bIsArray) return false;

        if (aIsArray && bIsArray) {
            if (a.length !== b.length) return false;
            for (let i = 0; i < a.length; i++) {
                if (!this.deepEqual(a[i], b[i])) return false;
            }
            return true;
        }

        // Object comparison
        const aObj = a as Record<string, unknown>;
        const bObj = b as Record<string, unknown>;
        const aKeys = Object.keys(aObj);
        for (const key of aKeys) {
            if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
            if (!this.deepEqual(aObj[key], bObj[key])) return false;
        }
        return aKeys.length === Object.keys(bObj).length;
    }

    /**
     * The address of a row, for matching it against another copy of itself.
     *
     * A row is exactly its columns and carries no address, so it is derived
     * from the key columns the server named — including the ordinary case where
     * that key is `id`, which the server reports like any other.
     *
     * Undefined when there are no keys, which means the server could not
     * resolve any: such rows genuinely cannot be recognised, and guessing at a
     * column called `id` would be inventing an identity for a table that has
     * none.
     */
    private rowAddress(row: Record<string, unknown>, pks: PrimaryKeyInfo[] | undefined): string | undefined {
        if (!pks || pks.length === 0) return undefined;
        const address = buildCompositeId(row, pks);
        if (!address || address.split(COMPOSITE_ID_SEPARATOR).every(part => part === "")) return undefined;
        return address;
    }

    /**
     * Merge incoming rows with cached data, preserving cached references
     * for rows whose values haven't changed. This avoids unnecessary
     * React re-renders when the server refetches all rows but most
     * haven't actually changed.
     */
    private mergeRows(
        cached: Record<string, unknown>[] | undefined,
        incoming: Record<string, unknown>[],
        pks?: PrimaryKeyInfo[]
    ): Record<string, unknown>[] {
        if (!cached || cached.length === 0) return incoming;

        // Build a lookup from cached rows by address for O(1) access
        const cachedById = new Map<string, Record<string, unknown>>();
        for (const row of cached) {
            const address = this.rowAddress(row, pks);
            if (address !== undefined) cachedById.set(address, row);
        }

        // Read once per frame, not per row.
        const explain = realtimeDebugOn();

        return incoming.map(incomingRow => {
            const address = this.rowAddress(incomingRow, pks);
            const cachedRow = address === undefined ? undefined : cachedById.get(address);
            if (!cachedRow) return incomingRow;

            // Compare flat rows directly (no more path/values nesting)
            if (this.deepEqual(cachedRow, incomingRow)) return cachedRow;

            // Why it differs, key by key — a debugging aid, so only while
            // realtime debugging is on. It used to run for every changed row
            // of every frame, in production: a bulk write to a 1,000-row live
            // list was 1,000 `JSON.stringify` calls and console lines a frame.
            if (explain) {
                const mismatches: Record<string, { cached: unknown, incoming: unknown }> = {};
                const allKeys = new Set([...Object.keys(cachedRow), ...Object.keys(incomingRow)]);
                for (const key of allKeys) {
                    if (!this.deepEqual(cachedRow[key], incomingRow[key])) {
                        mismatches[key] = { cached: cachedRow[key],
incoming: incomingRow[key] };
                    }
                }
                console.debug(`[CorabaseWS] Row ${address} refetch mismatch:\n`, JSON.stringify(mismatches, null, 2));
            }
            return incomingRow;
        });
    }

    // Subscription methods
    listenCollection<M extends Record<string, unknown>>(
        // The subscribe frame, minus the callbacks — so `page`, which only a
        // subscription takes (a fetch resolves it to an offset before it gets
        // here), is expressible. The subscription key is derived from these
        // props rather than a hand-listed subset, so a new field narrows the
        // key by construction and two different queries cannot collide on it.
        props: Omit<ListenCollectionProps<M>, "onUpdate" | "onError">,
        onUpdate: (rows: Record<string, unknown>[], meta?: CollectionUpdateMeta) => void,
        onError?: (error: Error) => void
    ): () => void {
        // A subscription is the app asking for live data, so this is where the
        // socket is wanted. Called before the dedup check below: joining an
        // existing subscription must still work if the socket has since gone.
        this.ensureConnected();

        const subscriptionKey = this.createCollectionSubscriptionKey(props);
        const callbackId = `callback_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

        // Check if we already have a subscription for these exact parameters
        const existingSubscription = this.collectionSubscriptions.get(subscriptionKey);

        if (existingSubscription) {
            // Reuse existing subscription - just add the new callback
            const callbackMap = existingSubscription.callbacks as Map<string, {
                onUpdate: (rows: Record<string, unknown>[], meta?: CollectionUpdateMeta) => void;
                onError?: (error: Error) => void;
            }>;
            callbackMap.set(callbackId, { onUpdate,
onError });
            this.reportOutageTo(onError);

            // Immediately fire the callback with cached data if available
            if (existingSubscription.latestData !== undefined && existingSubscription.isInitialDataReceived) {
                try {
                    onUpdate(existingSubscription.latestData, existingSubscription.latestMeta);
                } catch (error) {
                    console.error("Error in table subscription callback:", error);
                    if (onError) {
                        onError(error instanceof Error ? error : new Error(String(error)));
                    }
                }
            } else if (!existingSubscription.subscribeInFlight) {
                // Registered but idle: its subscribe never landed (the send failed,
                // or the server answered with an error). Nothing is coming, so
                // re-issue it — otherwise this listener waits forever.
                this.sendCollectionSubscribe(subscriptionKey);
            }

            // Return unsubscribe function
            return () => {
                callbackMap.delete(callbackId);
                if (callbackMap.size === 0) {
                    // Only tear down if this is still the same registration — a
                    // failed subscribe may have replaced it in the meantime.
                    if (this.collectionSubscriptions.get(subscriptionKey) !== existingSubscription) return;
                    if (existingSubscription.subscribeTimeout) clearTimeout(existingSubscription.subscribeTimeout);
                    this.collectionSubscriptions.delete(subscriptionKey);
                    this.backendToCollectionKey.delete(existingSubscription.backendSubscriptionId);
                    if (this.isConnected && this.ws) {
                        this.sendMessage({
                            type: "unsubscribe",
                            payload: { subscriptionId: existingSubscription.backendSubscriptionId }
                        }).catch(console.error);
                    }
                }
            };
        }

        // Create new subscription
        const backendSubscriptionId = `collection_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        const callbackMap = new Map<string, {
            onUpdate: (rows: Record<string, unknown>[], meta?: CollectionUpdateMeta) => void;
            onError?: (error: Error) => void;
        }>();
        callbackMap.set(callbackId, { onUpdate,
onError });
        this.reportOutageTo(onError);

        this.collectionSubscriptions.set(subscriptionKey, {
            backendSubscriptionId,
            callbacks: callbackMap,
            props
        });

        // Add reverse lookup
        this.backendToCollectionKey.set(backendSubscriptionId, subscriptionKey);

        // Send subscription request to backend. A failure here drops the
        // registration and notifies every listener, so the next mount retries.
        this.sendCollectionSubscribe(subscriptionKey);

        // Return unsubscribe function
        return () => {
            const subscription = this.collectionSubscriptions.get(subscriptionKey);
            if (subscription) {
                const callbacks = subscription.callbacks;
                callbacks.delete(callbackId);
                if (callbacks.size === 0) {
                    if (subscription.subscribeTimeout) clearTimeout(subscription.subscribeTimeout);
                    this.collectionSubscriptions.delete(subscriptionKey);
                    this.backendToCollectionKey.delete(subscription.backendSubscriptionId);
                    if (this.isConnected && this.ws) {
                        this.sendMessage({
                            type: "unsubscribe",
                            payload: { subscriptionId: subscription.backendSubscriptionId }
                        }).catch(console.error);
                    }
                }
            }
        };
    }

    listenOne<M extends Record<string, unknown>>(
        props: FetchOneProps<M>,
        onUpdate: (row: Record<string, unknown> | null) => void,
        onError?: (error: Error) => void
    ): () => void {
        this.ensureConnected();

        const subscriptionKey = this.createSingleSubscriptionKey(props);
        const callbackId = `callback_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

        // Check if we already have a subscription for these exact parameters
        const existingSubscription = this.singleSubscriptions.get(subscriptionKey);

        if (existingSubscription) {
            // Reuse existing subscription - just add the new callback
            const callbackMap = existingSubscription.callbacks as Map<string, {
                onUpdate: (row: Record<string, unknown> | null) => void;
                onError?: (error: Error) => void;
            }>;
            callbackMap.set(callbackId, { onUpdate,
onError });
            this.reportOutageTo(onError);

            // Immediately fire the callback with cached data if available
            if (existingSubscription.latestData !== undefined && existingSubscription.isInitialDataReceived) {
                try {
                    onUpdate(existingSubscription.latestData);
                } catch (error) {
                    console.error("Error in row subscription callback:", error);
                    if (onError) {
                        onError(error instanceof Error ? error : new Error(String(error)));
                    }
                }
            } else if (!existingSubscription.subscribeInFlight) {
                // See listenCollection: a registration with nothing in flight is
                // dead, and attaching to it silently would hang this listener.
                this.sendEntitySubscribe(subscriptionKey);
            }

            // Return unsubscribe function
            return () => {
                callbackMap.delete(callbackId);
                if (callbackMap.size === 0) {
                    if (this.singleSubscriptions.get(subscriptionKey) !== existingSubscription) return;
                    if (existingSubscription.subscribeTimeout) clearTimeout(existingSubscription.subscribeTimeout);
                    // No more callbacks, unsubscribe from backend
                    this.singleSubscriptions.delete(subscriptionKey);
                    this.backendToEntityKey.delete(existingSubscription.backendSubscriptionId);
                    if (this.isConnected && this.ws) {
                        this.sendMessage({
                            type: "unsubscribe",
                            payload: { subscriptionId: existingSubscription.backendSubscriptionId }
                        }).catch(console.error);
                    }
                }
            };
        }

        // Create new subscription
        const backendSubscriptionId = `entity_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        const callbackMap = new Map<string, {
            onUpdate: (row: Record<string, unknown> | null) => void;
            onError?: (error: Error) => void;
        }>();
        callbackMap.set(callbackId, { onUpdate,
onError });
        this.reportOutageTo(onError);

        this.singleSubscriptions.set(subscriptionKey, {
            backendSubscriptionId,
            callbacks: callbackMap,
            props
        });

        // Add reverse lookup
        this.backendToEntityKey.set(backendSubscriptionId, subscriptionKey);

        // Send subscription request to backend
        this.sendEntitySubscribe(subscriptionKey);

        // Return unsubscribe function
        return () => {
            const subscription = this.singleSubscriptions.get(subscriptionKey);
            if (subscription) {
                const callbacks = subscription.callbacks;
                callbacks.delete(callbackId);
                if (callbacks.size === 0) {
                    this.singleSubscriptions.delete(subscriptionKey);
                    this.backendToEntityKey.delete(subscription.backendSubscriptionId);
                    if (this.isConnected && this.ws) {
                        this.sendMessage({
                            type: "unsubscribe",
                            payload: { subscriptionId: subscription.backendSubscriptionId }
                        }).catch(console.error);
                    }
                }
            }
        };
    }

    /**
     * Send a `subscribe_collection` for an already-registered subscription and
     * arm its watchdog.
     *
     * Every path that registers a collection subscription goes through here, so
     * that a subscribe which never lands — a rejected send, or a server that
     * never answers — always ends up in `failCollectionSubscription` rather than
     * leaving the entry parked with `isInitialDataReceived === false` forever.
     */
    private sendCollectionSubscribe(subscriptionKey: string): void {
        const subscription = this.collectionSubscriptions.get(subscriptionKey);
        if (!subscription) return;

        const backendSubscriptionId = subscription.backendSubscriptionId;
        subscription.subscribeInFlight = true;

        if (subscription.subscribeTimeout) clearTimeout(subscription.subscribeTimeout);
        subscription.subscribeTimeout = undefined;
        // Only time out a frame that is actually on the wire. While offline the
        // message just sits in the queue, and reconnect backoff can exceed the
        // timeout — `armPendingSubscribeWatchdogs` picks these up on connect.
        if (this.isConnected) this.sendCollectionSubscribeWatchdog(subscriptionKey);

        this.sendMessage({
            type: "subscribe_collection",
            // So a refusal addressed by request id names the subscription —
            // see the subscription-error branch of `handleWebSocketMessage`.
            requestId: backendSubscriptionId,
            payload: {
                ...subscription.props,
                subscriptionId: backendSubscriptionId
            }
        }).catch(error => {
            const current = this.collectionSubscriptions.get(subscriptionKey);
            if (!current || current.backendSubscriptionId !== backendSubscriptionId) return;
            this.failCollectionSubscription(
                subscriptionKey,
                error instanceof Error ? error : new Error(String(error))
            );
        });
    }

    /** The `listenOne` counterpart of {@link sendCollectionSubscribe}. */
    private sendEntitySubscribe(subscriptionKey: string): void {
        const subscription = this.singleSubscriptions.get(subscriptionKey);
        if (!subscription) return;

        const backendSubscriptionId = subscription.backendSubscriptionId;
        subscription.subscribeInFlight = true;

        if (subscription.subscribeTimeout) clearTimeout(subscription.subscribeTimeout);
        subscription.subscribeTimeout = undefined;
        if (this.isConnected) this.sendEntitySubscribeWatchdog(subscriptionKey);

        this.sendMessage({
            type: "subscribe_one",
            requestId: backendSubscriptionId,
            payload: {
                ...subscription.props,
                subscriptionId: backendSubscriptionId,
                // Ask for the row's `ETag` on every frame. A server that
                // predates it ignores the key and sends untagged frames, which
                // read as rows with no version — what they were before.
                etag: true
            }
        }).catch(error => {
            const current = this.singleSubscriptions.get(subscriptionKey);
            if (!current || current.backendSubscriptionId !== backendSubscriptionId) return;
            this.failEntitySubscription(
                subscriptionKey,
                error instanceof Error ? error : new Error(String(error))
            );
        });
    }

    /**
     * Report a subscribe failure to every listener and drop the registration.
     *
     * Dropping it is the point: the callbacks stay live (their components are
     * still mounted and have been told), but the next `listenCollection` for
     * these params finds no entry and issues a fresh subscribe instead of
     * silently attaching to a dead one.
     */
    private failCollectionSubscription(subscriptionKey: string, error: Error): void {
        const subscription = this.collectionSubscriptions.get(subscriptionKey);
        if (!subscription) return;

        if (subscription.subscribeTimeout) clearTimeout(subscription.subscribeTimeout);
        subscription.subscribeInFlight = false;

        this.collectionSubscriptions.delete(subscriptionKey);
        this.backendToCollectionKey.delete(subscription.backendSubscriptionId);

        subscription.callbacks.forEach(callback => {
            if (callback.onError) {
                try {
                    callback.onError(error);
                } catch (callbackError) {
                    console.error("Error in table subscription error callback:", callbackError);
                }
            }
        });
    }

    /** The `listenOne` counterpart of {@link failCollectionSubscription}. */
    private failEntitySubscription(subscriptionKey: string, error: Error): void {
        const subscription = this.singleSubscriptions.get(subscriptionKey);
        if (!subscription) return;

        if (subscription.subscribeTimeout) clearTimeout(subscription.subscribeTimeout);
        subscription.subscribeInFlight = false;

        this.singleSubscriptions.delete(subscriptionKey);
        this.backendToEntityKey.delete(subscription.backendSubscriptionId);

        subscription.callbacks.forEach(callback => {
            if (callback.onError) {
                try {
                    callback.onError(error);
                } catch (callbackError) {
                    console.error("Error in row subscription error callback:", callbackError);
                }
            }
        });
    }

    /**
     * Stop the watchdogs without failing anything — used when the socket drops,
     * since the reconnect path re-subscribes everything anyway and a watchdog
     * firing mid-reconnect would tear down healthy subscriptions.
     */
    private suspendSubscribeWatchdogs(): void {
        for (const sub of this.collectionSubscriptions.values()) {
            if (sub.subscribeTimeout) clearTimeout(sub.subscribeTimeout);
            sub.subscribeTimeout = undefined;
            sub.subscribeInFlight = false;
        }
        for (const sub of this.singleSubscriptions.values()) {
            if (sub.subscribeTimeout) clearTimeout(sub.subscribeTimeout);
            sub.subscribeTimeout = undefined;
            sub.subscribeInFlight = false;
        }
    }

    /**
     * Drop every registration's cached rows, keeping the registrations.
     *
     * A registration without rows counts as not loaded, so the next listener
     * to attach asks the server (or waits for the resubscribe) instead of
     * being handed what is cached.
     */
    private forgetCachedData(): void {
        for (const sub of this.collectionSubscriptions.values()) {
            sub.latestData = undefined;
            sub.latestMeta = undefined;
            sub.lastUpdated = undefined;
            sub.isInitialDataReceived = false;
        }
        for (const sub of this.singleSubscriptions.values()) {
            sub.latestData = undefined;
            sub.lastUpdated = undefined;
            sub.isInitialDataReceived = false;
        }
    }

    /**
     * Arm watchdogs for subscribes that were requested while offline and have
     * just been flushed to the socket. Their timers were deliberately not set at
     * request time, so without this they would have no timeout at all.
     */
    private armPendingSubscribeWatchdogs(): void {
        for (const [key, sub] of this.collectionSubscriptions.entries()) {
            if (sub.subscribeInFlight && !sub.subscribeTimeout) this.sendCollectionSubscribeWatchdog(key);
        }
        for (const [key, sub] of this.singleSubscriptions.entries()) {
            if (sub.subscribeInFlight && !sub.subscribeTimeout) this.sendEntitySubscribeWatchdog(key);
        }
    }

    private sendCollectionSubscribeWatchdog(subscriptionKey: string): void {
        const subscription = this.collectionSubscriptions.get(subscriptionKey);
        if (!subscription) return;
        const backendSubscriptionId = subscription.backendSubscriptionId;
        subscription.subscribeTimeout = setTimeout(() => {
            const current = this.collectionSubscriptions.get(subscriptionKey);
            if (!current || current.backendSubscriptionId !== backendSubscriptionId) return;
            if (!current.subscribeInFlight) return;
            this.failCollectionSubscription(
                subscriptionKey,
                new CorabaseApiError("Subscription timed out", { code: "SUBSCRIPTION_TIMEOUT" })
            );
        }, this.subscriptionTimeoutMs);
    }

    private sendEntitySubscribeWatchdog(subscriptionKey: string): void {
        const subscription = this.singleSubscriptions.get(subscriptionKey);
        if (!subscription) return;
        const backendSubscriptionId = subscription.backendSubscriptionId;
        subscription.subscribeTimeout = setTimeout(() => {
            const current = this.singleSubscriptions.get(subscriptionKey);
            if (!current || current.backendSubscriptionId !== backendSubscriptionId) return;
            if (!current.subscribeInFlight) return;
            this.failEntitySubscription(
                subscriptionKey,
                new CorabaseApiError("Subscription timed out", { code: "SUBSCRIPTION_TIMEOUT" })
            );
        }, this.subscriptionTimeoutMs);
    }

    /**
     * Re-send all active subscriptions to the backend after a reconnect.
     * The server wipes subscription state when a client disconnects, so
     * we need to re-register everything to resume receiving updates.
     */
    private resubscribeAll(): void {
        this.connectionDebug(`[WS] Re-subscribing: ${this.collectionSubscriptions.size} table subscription(s), ${this.singleSubscriptions.size} row(ies)`);

        // A registration still in flight here had its subscribe sent on this
        // socket already, while it was authenticating: the close clears the
        // flag on every registration, and the queue hands its own subscribes
        // back to this pass. Re-sending one of those opened a second server
        // subscription under a new id and orphaned the first — every write was
        // refetched twice, and the extra one was never unsubscribed.

        // Re-subscribe collection subscriptions
        for (const [key, sub] of this.collectionSubscriptions.entries()) {
            if (sub.subscribeInFlight) continue;
            // Generate a fresh backend ID since the old one is no longer valid on the server
            const oldBackendId = sub.backendSubscriptionId;
            const newBackendId = `collection_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
            sub.backendSubscriptionId = newBackendId;

            // Update reverse lookup
            this.backendToCollectionKey.delete(oldBackendId);
            this.backendToCollectionKey.set(newBackendId, key);

            this.sendCollectionSubscribe(key);
        }

        // Re-subscribe row subscriptions
        for (const [key, sub] of this.singleSubscriptions.entries()) {
            if (sub.subscribeInFlight) continue;
            const oldBackendId = sub.backendSubscriptionId;
            const newBackendId = `entity_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
            sub.backendSubscriptionId = newBackendId;

            this.backendToEntityKey.delete(oldBackendId);
            this.backendToEntityKey.set(newBackendId, key);

            this.sendEntitySubscribe(key);
        }
    }

    private createCollectionSubscriptionKey(props: Omit<ListenCollectionProps, "onUpdate" | "onError">): string {
        // Derived from the props, not a hand-listed subset of them.
        //
        // Two subscriptions share one server subscription when their keys
        // match, so a field left off the key makes two different queries
        // collide and hands the second listener the first one's rows. `offset`
        // and `logical` were both missing: page two of a live list showed page
        // one, and two views filtered by different `or(...)` groups saw the
        // same rows. Listing fields by hand is what let that happen, so the key
        // now covers whatever `FetchCollectionProps` carries.
        //
        // `collection` is the exception: the admin panel hands its collection
        // config beside the path (the CMS's data-source props), property
        // thunks and all, so it contributes its name, never the config.
        const viewCollection: unknown = Reflect.get(props, "collection");
        const key = {
            ...props,
            collection: viewCollectionName(viewCollection)
        };
        // Use replacer function (not array) to sort keys at all levels for deterministic output
        return JSON.stringify(key, (_, value) => {
            if (value && typeof value === "object" && !Array.isArray(value)) {
                return Object.keys(value).sort().reduce((sorted: Record<string, unknown>, k) => {
                    sorted[k] = value[k];
                    return sorted;
                }, {});
            }
            return value;
        });
    }

    private createSingleSubscriptionKey(props: FetchOneProps): string {
        // Listeners asking for different relations are different reads: one
        // shared subscription would hand each the other's shape.
        const include = props.include !== undefined ? `|${JSON.stringify(props.include)}` : "";
        return `${props.path}|${props.id}${include}`;
    }
}

/** What an aborted signal rejects with: its reason, or an `AbortError` as `fetch` gives. */
function abortReason(signal: AbortSignal): unknown {
    return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseWebSocketConfig` in 0.39. */
export type { CorabaseWebSocketConfig as RebaseWebSocketConfig };
/** @deprecated Renamed to `CorabaseWebSocketClient` in 0.39. */
export { CorabaseWebSocketClient as RebaseWebSocketClient };
