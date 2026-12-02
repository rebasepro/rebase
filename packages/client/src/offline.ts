import { buildQueryString, FindParams, CorabaseApiError } from "./transport";
import { FindAllParams, FindResult, IterateParams, LogicalCondition, SDKTableClient, WhereFilterOp, WhereValueFor, WriteOptions, hasFieldOperation, isUnsupported, type ByIdReadOptions, type FilteredWriteParams, type UpdateValues, type UpsertOptions } from "@corabase/types";
import { collectAllPages, normalizeOrderBy, paginateFind, withETag } from "@corabase/common";
import { TableClient, LiveResult, ObserveOptions, RowSnapshotMeta, byIdRead, etagOf, invalidBulkBody, type ObserveByIdOptions, type RestoreOptions, type TrashClient } from "./table";
import { SDKQueryBuilder } from "./sdk_query_builder";
import { dehydrateMutation, dehydrateRow, hydrateMutation, hydrateRow, setOwn } from "./offline-codec";
import { CorabaseClientError } from "./errors";
import {
    ConnectivityMonitor,
    isDuplicateKeyError,
    isIdempotencyInProgressError,
    isIdempotencyKeyReusedError,
    isNetworkError,
    isRetryableError
} from "./offline-connectivity";
import {
    IndexedDBOfflineStore,
    MemoryOfflineStore,
    OfflineStore,
    PendingMutation,
    QUEUE_SCHEMA_VERSION,
    createMutationId
} from "./offline-store";
import {
    isExactlyEvaluable,
    isLocallySortable,
    matchesParams,
    resolvePagination,
    runLocalQuery,
    sortRows
} from "./offline-query";
import { unref } from "@corabase/utils";
import { browserLeaseStorage, withStorageLease } from "./offline-lease";

/**
 * The SDK's local-first sync engine.
 *
 * The design goal is that the network is never in the way of the interface.
 * That comes from three properties, and everything in this file exists to
 * serve one of them:
 *
 * 1. **A local database, not a response cache.** Rows are stored normalized,
 *    by id, and queries are answered by evaluating them
 *    ({@link ./offline-query}) against those rows. A row written offline
 *    therefore appears in *every* list it belongs to, a row edited in one view
 *    updates in all of them, and `findById` answers for a row only ever seen
 *    inside a `find`. Server responses are merged into this database rather
 *    than replacing it, and a row with unsynced local writes keeps them: the
 *    user's own change never flickers away underneath them.
 *
 * 2. **Writes are decided locally.** A write made while offline is applied to
 *    the local database and queued — with the state it replaced, so a server
 *    rejection can be undone — and the call returns immediately. When
 *    connectivity is known to be gone the request is not even attempted, so
 *    an offline write costs nothing instead of a timeout.
 *
 * 3. **Reads are reactive.** {@link OfflineManager.observe} emits from the
 *    local database synchronously-ish, revalidates in the background, and
 *    re-emits whenever anything touches the rows it covers — a local write,
 *    a replay landing, a rollback, a realtime event, or another browser tab.
 *
 * What it deliberately is not: a full replica. Only rows the app has actually
 * read or written are local, so a query the cache cannot fully answer is
 * flagged `partial` rather than silently reported as complete.
 */

export interface OfflineConfig {
    /**
     * Persistence backend. Defaults to IndexedDB in the browser and an
     * in-memory store elsewhere; pass a custom implementation (e.g. backed by
     * AsyncStorage in React Native) to persist in other environments.
     */
    store?: OfflineStore;
    /**
     * Cached query snapshots kept per table; the least recently written
     * are evicted beyond this. Defaults to 50.
     */
    maxCachedQueriesPerTable?: number;
    /**
     * Cached rows kept per table. Rows with unsynced local writes are
     * never evicted. Defaults to 5 000.
     */
    maxCachedRowsPerTable?: number;
    /**
     * Ceiling for the exponential retry backoff, in milliseconds. Replay
     * retries start at one second and double up to this. `0` disables
     * automatic retries entirely — `client.offline.sync()`, a sign-in, and the
     * browser's `online` event still trigger one. Defaults to 60 000.
     */
    syncIntervalMs?: number;
    /**
     * Keep several tabs of the same app in step over a `BroadcastChannel`: a
     * write in one appears in the others, and only one of them replays the
     * shared queue. Defaults to on for the IndexedDB store (a real shared
     * database) and off for the in-memory one, which no other tab can see.
     */
    crossTab?: boolean;
    /**
     * How many times a mutation rejected with a *retryable* status (429, 503,
     * …) is replayed before it is given up on and rolled back. Network
     * failures do not count against this: being offline is not an attempt.
     * Defaults to 5.
     */
    maxRetries?: number;
    /**
     * Called when the server *rejects* a queued mutation (a 4xx/5xx that will
     * not resolve on its own — validation, RLS, a since-deleted row). The
     * local rows it wrote are rolled back to the state they had before it, and
     * any later queued writes to the same rows are discarded with it — they
     * were built on a change that never happened. Each discarded mutation is
     * reported here.
     *
     * Network failures are not errors: those mutations stay queued.
     */
    onSyncError?: (error: Error, mutation: PendingMutation) => void;
    /**
     * Detect conflicts when a queued edit replays: an `update` made offline
     * is sent with `If-Match`, the version of the row it was made against,
     * and if someone changed the row on the server since, this decides what
     * happens to the edit:
     *
     * - `"overwrite"`: send it again without the precondition. Last writer
     *   wins, as without this option.
     * - `"discard"`: drop it. The row goes back to what it was before the
     *   edit, as for a rejection, but it is not reported to `onSyncError`
     *   (writes queued on top of it are, as `DEPENDENCY_REJECTED`), and the
     *   row is read again from the server.
     *
     * The edit's version is the one the row's last read reported: a
     * `findById`, a `listenById` frame, or the answer to an earlier `update`.
     * A row last seen in a `find()` or `listen()` list has no version, and an
     * edit made on top of another queued write to the same row has none
     * either; those replay without a precondition. A caller's own `ifMatch` is
     * kept on a queued edit or delete too — without this option as well, when
     * a 412 over it is a refusal like any other.
     *
     * The queue waits while this runs, so a prompt can ask the user. Without
     * it — the default — replay sends no precondition and the last writer
     * wins, per field.
     */
    onConflict?: (error: CorabaseApiError, mutation: PendingMutation) => ConflictResolution | Promise<ConflictResolution>;
    /**
     * Remember, on this device, the last user who signed in, and open their
     * local database when a reload cannot reach the server to restore the
     * session. Off by default.
     *
     * This matters in cookie mode, where nothing about the session is stored
     * on the device: without it, an offline reload has no user, so it shows
     * the signed-out local database and queues the user's writes as the
     * signed-out user's. With it, the reload shows the last user's rows, and
     * writes made meanwhile go into their queue. That queue is not replayed
     * until the session is confirmed — by a refresh once the connection is
     * back, or a sign-in. If the server then refuses the session, or someone
     * else signs in, the device switches users and the queue waits, kept, for
     * its author.
     *
     * The trade-off is the reason it is opt-in: on a shared device, the
     * previous user's cached rows can be read offline without a session.
     * Turn it on for installs that belong to one person. The id is forgotten
     * at sign-out, and when the server refuses the session; it is never used
     * when the server answered that there is no session.
     *
     * {@link OfflineStatus.unverifiedUser} is `true` while the device shows a
     * user whose session it has not confirmed.
     */
    keepLastUser?: boolean;
    /**
     * How many queued creates replay as one request. Defaults to `1`: every
     * queued write is its own request, in order. Raise it (up to 1 000) and a
     * run of consecutive offline creates in one table drains as one
     * `createMany` — 500 rows typed offline go back in a handful of requests
     * instead of 500 round trips.
     *
     * Only creates whose ids the SDK minted as strings are folded, and never
     * one that references another row of the same run: those are the writes a
     * lost answer cannot duplicate (the server refuses the id the second time,
     * and the create is recognised as its own) and whose values need nothing
     * from the server first. Anything else — and any run the server refuses or
     * defers for any reason but a lost connection — replays one write at a
     * time exactly as with the default, so each write still stands or falls
     * on its own.
     */
    replayBatchSize?: number;
}

/** What {@link OfflineConfig.onConflict} does with an edit the row has moved past. */
export type ConflictResolution = "overwrite" | "discard";

/** A snapshot of the engine's state, for a status indicator. */
export interface OfflineStatus {
    /** False once a request has failed to reach the server, until one does. */
    online: boolean;
    /** True while the queue is being replayed. */
    syncing: boolean;
    /** Local writes not yet accepted by the server. */
    pending: number;
    /** When the queue was last fully drained. */
    lastSyncedAt?: number;
    /** The last replay rejection, if any. */
    lastError?: string;
    /**
     * Whether the browser agreed to keep the offline database through storage
     * pressure (`navigator.storage.persist()`), asked when the first write is
     * queued. `false` means it may be evicted — on Safari, after seven days
     * without a visit — and unsent writes with it; a UI can warn. Unset until
     * asked, and where there is nothing to ask.
     */
    persisted?: boolean;
    /**
     * `true` while the local data shown is the last signed-in user's, opened
     * without a confirmed session ({@link OfflineConfig.keepLastUser}): their
     * writes queue, and none replays until the session is confirmed. Unset
     * otherwise.
     */
    unverifiedUser?: boolean;
}

export type { LiveResult, ObserveByIdOptions, ObserveOptions, RowSnapshotMeta } from "./table";

/** Which queue {@link OfflineApi.pending} and {@link OfflineApi.clear} act on. */
export interface OfflineQueueOptions {
    /**
     * The writes queued while nobody was signed in, instead of the current
     * user's.
     *
     * While someone is signed in these are held back: they were not made by
     * that user, so they are never replayed under their credentials, and never
     * moved into their queue. `pending({ orphaned: true })` lists them so the
     * app can decide — re-issue them as the signed-in user, or discard them
     * with `clear({ orphaned: true })`. Left alone, they replay the next time
     * nobody is signed in.
     *
     * With nobody signed in they are the current queue, and are not orphaned:
     * `pending({ orphaned: true })` lists nothing.
     */
    orphaned?: boolean;
}

/** What `client.offline` exposes to the app. */
export interface OfflineApi {
    /** Replay the queue now. Resolves with what was flushed and what remains. */
    sync(): Promise<{ flushed: number; remaining: number }>;
    /**
     * The queued mutations for the current user, oldest first — or, with
     * `{ orphaned: true }`, the ones queued while nobody was signed in (see
     * {@link OfflineQueueOptions.orphaned}).
     */
    pending(options?: OfflineQueueOptions): Promise<PendingMutation[]>;
    /** The current engine state — connectivity, queue depth, last sync. */
    status(): OfflineStatus;
    /** Subscribe to {@link OfflineStatus} changes (for a sync indicator). */
    onStatusChange(listener: (status: OfflineStatus) => void): () => void;
    /**
     * Drop the current user's queued mutations AND their local rows.
     * Destructive: queued writes are lost, not replayed. For "discard my
     * offline changes" flows, not for sign-out (scoping already isolates
     * users).
     *
     * With `{ orphaned: true }`, drop the writes queued while nobody was
     * signed in, and the local rows they were applied to, instead — the
     * current user's are left alone.
     */
    clear(options?: OfflineQueueOptions): Promise<void>;
    /** Subscribe to queue-size changes (for a "pending changes" badge). */
    onQueueChange(listener: (count: number) => void): () => void;
}

// In a module of its own so the client's barrel can export it without
// bringing the engine along — see offline-lazy.ts.
export { isOfflineError } from "./offline-errors";

function offlineError(message: string): CorabaseApiError {
    return new CorabaseApiError(message, { status: 0, code: "OFFLINE" });
}

/**
 * What a write discarded because an earlier write it depends on was refused is
 * reported with. It was never sent; the refusal that doomed it is its `cause`.
 */
function dependencyRejected(refused: PendingMutation, error: Error): CorabaseApiError {
    return new CorabaseApiError(
        `Not sent: an earlier queued write to the same row was refused (${error.message}).`,
        {
            status: error instanceof CorabaseApiError ? error.status : undefined,
            code: "DEPENDENCY_REJECTED",
            details: { rejectedMutationId: refused.mutationId },
            cause: error
        }
    );
}

/**
 * A refusal about what a write contains — a field the table no longer
 * has, one the caller may not write, a value a constraint refuses — rather
 * than about the row or the caller as a whole.
 */
function isFieldRefusal(error: unknown): boolean {
    if (!(error instanceof CorabaseApiError)) return false;
    return error.status === 400 || error.status === 403 || error.status === 422;
}

/**
 * `value` with every occurrence of `from` replaced by `to`, walking plain
 * objects and arrays — and whether anything was replaced.
 *
 * Only ever called with an id the SDK minted for an offline create (a UUID, or
 * a negative number from the clock), which nothing but a reference to that row
 * can equal. That is what makes replacing by value sound without knowing which
 * columns are references.
 */
function replaceMintedId(value: unknown, from: string | number, to: string | number): { value: unknown; changed: boolean } {
    if (value === from) return { value: to, changed: true };
    if (Array.isArray(value)) {
        let changed = false;
        const out = value.map((item) => {
            const replaced = replaceMintedId(item, from, to);
            changed ||= replaced.changed;
            return replaced.value;
        });
        return changed ? { value: out, changed } : { value, changed };
    }
    if (isPlainObject(value)) {
        let changed = false;
        const out: AnyRow = {};
        for (const [key, item] of Object.entries(value as AnyRow)) {
            const replaced = replaceMintedId(item, from, to);
            changed ||= replaced.changed;
            setOwn(out, key, replaced.value);
        }
        return changed ? { value: out, changed } : { value, changed };
    }
    return { value, changed: false };
}

/**
 * A plain object from any realm — a queued payload read back from the store is
 * a structured clone, whose `Object.prototype` need not be this one. A class
 * instance (a `Date`) is not walked.
 */
function isPlainObject(value: unknown): value is AnyRow {
    if (value === null || typeof value !== "object") return false;
    const proto = Object.getPrototypeOf(value);
    return proto === null || Object.getPrototypeOf(proto) === null;
}

/**
 * The key a folded run is sent under: its first and last member and its
 * length, which fixes its composition.
 */
function runKey(run: readonly PendingMutation[]): string {
    return `${run[0].mutationId}..${run[run.length - 1].mutationId}:${run.length}`;
}

/** Whether a queued write's payload mentions `id` anywhere — see {@link replaceMintedId}. */
function mentionsMintedId(op: PendingMutation, id: string | number): boolean {
    const payloads: unknown[] = [op.data, ...(op.updates ?? []).map((u) => u.data)];
    return payloads.some((payload) => replaceMintedId(payload, id, "").changed);
}

/**
 * A page that local rows were added to, cut back to the `limit` it was asked
 * with — as a refetch would return it.
 *
 * Sorted, the page is cut where the order puts it. Unsorted, the rows created
 * here (the last `added`) stand where they were placed, and the server's rows
 * make room from the end of the page.
 */
function fitToLimit<R>(rows: R[], limit: number, added: number, sorted: boolean): R[] {
    if (!(limit > 0) || rows.length <= limit) return rows;
    if (sorted || added === 0) return rows.slice(0, limit);
    const local = rows.slice(rows.length - added);
    const server = rows.slice(0, rows.length - added);
    return [...server.slice(0, Math.max(0, limit - local.length)), ...local].slice(0, limit);
}

/**
 * Call the app back without letting it break the engine.
 *
 * A status badge that throws while rendering used to abort a replay half way
 * (and skip every listener registered after it); the replay's own failure
 * handling then had an error that was never about the replay. The app's error
 * is still reported, on the console, where an uncaught one would have gone.
 */
function callSafely(callback: () => void): void {
    try {
        callback();
    } catch (error) {
        console.error("[corabase offline] A listener threw:", error);
    }
}

/** The server has no such row — deleted by someone else, or never visible to this user. */
/** A `412`: the row is no longer the version an `If-Match` named. */
function isPreconditionFailed(error: unknown): error is CorabaseApiError {
    return error instanceof CorabaseApiError && error.status === 412;
}

function isNotFoundError(error: unknown): boolean {
    return error instanceof CorabaseApiError && error.status === 404;
}

function generateOfflineStringId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }
    // Non-cryptographic fallback for exotic runtimes; collision odds are
    // irrelevant at offline-queue scale.
    return `off-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The last temporary numeric id minted, so the next one is smaller.
 *
 * Module-scoped and strictly decreasing: two temporary ids in the same session
 * must not collide, and neither must one minted a millisecond after another.
 * Another tab has a module of its own, which the random part of
 * {@link nextOfflineNumericId} covers.
 */
let lastOfflineNumericId = 0;

/**
 * A temporary id for a table whose ids are numbers.
 *
 * **Negative**, which is the convention every local-first engine settles on for
 * the same reason: a real key is a positive integer or an identity sequence, so
 * the sign alone says "this one is not the server's yet" — and it stays a
 * number, which is what matters. A UUID string was minted for every table,
 * so a `create` while offline handed back `{ id: "526e2faf-…" }` on a row the
 * generated types declare `id: number`. Anything that put that in a URL, a
 * foreign key or an `id.toFixed()` was wrong or threw until the replay
 * reconciled it — and the SDK's own types said it could not happen.
 */
function generateOfflineNumericId(): number {
    lastOfflineNumericId = nextOfflineNumericId(lastOfflineNumericId, Date.now(), Math.random());
    return lastOfflineNumericId;
}

/**
 * The temporary numeric id after `last` (0 for none yet), at `now` with the
 * random draw `random` in [0, 1).
 *
 * The millisecond, scaled by 1000, with three random digits under it. Tabs of
 * one origin share the offline database but not the module that remembers
 * `last`, so two that create in the same millisecond minted the same id from
 * the millisecond alone, and one row took the other's place in the store.
 * Scaled, the value stays a safe integer for another two centuries.
 */
export function nextOfflineNumericId(last: number, now: number, random: number): number {
    const candidate = -(now * 1000 + Math.floor(random * 1000));
    return last === 0 ? candidate : Math.min(candidate, last - 1);
}

type AnyRow = Record<string, unknown>;
type InnerFactory = (slug: string) => SDKTableClient<AnyRow>;

/**
 * The row an optimistic write puts in the cache before the server has seen it.
 *
 * It is NOT an `M`, and saying so is the point of collecting this in one place.
 * `M` is the row as the database has it — every server default, every generated
 * column, every `afterRead` transform. What an optimistic write has is the
 * fields the caller supplied (plus, on an update, whatever was already cached)
 * and an id, which may itself be a locally-minted placeholder.
 *
 * The two are reconciled when the queued write drains and the server's row
 * replaces this one. Until then the SDK hands the caller this, under `M`,
 * because that is what the offline API's return type promises — and there is
 * nothing in this file that can make that promise true.
 *
 * So: one deliberate assertion, named, rather than five spread across the
 * create / createMany / update / upsert paths, each free to assemble the fields
 * differently. Fixing it properly means the offline surface saying what it
 * actually returns, which is a change to its public types.
 */
function optimisticRow<M>(fields: AnyRow, id: string | number): M {
    return { ...fields, id } as M;
}

/**
 * Whether a query answers with something narrower than whole rows: `fields`
 * returns only the columns it names (and the key), and `distinct` collapses
 * rows into their distinct projections. Either way what comes back is not a
 * row of the table, and must not be stored as one.
 */
function isProjection(params?: FindParams): boolean {
    return (params?.fields?.length ?? 0) > 0 || params?.distinct === true;
}

/** `row` narrowed to `keys`: a local row in the shape a projection has. */
function pick(row: AnyRow, keys: readonly string[]): AnyRow {
    const out: AnyRow = {};
    for (const key of keys) if (Object.hasOwn(row, key)) setOwn(out, key, row[key]);
    return out;
}

/** A snapshot as read back from the store, its projected rows revived. */
function readSnapshot(value: unknown): QuerySnapshot {
    const snapshot = value as QuerySnapshot;
    return snapshot.rows ? { ...snapshot, rows: snapshot.rows.map((row) => hydrateRow<AnyRow>(row)) } : snapshot;
}

/** What the server said about one query, as ids into the local row database. */
interface QuerySnapshot {
    ids: (string | number)[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
    /**
     * For a projected query (`fields`, `distinct`): the rows the server
     * answered with, as it sent them. They carry only the columns asked for,
     * so they are kept with the answer rather than in the row store, where
     * they would replace the full rows every other query reads.
     */
    rows?: AnyRow[];
}

/**
 * Which user an operation runs for: the scope, and the epoch of that scope.
 *
 * Captured before an operation's first await and handed to every write it
 * makes to the local database or the queue — see `OfflineManager.scopeEpoch`.
 */
interface ScopeTicket {
    scope: string;
    epoch: number;
    /**
     * Taken while the scope is the last user's, unconfirmed
     * ({@link OfflineConfig.keepLastUser}). A request made then carries no
     * credentials, so its answer is what an anonymous caller may see — never
     * kept as the user's rows, and never a reason to drop one.
     */
    unverified?: true;
}

/** The queue's row ids for one table — see `OfflineManager.pendingIndex`. */
interface PendingIds {
    /** Rows any queued write writes to. */
    writes: Set<string>;
    /** Rows a queued write creates. */
    creates: Set<string>;
    /** The first queued write to each row. */
    first: Map<string, PendingMutation>;
}

interface RowEntry {
    row: AnyRow;
    cachedAt: number;
    /** Bumped on every local change, so observers can diff cheaply. */
    rev: number;
}

interface CollectionState {
    rows: Map<string, RowEntry>;
    snapshots: Map<string, QuerySnapshot>;
    /**
     * Query keys whose snapshot came from a request that completed in this
     * session. Deliberately not persisted: a snapshot read back off disk is
     * exactly what "from the cache" means, however recent it looks.
     */
    fresh: Set<string>;
    /** The same, per row id, for `observeById`. */
    freshRows: Set<string>;
    /** Ids the server has confirmed do not exist — a negative cache. */
    absent: Set<string>;
    /**
     * Per row id, the version the server last reported for it — the
     * `If-Match` of an edit queued against it ({@link OfflineConfig.onConflict}).
     * In memory only: a version is a fact about a read, and a row read back off
     * disk has not been read from the server.
     */
    etags?: Map<string, string>;
    loaded?: Promise<void>;
    /**
     * True once the persisted rows are in memory. Observers must not emit
     * before this: an empty map during the load is not an empty table,
     * and emitting it would flash an empty list over real data.
     */
    ready: boolean;
}

interface Observer {
    slug: string;
    params?: FindParams;
    /** Set for observeById; then `params` is unused. */
    id?: string | number;
    emit: () => void;
    /** Re-run this observer's query against the server. */
    refresh: () => Promise<unknown>;
    signature?: string;
    error?: Error;
    settled: boolean;
}

// `\u0000` as an escape, not a raw NUL byte in the source. The value is
// identical — an id can never contain it, which is the point — but written raw it
// made this whole file test as binary, so every `grep` over the repo skipped
// all 1,700 lines of it in silence.
const MISSING = "\u0000missing";

/**
 * Replays to spend on a mutation whose idempotency key the server is still
 * holding, when the app has not asked for more.
 *
 * Retries double from a second and cap at the sync interval, so the default
 * budget of five covers about half a minute — less than the lease a server
 * gives a claim nobody came back for. This many outlast it with room for a slow
 * batch, and the count is what stops a server that never releases the key from
 * blocking the queue behind it indefinitely.
 */
const IN_PROGRESS_MIN_RETRIES = 12;

/** The scope of whatever is cached and queued while nobody is signed in. */
const SIGNED_OUT_SCOPE = "anon";

/** The most rows one folded replay sends: the server's default bulk limit. */
const MAX_REPLAY_BATCH = 1_000;

/**
 * Where {@link OfflineConfig.keepLastUser} keeps the last signed-in user's id.
 * In the cache area but under no user's scope, so clearing one user's data
 * leaves it alone.
 */
/** Kept in the offline database, whose names stay as they were before the rename (`offline-store.ts`). */
const LAST_USER_KEY = "rebase-offline:last-user";

export class OfflineManager {
    private readonly store: OfflineStore;
    private readonly maxCachedQueries: number;
    private readonly maxCachedRows: number;
    private readonly maxRetries: number;
    private readonly onSyncError?: OfflineConfig["onSyncError"];
    private readonly onConflict?: OfflineConfig["onConflict"];
    private readonly createInner: InnerFactory;
    private readonly inners = new Map<string, SDKTableClient<AnyRow>>();
    private readonly connectivity: ConnectivityMonitor;
    private readonly keepLastUser: boolean;
    private readonly replayBatchSize: number;

    private scope = SIGNED_OUT_SCOPE;
    /**
     * The scope is the last signed-in user's, taken without a confirmed
     * session ({@link resumeLastUser}). Nothing replays while it is set: the
     * queue is sent under the credentials of whoever is signed in, and nobody
     * is yet.
     */
    private unverified = false;
    /**
     * Set while the manager does not know whose data it holds: from
     * {@link holdScope} until the next {@link setScope}. `scope` is not
     * consulted meanwhile — no operation gets a {@link ScopeTicket}, and
     * nothing reads or writes the store.
     */
    private scopeHold?: { known: Promise<void>; release: () => void };
    /**
     * Bumped by every change of user, and by `clear()`.
     *
     * The load paths always re-checked the scope after their awaits; the write
     * paths did not. A `find` sent for user A that answered after B had signed
     * in wrote A's RLS-filtered rows into B's local database, under B's keys,
     * and showed them to B's observers; a replay acknowledged after the switch
     * dequeued a key under B's scope that did not exist, so A's write stayed
     * queued and was sent again when A came back. Every write now carries the
     * {@link ScopeTicket} its operation started under, and one that is stale
     * touches nothing that belongs to the new user.
     */
    private scopeEpoch = 0;
    /** The local database: normalized rows and query snapshots per table. */
    private collections = new Map<string, CollectionState>();
    /** In-memory mirror of the current scope's queue, in replay order. */
    private queueEntries: PendingMutation[] = [];
    private get queue(): PendingMutation[] {
        return this.queueEntries;
    }
    private set queue(next: PendingMutation[]) {
        this.queueEntries = next;
        this.pendingIndex = undefined;
    }
    /**
     * Per table, the row ids the queue writes to and the ones it creates
     * — {@link hasPending} and {@link isLocallyCreated}, which answering a
     * page asks once or twice per row. Each used to scan the whole queue: a
     * 500-row page against 200 queued writes read 80,000 queue entries, on
     * every emit. Built on first use after the queue changes; whatever changes
     * it in place calls {@link queueChangedInPlace}.
     */
    private pendingIndex?: Map<string, PendingIds>;
    /**
     * The mutations currently on the wire: one, or the members of a folded
     * run (`replayBatchSize`).
     *
     * `flush` awaits `replay(op)` with `op` still at the head of `queue`, so for
     * the whole duration of that request the in-flight op is also the queue's
     * *tail* whenever it is the only entry. Both shortcuts in `enqueue` reach
     * for the tail, and neither may touch an op the server is already reading:
     *
     * - Coalescing an update into it mutates a payload that has already been
     *   serialized and sent, and `drop` then removes the whole entry on ACK —
     *   so the second edit is neither sent nor kept. A silently lost write.
     * - Cancelling it out against a delete assumes the server never saw the
     *   create. It is seeing it right now, so the row would be created and the
     *   delete never queued — an orphan row nothing will ever remove.
     *
     * Guarding on ids rather than on a boolean is what keeps this correct
     * when a folded run sends several at once, its last member the tail.
     */
    private readonly inFlight = new Set<string>();
    private queueLoad?: Promise<void>;
    /** Serializes enqueues so concurrent writes keep the order the app made them. */
    private enqueueChain: Promise<unknown> = Promise.resolve();
    private flushPromise?: Promise<{ flushed: number; remaining: number }>;
    private queueListeners = new Set<(count: number) => void>();
    private statusListeners = new Set<(status: OfflineStatus) => void>();
    private observers = new Map<string, Set<Observer>>();
    private refreshPending = new Set<string>();
    private revCounter = 0;
    private disposed = false;
    /** Whether {@link requestPersistence} has asked. */
    private persistenceRequested = false;
    private currentStatus: OfflineStatus = { online: true, syncing: false, pending: 0 };
    private readonly channel?: BroadcastChannel;
    private readonly tabId = createMutationId();

    readonly api: OfflineApi;

    constructor(config: OfflineConfig, createInner: InnerFactory) {
        this.store = config.store
            ?? (typeof indexedDB !== "undefined" ? new IndexedDBOfflineStore() : new MemoryOfflineStore());
        this.maxCachedQueries = config.maxCachedQueriesPerTable ?? 50;
        this.maxCachedRows = config.maxCachedRowsPerTable ?? 5_000;
        this.maxRetries = config.maxRetries ?? 5;
        this.onSyncError = config.onSyncError;
        this.onConflict = config.onConflict;
        this.keepLastUser = config.keepLastUser === true;
        const batch = Math.floor(config.replayBatchSize ?? 1);
        this.replayBatchSize = Number.isFinite(batch) ? Math.min(Math.max(batch, 1), MAX_REPLAY_BATCH) : 1;
        this.createInner = createInner;

        const maxBackoffMs = config.syncIntervalMs ?? 60_000;
        this.connectivity = new ConnectivityMonitor({
            maxBackoffMs: Math.max(1_000, maxBackoffMs),
            // With no retry timer nothing would ever reopen the window, so a
            // single failure would strand the client offline forever.
            respectBackoff: maxBackoffMs > 0
        });
        if (maxBackoffMs > 0) {
            this.connectivity.onRetryDue = () => { void this.sync().catch(() => undefined); };
        }
        // Whatever the retry policy: `0` turns off the timer, not the
        // browser's word that the connection is back (see `syncIntervalMs`).
        this.connectivity.onOnline = () => { void this.sync().catch(() => undefined); };
        this.connectivity.onChange((online) => {
            this.patchStatus({ online });
            if (online) this.revalidateAll();
        });
        this.currentStatus.online = this.connectivity.isOnline();

        // Other tabs share the same IndexedDB. Without this they would each
        // hold a stale copy of the row database and quietly diverge — one tab
        // showing an edit the other never learns about. A memory store is not
        // shared with anyone, so there is nothing to reconcile and the channel
        // would only relay writes between unrelated clients.
        const crossTab = config.crossTab ?? this.store instanceof IndexedDBOfflineStore;
        if (crossTab && typeof BroadcastChannel !== "undefined") {
            try {
                // Named as the database is, which keeps its name from before the
                // rename: a tab on an older build listens on this one.
                this.channel = new BroadcastChannel("rebase-offline");
                this.channel.onmessage = (event: MessageEvent) => this.onBroadcast(event.data);
                // Node's BroadcastChannel is ref'd, and a script that opened a
                // client should still be able to exit.
                unref(this.channel);
            } catch {
                // Not fatal: a browser that refuses the channel just loses
                // cross-tab propagation.
            }
        }

        this.api = {
            sync: () => this.sync(),
            pending: async (options) => {
                if (options?.orphaned) {
                    await this.scopeKnown();
                    if (this.scope === SIGNED_OUT_SCOPE) return [];
                    // Read off the store, never loaded into `queue`: nothing
                    // here may replay under the signed-in user's credentials.
                    return await this.readQueue(`${SIGNED_OUT_SCOPE}|`);
                }
                await this.ensureQueueLoaded();
                // Deep-copied: these are live queue entries (tail coalescing
                // mutates them in place), and a caller must not be able to
                // edit what will be replayed. Through the codec, which a bare
                // structured clone would flatten every class instance past.
                return this.queue.map((m) => hydrateMutation(structuredClone(dehydrateMutation(m))));
            },
            status: () => ({ ...this.currentStatus }),
            onStatusChange: (listener) => {
                this.statusListeners.add(listener);
                return () => this.statusListeners.delete(listener);
            },
            clear: async (options) => {
                await this.scopeKnown();
                if (options?.orphaned) {
                    if (this.scope === SIGNED_OUT_SCOPE) return;
                    await this.store.clear(`${SIGNED_OUT_SCOPE}|`);
                    // A tab still signed out holds that queue in memory.
                    this.broadcast({ type: "queue" }, SIGNED_OUT_SCOPE);
                    return;
                }
                // Anything in flight was read for the rows being thrown away.
                this.scopeEpoch++;
                await this.store.clear(`${this.scope}|`);
                this.queue = [];
                this.resetCollections();
                this.patchStatus({ pending: 0, lastError: undefined });
                this.notifyQueue();
                for (const slug of this.observers.keys()) this.notifyCollection(slug, false);
            },
            onQueueChange: (listener) => {
                this.queueListeners.add(listener);
                return () => this.queueListeners.delete(listener);
            }
        };
    }

    /**
     * Cache and queue are partitioned per signed-in user: cached rows are
     * RLS-filtered for the user who fetched them, and queued writes must
     * replay under the credentials that made them — so neither may ever leak
     * across a sign-out/sign-in on a shared browser.
     */
    setScope(uid: string | undefined, options?: { unverified?: boolean }): void {
        const next = uid || SIGNED_OUT_SCOPE;
        const unverified = next !== SIGNED_OUT_SCOPE && options?.unverified === true;
        if (!unverified) this.rememberUser(uid);
        const hold = this.scopeHold;
        if (!hold && next === this.scope) {
            if (this.unverified && !unverified) {
                // The user this device was showing is the one signed in: their
                // rows stay where they are, and their queue can go now.
                this.unverified = false;
                this.patchStatus({ unverifiedUser: undefined });
                void this.sync().catch(() => undefined);
            }
            return;
        }
        this.scope = next;
        this.unverified = unverified;
        this.scopeHold = undefined;
        this.leaveScope();
        this.patchStatus({ unverifiedUser: unverified || undefined });
        // What was waiting for a user runs for this one.
        hold?.release();
        this.revalidateAll();
        // The returning user's queue may hold writes from a previous session.
        void this.sync().catch(() => undefined);
    }

    /** Whether the manager was created with {@link OfflineConfig.keepLastUser}. */
    get keepsLastUser(): boolean {
        return this.keepLastUser;
    }

    /**
     * Take the scope of the last user who signed in on this device, without a
     * session — for a load whose session restore could not reach the server.
     * See {@link OfflineConfig.keepLastUser}. With no user remembered (or the
     * option off) this is the signed-out scope, as it would have been anyway.
     *
     * Only while the scope is still held: an auth event that settled it while
     * the id was being read is newer news.
     */
    async resumeLastUser(): Promise<void> {
        let uid: string | undefined;
        if (this.keepLastUser) {
            try {
                const entry = await this.store.getCache(LAST_USER_KEY);
                if (typeof entry?.value === "string" && entry.value) uid = entry.value;
            } catch {
                // A store that cannot be read has no user to offer.
            }
        }
        if (!this.scopeHold) return;
        this.setScope(uid, { unverified: uid !== undefined });
    }

    /**
     * Keep the signed-in user's id for {@link resumeLastUser}, or forget it at
     * sign-out. Forgetting does not depend on the option, so turning it off
     * does not leave the last id behind for good.
     */
    private rememberUser(uid: string | undefined): void {
        const write = uid
            ? (this.keepLastUser ? this.store.setCache(LAST_USER_KEY, { value: uid, cachedAt: Date.now() }) : undefined)
            : this.store.deleteCache([LAST_USER_KEY]);
        void write?.catch(() => undefined);
    }

    /**
     * Forget whose data this is until the next {@link setScope}.
     *
     * For the time before the client knows who is signed in — a session being
     * restored on load. Taking that time for "signed out" would put the user's
     * own writes in the signed-out queue, which no sign-in replays, and show
     * them the signed-out local database instead of theirs.
     *
     * Meanwhile the manager has no scope at all. Every operation — a read, a
     * write, a replay, `pending()`, `clear()` — waits for one and then runs
     * for whoever it turns out to be, and nothing reads or writes the store.
     * A realtime frame arriving in between is handed on as the server sent it
     * and kept nowhere.
     */
    holdScope(): void {
        if (this.scopeHold) return;
        let release!: () => void;
        const known = new Promise<void>((resolve) => { release = resolve; });
        this.scopeHold = { known, release };
        this.leaveScope();
    }

    /** Let go of the current user's rows and queue: in memory, and on screen. */
    private leaveScope(): void {
        this.scopeEpoch++;
        this.queueLoad = undefined;
        this.queue = [];
        this.resetCollections();
        this.patchStatus({ pending: 0, lastError: undefined });
        this.notifyQueue();
        // Everything on screen belongs to the previous user.
        for (const slug of this.observers.keys()) this.notifyCollection(slug, false);
    }

    /** Settles once the manager knows whose data it holds — see {@link holdScope}. */
    private async scopeKnown(): Promise<void> {
        while (this.scopeHold) await this.scopeHold.known;
    }

    /**
     * The user an operation is running for — see {@link scopeEpoch} — or
     * nothing while that is not known ({@link holdScope}). An operation takes
     * it as `this.ticket() ?? await this.nextTicket()`, before its first await.
     */
    private ticket(): ScopeTicket | undefined {
        if (this.scopeHold) return undefined;
        return this.currentTicket();
    }

    /** The ticket of whoever the held scope turns out to be. */
    private async nextTicket(): Promise<ScopeTicket> {
        await this.scopeKnown();
        return this.currentTicket();
    }

    private currentTicket(): ScopeTicket {
        return this.unverified
            ? { scope: this.scope, epoch: this.scopeEpoch, unverified: true }
            : { scope: this.scope, epoch: this.scopeEpoch };
    }

    /**
     * Whether a write may go to the server now. Not while the scope is the last
     * user's, unconfirmed: it would go out with no credentials, as nobody. It
     * queues for its author instead, as it does offline.
     */
    /**
     * A filtered write runs on the server or not at all: refused while writes
     * are being queued, and while this table has queued writes the
     * server has not seen — the filter would be judged against rows they are
     * about to change.
     */
    private assertOnlineForFilteredWrite(slug: string, method: string): void {
        if (this.sendsWrites() && !this.hasPendingIn(slug)) return;
        throw new CorabaseClientError(
            `${method}() on "${slug}" needs the server: which rows a filter matches is the server's answer, ` +
            "so a filtered write is not queued offline, nor sent ahead of writes this table still has queued.",
            { code: "OFFLINE_FILTERED_WRITE_UNSUPPORTED" }
        );
    }

    private sendsWrites(): boolean {
        return this.connectivity.shouldAttempt() && !this.unverified;
    }

    private readonly reachedUnconfirmedListeners = new Set<() => void>();

    /**
     * `listener` runs when a request made while the scope is unconfirmed
     * reached the server: the connection is back, so the session can be asked
     * about. The client wires it to the same confirmation the status listener
     * runs — the status may never have said the connection was gone.
     */
    onReachedUnconfirmed(listener: () => void): () => void {
        this.reachedUnconfirmedListeners.add(listener);
        return () => this.reachedUnconfirmedListeners.delete(listener);
    }

    private reachedUnconfirmed(): void {
        for (const listener of this.reachedUnconfirmedListeners) callSafely(listener);
    }

    /** Whether an operation's user is still the signed-in one. */
    private isCurrent(ticket: ScopeTicket): boolean {
        return ticket.epoch === this.scopeEpoch;
    }

    /**
     * Throw away every local row, for a scope change or an explicit clear.
     *
     * The state objects are replaced rather than emptied, so a load still in
     * flight for the previous user fails its identity check and discards what
     * it read instead of grafting it onto the new one. The replacements are
     * marked ready: nothing needs loading until something asks, and observers
     * have to be told *now* that the rows they are showing are gone.
     */
    private resetCollections(): void {
        const slugs = [...this.collections.keys()];
        this.collections = new Map();
        for (const slug of slugs) {
            this.collections.set(slug, {
                rows: new Map(),
                snapshots: new Map(),
                fresh: new Set(),
                freshRows: new Set(),
                absent: new Set(),
                ready: true
            });
        }
    }

    /** Release listeners, timers and the cross-tab channel (client.close()). */
    dispose(): void {
        this.disposed = true;
        this.connectivity.dispose();
        try {
            this.channel?.close();
        } catch {
            // A channel that is already closed is not a problem.
        }
        this.observers.clear();
        this.queueListeners.clear();
        this.statusListeners.clear();
    }

    // ─── Table wrapping ──────────────────────────────────────────────────────

    wrap<M extends AnyRow>(slug: string, inner: TableClient<M>): TableClient<M> {
        this.inners.set(slug, inner as SDKTableClient<AnyRow>);

        /**
         * `find`, and the page reader of `iterate()` / `findAll()` when `walk`
         * is set.
         *
         * A walk reads `meta.hasMore` as the server's word on whether to go
         * on. A page the server never answered here is evaluated over whatever
         * rows happen to be cached, and its `hasMore` is about those rows — so
         * offline, `findAll()` stopped at the first such page and returned a
         * fraction of the table as the whole of it, with nothing to tell
         * the two apart. A walk refuses that page instead.
         */
        const findPage = async (params: FindParams<M> | undefined, walk: boolean): Promise<FindResult<M>> => {
            const ticket = this.ticket() ?? await this.nextTicket();
            const state = await this.ensureCollection(slug);
            if (this.connectivity.shouldAttempt()) {
                try {
                    const res = await inner.find(params);
                    this.connectivity.markSuccess();
                    // Answered for a user who has since signed out: theirs
                    // to read, not the next user's to keep.
                    if (!this.isCurrent(ticket)) return res;
                    // Read with no credentials: the local rows answer.
                    if (ticket.unverified) this.reachedUnconfirmed();
                    else {
                        await this.ingest(slug, res.data ?? [], ticket, isProjection(params));
                        if (!this.isCurrent(ticket)) return res;
                        const snapshot = this.recordSnapshot(slug, params, res, ticket);
                        const answer = this.answer<M>(slug, params, snapshot);
                        this.notifyCollection(slug, false);
                        return { data: answer.data, meta: answer.meta };
                    }
                } catch (error) {
                    if (!isNetworkError(error)) {
                        // A 5xx or a rate limit still deserves the cached
                        // answer rather than an exception the app has to
                        // special-case, but only when we have one.
                        if (isRetryableError(error) && this.hasLocalAnswer(state, slug, params)
                            && !(walk && !this.snapshotFor(slug, params))) {
                            const answer = this.answer<M>(slug, params, this.snapshotFor(slug, params));
                            return { data: answer.data, meta: answer.meta };
                        }
                        throw error;
                    }
                    this.connectivity.markFailure();
                }
            }
            if (walk && !this.snapshotFor(slug, params)) throw unwalkable();
            const answer = this.localFind<M>(slug, params);
            // Falling back is a state change even when the rows are the
            // same — it is how a "showing cached data" badge lights up.
            this.notifyCollection(slug, false);
            return { data: answer.data, meta: answer.meta };
        };
        const unwalkable = () => offlineError(
            `Offline: a page of "${slug}" the server has not answered on this device is needed to ` +
            "read the table to the end, and the local database cannot say what is on it."
        );

        const wrapped: TableClient<M> = {
            find: (params?: FindParams<M>) => findPage(params, false),

            // Paginates through the local database page by page as the server
            // answered those pages here, and rejoins the network mid-walk if
            // it returns. A page it never answered fails the walk — see
            // `findPage`.
            iterate: (params?: IterateParams<M>) => paginateFind<M>((p) => findPage(p, true), params, slug),

            findAll: (params?: FindAllParams<M>) => collectAllPages<M>((p) => findPage(p, true), params, slug),

            findById: async (id: string | number, options?: ByIdReadOptions) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                if (this.connectivity.shouldAttempt()) {
                    try {
                        const row = await inner.findById(id, options);
                        this.connectivity.markSuccess();
                        if (!this.isCurrent(ticket)) return row;
                        // Read with no credentials: a 404 here is not the
                        // server saying the user's row is gone.
                        if (ticket.unverified) {
                            this.reachedUnconfirmed();
                            return this.localRow<M>(slug, id);
                        }
                        if (row !== undefined) {
                            await this.ingest(slug, [row], ticket);
                        } else if (!this.hasPending(slug, id)) {
                            // The server is authoritative that it is gone, and
                            // nothing local is waiting to recreate it.
                            this.removeLocalRow(slug, id, ticket, true);
                        }
                        this.notifyCollection(slug, false);
                        const local = this.localRow<M>(slug, id);
                        // The row's version, as the server reported it, so
                        // `etagOf(row)` works as it does without offline. Not
                        // on a row a queued write has changed here: that is
                        // not the version the server holds.
                        const etag = etagOf(row);
                        return etag && local !== undefined && !this.hasPending(slug, id)
                            ? withETag({ ...local }, etag)
                            : local;
                    } catch (error) {
                        if (!isNetworkError(error)) throw error;
                        this.connectivity.markFailure();
                    }
                }
                const local = this.localRow<M>(slug, id);
                if (local !== undefined || this.hasPending(slug, id)) return local;
                // "Not there" is an answer, and one we may already have.
                if (this.collections.get(slug)?.absent.has(String(id))) return undefined;
                throw offlineError(
                    `Offline: "${slug}" row ${String(id)} is not in the local database.`
                );
            },

            get: async (id: string | number) => {
                // Defined in terms of the wrapper's own `findById`, so the whole
                // offline path — local row, pending write, the "not in the local
                // database" error — applies unchanged, and only the absent case
                // differs.
                const row = await wrapped.findById(id);
                if (row === undefined) {
                    throw new CorabaseApiError(
                        `No record with id ${JSON.stringify(String(id))} in "${slug}".`,
                        { status: 404, code: "NOT_FOUND" }
                    );
                }
                return row;
            },

            create: async (data: Partial<M>, id?: string | number, options?: WriteOptions) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                // Named before it is sent: if the answer is lost, the queued
                // replay presents the same key on the same request, and the
                // server can tell it from a second create.
                const idempotencyKey = options?.idempotencyKey ?? createMutationId();
                let sent = false;
                if (this.sendsWrites()) {
                    try {
                        const row = await inner.create(data, id, { ...options, idempotencyKey });
                        this.connectivity.markSuccess();
                        await this.ingest(slug, [row], ticket);
                        this.notifyCollection(slug);
                        this.scheduleRefresh(slug);
                        return row;
                    } catch (error) {
                        if (!isNetworkError(error)) throw error;
                        this.connectivity.markFailure();
                        sent = true;
                    }
                }
                const providedId = id ?? (data as AnyRow).id as string | number | undefined;
                const rowId = providedId ?? this.mintOfflineId(slug);
                const row = optimisticRow<M>(data as AnyRow, rowId);
                await this.enqueue({
                    collection: slug,
                    type: "create",
                    id: rowId,
                    data: row,
                    generatedId: providedId === undefined,
                    ...(sent ? { sent: { idempotencyKey, data: { ...(data as AnyRow) }, id } } : {}),
                    rollback: { rows: { [String(rowId)]: this.rawLocalRow(slug, rowId) ?? null } }
                }, ticket);
                this.setLocalRow(slug, rowId, row, ticket);
                this.notifyCollection(slug);
                return row;
            },

            createMany: async (
                data: Partial<M>[],
                options?: { upsert?: boolean; onConflict?: readonly string[] } & WriteOptions
            ) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                if (!Array.isArray(data)) {
                    throw invalidBulkBody("createMany expects an array of records.");
                }
                if (data.length === 0) return [];
                // As in `create`: the key the batch is sent under is the key
                // its replay is sent under.
                const idempotencyKey = options?.idempotencyKey ?? createMutationId();
                let sent = false;
                if (this.sendsWrites()) {
                    try {
                        const rows = await inner.createMany(data, { ...options, idempotencyKey });
                        this.connectivity.markSuccess();
                        await this.ingest(slug, rows, ticket);
                        this.notifyCollection(slug);
                        this.scheduleRefresh(slug);
                        return rows;
                    } catch (error) {
                        if (!isNetworkError(error)) throw error;
                        this.connectivity.markFailure();
                        sent = true;
                    }
                }
                // Refused for the reason `upsert` refuses it: which row a
                // natural key names is the server's to find, and the rows below
                // are about to be given ids that name none of them. A batch
                // already sent is different — its replay is that same request.
                if (!sent && options?.onConflict?.length) {
                    throw new CorabaseClientError(
                        `Cannot upsert into "${slug}" while offline: the rows it would replace can only be ` +
                        "found by the server. Upserting on the primary key, with the key in each row, is " +
                        "queued; upserting on a natural key is not.",
                        { code: "OFFLINE_UPSERT_UNSUPPORTED" }
                    );
                }
                const rows = data.map((r) =>
                    optimisticRow<M>(r as AnyRow, ((r as AnyRow).id as string | number) ?? this.mintOfflineId(slug)));
                const rollback: Record<string, AnyRow | null> = {};
                for (const row of rows) {
                    const key = String(row.id);
                    rollback[key] = this.rawLocalRow(slug, row.id as string | number) ?? null;
                }
                await this.enqueue({
                    collection: slug,
                    type: "createMany",
                    data: rows,
                    upsert: options?.upsert,
                    ...(sent
                        ? {
                            sent: {
                                idempotencyKey,
                                data: data.map((r) => ({ ...(r as AnyRow) })),
                                ...(options?.onConflict?.length ? { onConflict: [...options.onConflict] } : {})
                            }
                        }
                        : {}),
                    rollback: { rows: rollback }
                }, ticket);
                for (const row of rows) this.setLocalRow(slug, row.id as string | number, row, ticket);
                this.notifyCollection(slug);
                return rows;
            },

            /**
             * Upsert, with the one case that cannot be resolved without the
             * server refused rather than guessed.
             *
             * On the primary key an upsert is create-or-replace, which the
             * local store can do and the queue already carries (`createMany`
             * with `upsert`). On a natural key it is not: deciding whether a
             * row with that email exists means an index this store does not
             * keep, and inventing an id would insert a duplicate the moment the
             * queue drains — the exact outcome upsert exists to prevent.
             */
            upsert: async (data: Partial<M>, options?: UpsertOptions<M>) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                if (this.sendsWrites()) {
                    try {
                        const row = await inner.upsert(data, options);
                        this.connectivity.markSuccess();
                        // A stored row a conflict rule kept comes back as nothing.
                        if (row) await this.ingest(slug, [row], ticket);
                        this.notifyCollection(slug);
                        this.scheduleRefresh(slug);
                        return row;
                    } catch (error) {
                        if (!isNetworkError(error)) throw error;
                        this.connectivity.markFailure();
                    }
                }
                const rowId = (data as AnyRow).id as string | number | undefined;
                // Whether a conflict rule keeps the stored row is the server's to
                // decide, on the row it holds: not something to guess and queue.
                if (options?.where || options?.ignoreDuplicates) {
                    throw new CorabaseClientError(
                        `Cannot upsert into "${slug}" with \`where\` or \`ignoreDuplicates\` while offline: ` +
                        "whether the stored row is kept is decided by the server, on the row it holds.",
                        { code: "OFFLINE_UPSERT_UNSUPPORTED" }
                    );
                }
                if (options?.onConflict?.length || rowId === undefined) {
                    throw new CorabaseClientError(
                        `Cannot upsert into "${slug}" while offline: the row it would replace can only be ` +
                        "found by the server. Upserting on the primary key, with the key in the row, is " +
                        "queued; upserting on a natural key is not.",
                        { code: "OFFLINE_UPSERT_UNSUPPORTED" }
                    );
                }
                const row = optimisticRow<M>(data as AnyRow, rowId);
                await this.enqueue({
                    collection: slug,
                    type: "createMany",
                    data: [row],
                    upsert: true,
                    rollback: { rows: { [String(rowId)]: this.rawLocalRow(slug, rowId) ?? null } }
                }, ticket);
                this.setLocalRow(slug, rowId, row, ticket);
                this.notifyCollection(slug);
                return row;
            },

            updateMany: async (
                updates: { id: string | number; data: Partial<M> | UpdateValues<Partial<M>> }[],
                options?: WriteOptions
            ) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                if (!Array.isArray(updates)) {
                    throw invalidBulkBody("updateMany expects an array of { id, data } entries.");
                }
                if (updates.length === 0) return [];
                // Any row in the batch with a write already queued sends the
                // whole batch to the queue. Splitting it — some rows now, some
                // later — would break the one guarantee a batch makes, that its
                // rows land together, and would reorder writes against a row
                // whose own create has not landed yet.
                const anyPending = updates.some((u) => this.hasPending(slug, u.id));
                if (this.sendsWrites() && !anyPending) {
                    try {
                        const rows = await inner.updateMany(updates, options);
                        this.connectivity.markSuccess();
                        await this.ingest(slug, rows, ticket);
                        this.notifyCollection(slug);
                        return rows;
                    } catch (error) {
                        if (!isNetworkError(error)) throw error;
                        this.connectivity.markFailure();
                    }
                }
                const rollback: Record<string, AnyRow | null> = {};
                const optimistic: M[] = [];
                for (const { id, data } of updates) {
                    const base = this.rawLocalRow(slug, id);
                    rollback[String(id)] = base ?? null;
                    optimistic.push(optimisticRow<M>({ ...(base ?? {}), ...(data as AnyRow) }, id));
                }
                await this.enqueue({
                    collection: slug,
                    type: "updateMany",
                    updates: updates.map((u) => ({ id: u.id,
data: u.data as AnyRow })),
                    rollback: { rows: rollback }
                }, ticket);
                for (const row of optimistic) this.setLocalRow(slug, row.id as string | number, row, ticket);
                this.notifyCollection(slug);
                return optimistic;
            },

            /**
             * Online only. Which rows a filter matches is the server's answer —
             * the local store holds a subset of them — so a filtered write is
             * never applied locally or queued. The rows it updated are folded
             * into the store; a filtered delete refreshes the table.
             */
            updateWhere: async (query: FilteredWriteParams<M>, data: Partial<M> | UpdateValues<Partial<M>>, options?: WriteOptions) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                this.assertOnlineForFilteredWrite(slug, "updateWhere");
                const rows = await inner.updateWhere(query, data, options);
                this.connectivity.markSuccess();
                await this.ingest(slug, rows, ticket);
                this.notifyCollection(slug);
                this.scheduleRefresh(slug);
                return rows;
            },

            deleteWhere: async (query: FilteredWriteParams<M>, options?: WriteOptions) => {
                await this.ensureCollection(slug);
                this.assertOnlineForFilteredWrite(slug, "deleteWhere");
                const deleted = await inner.deleteWhere(query, options);
                this.connectivity.markSuccess();
                this.scheduleRefresh(slug);
                return deleted;
            },

            deleteMany: async (ids: (string | number)[], options?: WriteOptions) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                if (!Array.isArray(ids)) {
                    throw invalidBulkBody("deleteMany expects an array of ids.");
                }
                if (ids.length === 0) return;
                const anyPending = ids.some((id) => this.hasPending(slug, id));
                if (this.sendsWrites() && !anyPending) {
                    try {
                        await inner.deleteMany(ids, options);
                        this.connectivity.markSuccess();
                        for (const id of ids) this.removeLocalRow(slug, id, ticket, true);
                        this.notifyCollection(slug);
                        this.scheduleRefresh(slug);
                        return;
                    } catch (error) {
                        if (!isNetworkError(error)) throw error;
                        this.connectivity.markFailure();
                    }
                }
                const rollback: Record<string, AnyRow | null> = {};
                for (const id of ids) {
                    rollback[String(id)] = this.rawLocalRow(slug, id) ?? null;
                }
                await this.enqueue({
                    collection: slug,
                    type: "deleteMany",
                    ids,
                    rollback: { rows: rollback }
                }, ticket);
                for (const id of ids) this.removeLocalRow(slug, id, ticket, false);
                this.notifyCollection(slug);
            },

            update: async (
                id: string | number,
                data: Partial<M> | UpdateValues<Partial<M>>,
                options?: WriteOptions
            ) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                // As in `create`: the key the edit is sent under is the key
                // its replay is sent under, so a replay of an edit that already
                // committed is answered from the server's record of it rather
                // than applied again over whatever was written since.
                const idempotencyKey = options?.idempotencyKey ?? createMutationId();
                let sent = false;
                let sendFailure: unknown;
                // Never overtake a write already queued for this row. The
                // reads already respect the queue; the writes did not, so an
                // edit made while the row's own create was still pending went
                // straight to a server that had never heard of the row and came
                // back 404 — the caller's edit failing on a row they could see.
                // Queuing keeps the order the app issued the writes in.
                if (this.sendsWrites() && !this.hasPending(slug, id)) {
                    try {
                        const row = await inner.update(id, data, { ...options, idempotencyKey });
                        this.connectivity.markSuccess();
                        await this.ingest(slug, [row], ticket);
                        this.notifyCollection(slug);
                        return row;
                    } catch (error) {
                        if (!isNetworkError(error)) throw error;
                        this.connectivity.markFailure();
                        sent = true;
                        sendFailure = error;
                    }
                }
                // A field operation is an expression over the *stored* value,
                // and the point of it is that the server evaluates it under the
                // row lock. Queuing it would be correct on arrival and wrong on
                // screen in the meantime: the optimistic row below can only
                // spread the marker object into the column, so a UI showing
                // `views` would render `{ $inc: 1 }` until the queue drained.
                if (hasFieldOperation(data as Record<string, unknown>)) {
                    // Sent, and no answer: it may well have been applied. "It
                    // cannot be applied, retry" would apply it twice — so the
                    // caller hears that the outcome is unknown, and gets the key
                    // under which a retry is applied at most once.
                    if (sent) {
                        throw new CorabaseApiError(
                            `The connection failed after a field operation on "${slug}" was sent, so it may ` +
                            "or may not have been applied. Retry it with the idempotencyKey in `details` " +
                            "to apply it at most once.",
                            { status: 0, code: "NETWORK_ERROR", details: { idempotencyKey }, cause: sendFailure }
                        );
                    }
                    throw new CorabaseClientError(
                        `Cannot apply a field operation to "${slug}" while offline: it is evaluated ` +
                        "against the stored value, which this device does not have a current copy of. " +
                        "Send the value itself, or retry when the connection is back.",
                        { code: "OFFLINE_FIELD_OP_UNSUPPORTED" }
                    );
                }
                const base = this.rawLocalRow(slug, id);
                // The version this edit was made against. On top of another
                // queued write it is that write's row, which has no version
                // until it replays — so none. A precondition the caller asked
                // for is always kept, `onConflict` or not.
                const ifMatch = options?.ifMatch
                    ?? (this.onConflict && !this.hasPending(slug, id) ? this.etagFor(slug, id) : undefined);
                await this.enqueue({
                    collection: slug,
                    type: "update",
                    id,
                    data: data as AnyRow,
                    ...(sent ? { sent: { idempotencyKey } } : {}),
                    ...(ifMatch ? { ifMatch } : {}),
                    rollback: { rows: { [String(id)]: base ?? null } }
                }, ticket);
                const optimistic = optimisticRow<M>({ ...(base ?? {}), ...(data as AnyRow) }, id);
                this.setLocalRow(slug, id, optimistic, ticket);
                this.notifyCollection(slug);
                return optimistic;
            },

            delete: async (id: string | number, options?: WriteOptions) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                // Keyed from the first attempt, because a delete is the write
                // a lost answer hurts most: its replay finds the row gone and
                // answers 404, which the queue takes for a refusal — rolling
                // back, and reporting as failed, a delete that succeeded.
                const idempotencyKey = options?.idempotencyKey ?? createMutationId();
                let sent = false;
                // As in `update`: a delete must not overtake this row's own
                // queued create, or it 404s and the create then lands behind
                // it, leaving the row the caller just deleted.
                if (this.sendsWrites() && !this.hasPending(slug, id)) {
                    try {
                        await inner.delete(id, { ...options, idempotencyKey });
                        this.connectivity.markSuccess();
                        this.removeLocalRow(slug, id, ticket, true);
                        this.notifyCollection(slug);
                        this.scheduleRefresh(slug);
                        return;
                    } catch (error) {
                        if (!isNetworkError(error)) throw error;
                        this.connectivity.markFailure();
                        sent = true;
                    }
                }
                await this.enqueue({
                    collection: slug,
                    type: "delete",
                    id,
                    ...(sent ? { sent: { idempotencyKey } } : {}),
                    ...(options?.ifMatch ? { ifMatch: options.ifMatch } : {}),
                    rollback: { rows: { [String(id)]: this.rawLocalRow(slug, id) ?? null } }
                }, ticket);
                this.removeLocalRow(slug, id, ticket);
                this.notifyCollection(slug);
            },

            count: async (params?: FindParams<M>): Promise<number> => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                if (this.connectivity.shouldAttempt()) {
                    try {
                        const n = await inner.count(params);
                        this.connectivity.markSuccess();
                        if (!this.isCurrent(ticket)) return n;
                        if (ticket.unverified) {
                            this.reachedUnconfirmed();
                            const cached = await this.readCache<number>(this.countKey(slug, params));
                            if (cached !== undefined) return Math.max(0, cached + this.pendingDelta(slug, params));
                            throw offlineError(`No count of "${slug}" for the last user is cached, and their session is not confirmed yet.`);
                        }
                        void this.writeCache(this.countKey(slug, params), n);
                        return Math.max(0, n + this.pendingDelta(slug, params));
                    } catch (error) {
                        if (!isNetworkError(error)) throw error;
                        this.connectivity.markFailure();
                    }
                }
                const cached = await this.readCache<number>(this.countKey(slug, params));
                if (cached !== undefined) return Math.max(0, cached + this.pendingDelta(slug, params));
                // Counting the cached rows would answer "how many rows does
                // this device hold" under the name of "how many rows are
                // there": 20 of 214 after a cold start, said with confidence.
                throw offlineError(`Offline: no cached count for "${slug}".`);
            },

            observe: (
                params: FindParams<M> | undefined,
                onResult: (result: LiveResult<M>) => void,
                onError?: (error: Error) => void,
                options?: ObserveOptions
            ) => this.observe<M>(slug, wrapped, inner, params, onResult, onError, options),

            observeById: (
                id: string | number,
                onResult: (row: M | undefined, meta: RowSnapshotMeta) => void,
                onError?: (error: Error) => void,
                options?: ObserveByIdOptions
            ) => this.observeById<M>(slug, wrapped, inner, id, onResult, onError, options),

            // The builder calls back into `wrapped.find(...)`, so fluent
            // queries go through the local database like direct calls.
            where(columnOrCondition: string | LogicalCondition, operator?: WhereFilterOp, value?: unknown) {
                const builder = new SDKQueryBuilder<M>(wrapped);
                if (typeof columnOrCondition === "object") return builder.where(columnOrCondition);
                return builder.where(
                    columnOrCondition as keyof M & string,
                    operator!,
                    value as WhereValueFor<WhereFilterOp, M[keyof M & string]>
                );
            },
            orderBy: (column, direction, nulls) => new SDKQueryBuilder<M>(wrapped).orderBy(column, direction, nulls),
            limit: (count) => new SDKQueryBuilder<M>(wrapped).limit(count),
            offset: (count) => new SDKQueryBuilder<M>(wrapped).offset(count),
            search: (searchString, options) => new SDKQueryBuilder<M>(wrapped).search(searchString, options),
            vectorSearch: (property, vector, options) => new SDKQueryBuilder<M>(wrapped).vectorSearch(property, vector, options),
            include: (...relations) => new SDKQueryBuilder<M>(wrapped).include(...relations),
            fields: (...columns) => new SDKQueryBuilder<M>(wrapped).fields(...columns),
            distinct: (enabled) => new SDKQueryBuilder<M>(wrapped).distinct(enabled),
            after: (cursor) => new SDKQueryBuilder<M>(wrapped).after(cursor),

            trash: this.wrapTrash<M>(slug, inner),

            // Straight through to the server. An aggregate is a reduction over
            // rows the cache does not necessarily hold, and answering one from
            // a subset is a number that looks exactly like the right number —
            // the same reason a vector search is not answered locally.
            aggregate: inner.aggregate,
            refresh: inner.refresh,

            // Carried over as-is when the inner client cannot listen, so the
            // wrapper does not turn "realtime is off on this client" into
            // "this method does not exist" — the two used to be the same thing.
            listen: inner.listen,
            listenById: inner.listenById,
            // The server's count, live. Not offline-aware: it is a number the
            // server keeps, and the queue's writes are not in it until they replay.
            listenCount: inner.listenCount
        };

        // Realtime stays a live server stream — everything it delivers feeds
        // the local database on its way past — but what the app is handed is
        // the local database's answer, as `observe` hands it. The raw frame
        // knows nothing of the queue: a frame landing before an offline edit
        // replayed showed the server's value over the user's own edit, while
        // `findById` beside it still returned the edit.
        //
        // The socket re-authenticates as whoever is signed in, so a frame is
        // the current user's — once it is known who that is. Before then a
        // frame is handed on as the server sent it, and kept nowhere.
        if (!isUnsupported(inner.listen)) {
            wrapped.listen = (params, onUpdate, onError) => inner.listen(
                params,
                (response) => {
                    const ticket = this.ticket();
                    if (!ticket) {
                        onUpdate(response);
                        return;
                    }
                    if (ticket.unverified) {
                        // A frame for a socket with no credentials.
                        const answer = this.localFind<M>(slug, params);
                        onUpdate({ ...response, data: answer.data, meta: answer.meta });
                        return;
                    }
                    void this.ingest(slug, response.data ?? [], ticket, isProjection(params)).then(() => {
                        if (!this.isCurrent(ticket)) return;
                        const snapshot = this.recordSnapshot(slug, params, response, ticket);
                        const answer = this.answer<M>(slug, params, snapshot);
                        this.notifyCollection(slug, false);
                        onUpdate({ ...response, data: answer.data, meta: answer.meta });
                    });
                },
                onError
            );
        }
        if (!isUnsupported(inner.listenById)) {
            wrapped.listenById = (id, onUpdate, onError, options) => inner.listenById(
                id,
                (row) => {
                    const ticket = this.ticket();
                    if (!ticket) {
                        onUpdate(row);
                        return;
                    }
                    if (ticket.unverified) {
                        onUpdate(this.localRow<M>(slug, id));
                        return;
                    }
                    if (!row) {
                        // Deleted elsewhere. `observeById` always handled this;
                        // here the row stayed in the local database and was
                        // served offline. One with a queued write is kept: the
                        // write decides, when it replays.
                        if (!this.hasPending(slug, id)) this.removeLocalRow(slug, id, ticket, true);
                        this.notifyCollection(slug, false);
                        onUpdate(row);
                        return;
                    }
                    void this.ingest(slug, [row], ticket).then(() => {
                        if (!this.isCurrent(ticket)) return;
                        this.notifyCollection(slug, false);
                        onUpdate(this.localRow<M>(slug, id) ?? row);
                    });
                },
                onError,
                options
            );
        }

        return wrapped;
    }

    /**
     * `client.data.<slug>.trash` on an offline client: every call goes to the
     * server, and none is cached or queued.
     *
     * The local database holds live rows only — a trashed row read into it
     * would show up in every live query that matches it — so it cannot answer
     * a trash read, and a restore or a purge queued offline would act on a row
     * this device has never seen. Each of them rejects with `OFFLINE` instead.
     *
     * What the server answers does reach the local database: a restored row
     * is live again and joins it, and a purged row leaves it. A row with a
     * write still queued is synced first, so a purge never overtakes the
     * queued delete it follows; if the queue cannot drain, the call is refused.
     */
    private wrapTrash<M extends AnyRow>(slug: string, inner: TableClient<M>): TrashClient<M> {
        const online = async <T>(what: string, call: () => Promise<T>): Promise<T> => {
            const message = `Offline: ${what} on the trash of "${slug}" needs the server; the trash is never cached on this device.`;
            if (!this.sendsWrites()) throw offlineError(message);
            try {
                const result = await call();
                this.connectivity.markSuccess();
                return result;
            } catch (error) {
                if (!isNetworkError(error)) throw error;
                this.connectivity.markFailure();
                throw new CorabaseApiError(message, { status: 0, code: "OFFLINE", cause: error });
            }
        };
        const settleQueued = async (what: string, ids: readonly (string | number)[]): Promise<void> => {
            if (!ids.some((id) => this.hasPending(slug, id))) return;
            await this.sync().catch(() => undefined);
            const stuck = ids.find((id) => this.hasPending(slug, id));
            if (stuck === undefined) return;
            throw new CorabaseClientError(
                `Cannot ${what} "${slug}" row ${String(stuck)} yet: a write to it is still queued, and the ` +
                "trash acts on the server's copy. Retry once `client.offline.sync()` has sent it.",
                { code: "TRASH_PENDING_WRITE", details: { id: stuck } }
            );
        };
        const restored = async (rows: M[], ticket: ScopeTicket): Promise<void> => {
            await this.ingest(slug, rows.filter((row) => row && typeof row === "object"), ticket);
            this.notifyCollection(slug);
            this.scheduleRefresh(slug);
        };
        const purged = (ids: readonly (string | number)[], ticket: ScopeTicket): void => {
            for (const id of ids) this.removeLocalRow(slug, id, ticket, true);
            this.notifyCollection(slug);
            this.scheduleRefresh(slug);
        };
        return {
            find: (params?: FindParams<M>) => online("find()", () => inner.trash.find(params)),
            count: (params?: FindParams<M>) => online("count()", () => inner.trash.count(params)),
            restore: async (id: string | number, options?: RestoreOptions<M>) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                await settleQueued("restore", [id]);
                const row = await online("restore()", () => inner.trash.restore(id, options));
                await restored(row ? [row] : [], ticket);
                return row;
            },
            restoreMany: async (ids: (string | number)[], options?: RestoreOptions<M>) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                if (!Array.isArray(ids)) throw invalidBulkBody("trash.restoreMany expects an array of ids.");
                await settleQueued("restore", ids);
                const rows = await online("restoreMany()", () => inner.trash.restoreMany(ids, options));
                await restored(rows, ticket);
                return rows;
            },
            purge: async (id: string | number, options?: WriteOptions) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                await settleQueued("purge", [id]);
                await online("purge()", () => inner.trash.purge(id, options));
                purged([id], ticket);
            },
            purgeMany: async (ids: (string | number)[], options?: WriteOptions) => {
                const ticket = this.ticket() ?? await this.nextTicket();
                await this.ensureCollection(slug);
                if (!Array.isArray(ids)) throw invalidBulkBody("trash.purgeMany expects an array of ids.");
                if (ids.length === 0) return;
                await settleQueued("purge", ids);
                await online("purgeMany()", () => inner.trash.purgeMany(ids, options));
                purged(ids, ticket);
            }
        };
    }

    // ─── Live queries ────────────────────────────────────────────────────────

    private observe<M extends AnyRow>(
        slug: string,
        wrapped: TableClient<M>,
        inner: TableClient<M>,
        params: FindParams<M> | undefined,
        onResult: (result: LiveResult<M>) => void,
        onError?: (error: Error) => void,
        options?: ObserveOptions
    ): () => void {
        let closed = false;
        let unlisten: (() => void) | undefined;

        const observer: Observer = {
            slug,
            params,
            settled: false,
            refresh: () => wrapped.find(params).catch(() => undefined),
            emit: () => {
                if (closed || !this.collections.get(slug)?.ready) return;
                const result = this.answer<M>(slug, params, this.snapshotFor(slug, params));
                // Every field the callback receives has to be in the
                // signature, or a change to one of them is deduplicated away —
                // a row settling from "saving" to saved is exactly that.
                const signature = `${result.fromCache ? "c" : "s"}${result.hasPendingWrites ? "p" : "-"}`
                    + this.signature(slug, result.data, result.meta.total);
                if (observer.settled && signature === observer.signature) return;
                observer.signature = signature;
                observer.settled = true;
                onResult(observer.error ? { ...result, error: observer.error } : result);
            }
        };
        this.observersFor(slug).add(observer);

        void (async () => {
            await this.ensureCollection(slug);
            if (closed) return;
            // Emit whatever is already local before touching the network. An
            // app that has run this query before renders instantly.
            if (this.hasLocalAnswer(this.collections.get(slug), slug, params)) observer.emit();
            try {
                await wrapped.find(params);
                observer.error = undefined;
            } catch (error) {
                observer.error = error as Error;
                if (closed) return;
                // A read that found nothing locally has nothing to emit, so the
                // failure is all the app gets.
                if (!observer.settled) {
                    onError?.(error as Error);
                    return;
                }
            }
            if (!closed) observer.emit();
        })();

        if (options?.realtime !== false && !isUnsupported(inner.listen)) {
            unlisten = inner.listen(params, (response) => {
                // Whose rows these are is not known yet — or not confirmed,
                // and the socket has no credentials. The observer reads the
                // query itself once it is.
                const ticket = this.ticket();
                if (!ticket || ticket.unverified) return;
                void this.ingest(slug, response.data ?? [], ticket, isProjection(params)).then(() => {
                    this.recordSnapshot(slug, params, response, ticket);
                    this.notifyCollection(slug, false);
                });
            }, onError);
        }

        return () => {
            closed = true;
            this.observersFor(slug).delete(observer);
            unlisten?.();
        };
    }

    private observeById<M extends AnyRow>(
        slug: string,
        wrapped: TableClient<M>,
        inner: TableClient<M>,
        id: string | number,
        onResult: (row: M | undefined, meta: RowSnapshotMeta) => void,
        onError?: (error: Error) => void,
        options?: ObserveByIdOptions
    ): () => void {
        // Both reads load the same relations, so every emission carries them.
        const read = byIdRead(options);
        let closed = false;
        let unlisten: (() => void) | undefined;
        const observer: Observer = {
            slug,
            id,
            settled: false,
            refresh: () => wrapped.findById(id, read).catch(() => undefined),
            emit: () => {
                if (closed || !this.collections.get(slug)?.ready) return;
                const row = this.localRow<M>(slug, id);
                const entry = this.collections.get(slug)?.rows.get(String(id));
                const fromCache = !this.collections.get(slug)?.freshRows.has(String(id));
                const hasPendingWrites = this.hasPending(slug, id);
                const signature = `${fromCache ? "c" : "s"}${hasPendingWrites ? "p" : "-"}|`
                    + (row === undefined ? MISSING : `${String(id)}:${entry?.rev ?? 0}`);
                if (observer.settled && signature === observer.signature) return;
                observer.signature = signature;
                observer.settled = true;
                onResult(row, { fromCache, hasPendingWrites });
            }
        };
        this.observersFor(slug).add(observer);

        void (async () => {
            await this.ensureCollection(slug);
            if (closed) return;
            if (this.localRow<M>(slug, id) !== undefined) observer.emit();
            try {
                await wrapped.findById(id, read);
            } catch (error) {
                if (closed) return;
                if (!observer.settled) {
                    onError?.(error as Error);
                    return;
                }
            }
            if (!closed) observer.emit();
        })();

        if (options?.realtime !== false && !isUnsupported(inner.listenById)) {
            unlisten = inner.listenById(id, (row) => {
                // As in `observe`: before the scope is known, the observer's
                // own read is what fills it in.
                const ticket = this.ticket();
                if (!ticket || ticket.unverified) return;
                if (!row) {
                    if (!this.hasPending(slug, id)) this.removeLocalRow(slug, id, ticket, true);
                    this.notifyCollection(slug, false);
                    return;
                }
                void this.ingest(slug, [row], ticket).then(() => this.notifyCollection(slug, false));
            }, onError, read);
        }

        return () => {
            closed = true;
            this.observersFor(slug).delete(observer);
            unlisten?.();
        };
    }

    private observersFor(slug: string): Set<Observer> {
        let set = this.observers.get(slug);
        if (!set) {
            set = new Set();
            this.observers.set(slug, set);
        }
        return set;
    }

    /** Cheap change detection: which rows, in what order, at which revision. */
    private signature(slug: string, rows: AnyRow[], total: number): string {
        const state = this.collections.get(slug);
        const parts = rows.map((row) => {
            const key = String(row.id);
            const entry = state?.rows.get(key);
            // A stored row is told apart by its revision; anything else — a
            // projection, as served or narrowed from a local row — by what it
            // holds, since nothing revises it.
            return entry?.row === row ? `${key}:${entry.rev}` : `${key}=${JSON.stringify(row)}`;
        });
        return `${total}|${parts.join(",")}`;
    }

    private notifyCollection(slug: string, broadcast = true): void {
        const set = this.observers.get(slug);
        if (set) for (const observer of [...set]) callSafely(() => observer.emit());
        if (broadcast) this.broadcast({ type: "rows", slugs: [slug] });
    }

    /** Connectivity came back (or the user changed): re-read everything live. */
    private revalidateAll(): void {
        for (const slug of this.observers.keys()) {
            this.notifyCollection(slug, false);
            this.scheduleRefresh(slug);
        }
    }

    // ─── Reading the local database ──────────────────────────────────────────

    private collectionState(slug: string): CollectionState {
        let state = this.collections.get(slug);
        if (!state) {
            state = {
                rows: new Map(),
                snapshots: new Map(),
                fresh: new Set(),
                freshRows: new Set(),
                absent: new Set(),
                ready: false
            };
            this.collections.set(slug, state);
        }
        return state;
    }

    private ensureCollection(slug: string): Promise<CollectionState> {
        // Whose rows to load is not known yet.
        if (this.scopeHold) return this.scopeKnown().then(() => this.ensureCollection(slug));
        const state = this.collectionState(slug);
        if (!state.loaded) {
            const scope = this.scope;
            state.loaded = (async () => {
                await this.ensureQueueLoaded();
                const [rows, snapshots, absent] = await Promise.all([
                    this.store.listCacheEntries(`${scope}|row|${slug}|`).catch(() => []),
                    this.store.listCacheEntries(`${scope}|q|${slug}|`).catch(() => []),
                    this.store.listCache(`${scope}|abs|${slug}|`).catch(() => [])
                ]);
                // A scope switch mid-load must not graft the previous user's
                // rows onto the new one.
                if (this.scope !== scope || this.collections.get(slug) !== state) return;
                for (const entry of rows) {
                    const row = entry.value as AnyRow | undefined;
                    if (!row || row.id === undefined || row.id === null) continue;
                    state.rows.set(String(row.id), {
                        row: hydrateRow(row),
                        cachedAt: entry.cachedAt,
                        rev: ++this.revCounter
                    });
                }
                for (const entry of snapshots) {
                    const key = entry.key.slice(`${scope}|q|${slug}|`.length);
                    if (entry.value) state.snapshots.set(key, readSnapshot(entry.value));
                }
                for (const entry of absent) {
                    state.absent.add(entry.key.slice(`${scope}|abs|${slug}|`.length));
                }
            })().catch(() => undefined).finally(() => { state.ready = true; });
        }
        return state.loaded.then(() => state);
    }

    private snapshotFor(slug: string, params?: FindParams): QuerySnapshot | undefined {
        return this.collections.get(slug)?.snapshots.get(buildQueryString(params));
    }

    private hasLocalAnswer(state: CollectionState | undefined, slug: string, params?: FindParams): boolean {
        if (!state) return false;
        return state.snapshots.has(buildQueryString(params)) || state.rows.size > 0;
    }

    /**
     * Answer a query from the local database.
     *
     * With a snapshot, the server's own page — its ids, order and total — is
     * the skeleton, and the local rows fill it in: rows deleted locally drop
     * out, rows edited locally show the edit, and rows *created* locally join
     * the first page if they match. Without one, the query is evaluated
     * outright over every cached row, which is the best that can be done for a
     * query the server has never answered here.
     */
    private answer<M extends AnyRow>(
        slug: string,
        params: FindParams | undefined,
        snapshot: QuerySnapshot | undefined
    ): LiveResult<M> {
        const state = this.collections.get(slug);
        const exact = isExactlyEvaluable(params);
        const fromCache = !state?.fresh.has(buildQueryString(params));
        if (!state) {
            return {
                data: [],
                meta: { ...resolvePagination(params), total: 0, hasMore: false },
                fromCache: true,
                hasPendingWrites: false,
                partial: true
            };
        }

        if (!snapshot) {
            const local = runLocalQuery<M>([...state.rows.values()].map((e) => e.row) as M[], params);
            return {
                ...local,
                fromCache,
                hasPendingWrites: local.data.some((row) => this.hasPending(slug, row.id as string | number)),
                partial: true
            };
        }
        if (snapshot.rows) return this.projectedAnswer<M>(slug, params, snapshot, snapshot.rows, fromCache);

        const rows: M[] = [];
        const seen = new Set<string>();
        /** Rows the server counted that we know are no longer in the result. */
        let removed = 0;
        for (const id of snapshot.ids) {
            const key = String(id);
            const entry = state.rows.get(key);
            if (!entry) {
                // Gone for a reason (deleted here, or confirmed gone by the
                // server) versus merely evicted to stay under the cache cap:
                // only the former should move the total the server gave us.
                if (state.absent.has(key) || this.hasPending(slug, key)) removed++;
                continue;
            }
            // A local edit that moves a row out of its own filter should take
            // it off the list, exactly as a refetch would.
            if (exact && this.hasPending(slug, key) && !matchesParams(entry.row, params)) {
                removed++;
                continue;
            }
            rows.push(entry.row as M);
            seen.add(key);
        }

        // Rows the server has never seen belong on the first page of a
        // matching query. Injecting them into *every* page would show the same
        // new row once per page.
        let added = 0;
        const offset = snapshot.offset ?? 0;
        if (exact && offset === 0) {
            for (const [key, entry] of state.rows) {
                if (seen.has(key) || !this.hasPending(slug, key)) continue;
                if (!this.isLocallyCreated(slug, key) && !this.movedIntoFilter(slug, key, params)) continue;
                if (!matchesParams(entry.row, params)) continue;
                rows.push(entry.row as M);
                added++;
            }
        }

        // Order is part of the query, not a detail of how the rows were
        // obtained. This used to sort only when a locally-created row had been
        // injected — every other read handed back cache order, which is
        // insertion order, and a caller that asked for `orderBy` got whatever
        // the store happened to hold. In the admin that is the table's
        // `sort` being silently ignored on every list backed by this overlay:
        // the query carries it, the server honours it, and the answer served
        // from here did not.
        //
        // …but only when the local sort would land where the server's did.
        // `snapshot.ids` already arrived in the server's order, so re-sorting a
        // text column with `Intl.Collator` *replaces* a correct order with a
        // possibly different one — under the C collation Postgres puts
        // `Banana` before `apple` and the collator does not. When the column
        // cannot be ordered locally the snapshot's order is the better answer,
        // and the result says so rather than presenting it as the sorted page
        // that was asked for.
        const orderIsLocal = isLocallySortable(rows, params?.orderBy);
        const sorted = Boolean(params?.orderBy && orderIsLocal);
        if (sorted) sortRows(rows, params!.orderBy!);

        const total = Math.max(rows.length, snapshot.total - removed + added);
        const page = fitToLimit(rows, snapshot.limit, added, sorted);
        return {
            data: page,
            meta: {
                total,
                limit: snapshot.limit,
                offset,
                hasMore: snapshot.hasMore || page.length < rows.length
            },
            fromCache,
            hasPendingWrites: rows.some((row) => this.hasPending(slug, row.id as string | number)),
            // Not the page that was asked for if either the membership
            // decision or the order could not be reproduced here.
            partial: !exact || !orderIsLocal
        };
    }

    /**
     * Answer a projected query (`fields`, `distinct`) from the server's own
     * answer to it.
     *
     * The server's rows are the answer. The local database contributes only
     * what it knows better: a row with unsynced writes shows them, narrowed to
     * the columns the server sent, or drops out if it was deleted here or
     * edited out of a filter this side can evaluate; and rows created here
     * join the first page when there is somewhere to put them. A distinct
     * query, or an order on a column the projection does not carry, leaves
     * them out, and the result says it is partial.
     */
    private projectedAnswer<M extends AnyRow>(
        slug: string,
        params: FindParams | undefined,
        snapshot: QuerySnapshot,
        served: AnyRow[],
        fromCache: boolean
    ): LiveResult<M> {
        const state = this.collectionState(slug);
        const exact = isExactlyEvaluable(params);
        const rows: AnyRow[] = [];
        const seen = new Set<string>();
        let removed = 0;
        for (const row of served) {
            const key = row.id === undefined || row.id === null ? undefined : String(row.id);
            if (key !== undefined) seen.add(key);
            if (key === undefined || !this.hasPending(slug, key)) {
                rows.push(row);
                continue;
            }
            const local = state.rows.get(key)?.row;
            if (!local || (exact && !matchesParams(local, params))) {
                removed++;
                continue;
            }
            rows.push(pick(local, Object.keys(row)));
        }

        let added = 0;
        let unplaced = false;
        const offset = snapshot.offset ?? 0;
        if (exact && offset === 0) {
            const shape = served.length > 0 ? Object.keys(served[0]) : ["id", ...(params?.fields ?? [])];
            const placeable = !params?.distinct
                && (normalizeOrderBy(params?.orderBy) ?? []).every(([field]) => shape.includes(field));
            for (const [key, entry] of state.rows) {
                if (seen.has(key) || !this.hasPending(slug, key)) continue;
                if (!this.isLocallyCreated(slug, key) && !this.movedIntoFilter(slug, key, params)) continue;
                if (!matchesParams(entry.row, params)) continue;
                if (!placeable) {
                    unplaced = true;
                    continue;
                }
                rows.push(pick(entry.row, shape));
                added++;
            }
        }
        const orderIsLocal = added === 0 || isLocallySortable(rows, params?.orderBy);
        const sorted = Boolean(added > 0 && params?.orderBy && orderIsLocal);
        if (sorted) sortRows(rows, params!.orderBy!);
        const page = fitToLimit(rows, snapshot.limit, added, sorted);

        return {
            data: page as M[],
            meta: {
                total: Math.max(rows.length, snapshot.total - removed + added),
                limit: snapshot.limit,
                offset,
                hasMore: snapshot.hasMore || page.length < rows.length
            },
            fromCache,
            hasPendingWrites: rows.some((row) => row.id !== undefined && row.id !== null
                && this.hasPending(slug, row.id as string | number)),
            partial: !exact || !orderIsLocal || unplaced
        };
    }

    private localFind<M extends AnyRow>(slug: string, params?: FindParams): LiveResult<M> {
        const state = this.collections.get(slug);
        const snapshot = this.snapshotFor(slug, params);
        // However recent it looks, this answer did not come from the server.
        state?.fresh.delete(buildQueryString(params));
        if (!snapshot && (!state || state.rows.size === 0)) {
            throw offlineError(`Offline: no cached data for "${slug}".`);
        }
        const answer = this.answer<M>(slug, params, snapshot);
        return snapshot ? answer : { ...answer, partial: true };
    }

    /**
     * A temporary id of the type this table's ids actually have.
     *
     * There is no schema here to read it off — the generated `Database` types
     * are erased at compile time, and the whole point of this path is that the
     * server is unreachable. So it is read off the rows the local database
     * already holds: a table whose cached ids are numbers gets a negative
     * number, and everything else gets a UUID.
     *
     * A table with nothing cached falls back to a UUID, which is the same
     * guess as before — but that is a first write on a device that has never
     * read the table, which is also the case where nothing local can tell
     * the difference. Reading one row first is enough to fix it.
     */
    private mintOfflineId(slug: string): string | number {
        for (const entry of this.collections.get(slug)?.rows.values() ?? []) {
            const id = (entry.row as AnyRow).id;
            if (typeof id === "number") return generateOfflineNumericId();
            if (typeof id === "string") break;
        }
        return generateOfflineStringId();
    }

    /**
     * Keep the version a server row came with, or forget the one held when it
     * came with none: a row from a list carries no version, and may be newer
     * than the one held. Only with `onConflict`, the one reader of it.
     */
    private noteETag(state: CollectionState, key: string, row: AnyRow): void {
        if (!this.onConflict) return;
        const etag = etagOf(row);
        if (etag) (state.etags ??= new Map()).set(key, etag);
        else state.etags?.delete(key);
    }

    private etagFor(slug: string, id: string | number): string | undefined {
        return this.collections.get(slug)?.etags?.get(String(id));
    }

    private rawLocalRow(slug: string, id: string | number): AnyRow | undefined {
        const entry = this.collections.get(slug)?.rows.get(String(id));
        return entry ? { ...entry.row } : undefined;
    }

    private localRow<M extends AnyRow>(slug: string, id: string | number): M | undefined {
        return this.collections.get(slug)?.rows.get(String(id))?.row as M | undefined;
    }

    // ─── Writing the local database ──────────────────────────────────────────

    private setLocalRow(slug: string, id: string | number, row: AnyRow, ticket: ScopeTicket): void {
        if (!this.isCurrent(ticket)) return;
        const state = this.collectionState(slug);
        const key = String(id);
        const cachedAt = Date.now();
        state.rows.set(key, { row: { ...row }, cachedAt, rev: ++this.revCounter });
        state.freshRows.delete(key);
        this.forgetTombstone(slug, key);
        void this.writeCache(this.rowKey(slug, key), dehydrateRow(row), cachedAt);
        this.evictRows(slug);
    }

    /**
     * Drop a row and, when the server is the one saying it is gone, remember
     * that. "I looked it up and it does not exist" is real knowledge: without
     * it, opening a deleted row while offline would report a missing local
     * database instead of a missing row.
     */
    private removeLocalRow(slug: string, id: string | number, ticket: ScopeTicket, known = false): void {
        if (!this.isCurrent(ticket)) return;
        // "The server says it is gone" is not something a request with no
        // credentials can say.
        if (known && ticket.unverified) return;
        const state = this.collectionState(slug);
        const key = String(id);
        const existed = state.rows.delete(key);
        state.etags?.delete(key);
        if (known) {
            state.absent.add(key);
            state.freshRows.add(key);
            void this.writeCache(this.absentKey(slug, key), true);
            this.capTombstones(slug);
        } else {
            state.freshRows.delete(key);
        }
        if (existed) void this.deleteCache([this.rowKey(slug, key)]);
    }

    private forgetTombstone(slug: string, key: string): void {
        const state = this.collectionState(slug);
        if (!state.absent.delete(key)) return;
        void this.deleteCache([this.absentKey(slug, key)]);
    }

    /**
     * Merge server rows into the local database. A row with unsynced local
     * writes keeps them: the server's copy is the base the queued mutations
     * are re-applied to, not a replacement for what the user did.
     *
     * Rows that came back unchanged keep their identity and revision, so a
     * refetch that changed nothing does not re-render every live query that
     * touches them — or rewrite them all to disk.
     *
     * A `projection` (see {@link isProjection}) only refreshes the columns it
     * carries on rows already held, and never creates one. It is not a row:
     * stored as one, it replaced the full row every other query reads and
     * wrote the narrowed copy to disk, so a list lost its columns because a
     * dropdown elsewhere asked for titles.
     */
    private async ingest(slug: string, rows: AnyRow[], ticket: ScopeTicket, projection = false): Promise<void> {
        if (rows.length === 0 || !this.isCurrent(ticket) || ticket.unverified) return;
        const state = await this.ensureCollection(slug);
        if (!this.isCurrent(ticket)) return;
        const cachedAt = Date.now();
        const writes: { key: string; entry: { value: unknown; cachedAt: number } }[] = [];
        const deletes: string[] = [];
        for (const raw of rows) {
            if (!raw || raw.id === undefined || raw.id === null) continue;
            const key = String(raw.id);
            this.noteETag(state, key, raw);
            const existing = state.rows.get(key);
            if (projection && !existing) continue;
            const base = projection && existing ? { ...existing.row, ...raw } : { ...raw };
            const merged = this.hasPending(slug, key)
                ? this.applyPendingToRow(slug, key, base)
                : base;
            if (merged === undefined) {
                // A queued delete says this row is gone; do not resurrect it.
                state.rows.delete(key);
                deletes.push(this.rowKey(slug, key));
                continue;
            }
            this.forgetTombstone(slug, key);
            // Only a whole row is the server's word on the row.
            if (!projection) state.freshRows.add(key);
            if (existing && JSON.stringify(existing.row) === JSON.stringify(merged)) {
                existing.cachedAt = cachedAt;
                continue;
            }
            state.rows.set(key, { row: merged, cachedAt, rev: ++this.revCounter });
            writes.push({ key: this.rowKey(slug, key), entry: { value: dehydrateRow(merged), cachedAt } });
        }
        if (writes.length > 0) void this.store.setCacheMany(writes).catch(() => undefined);
        if (deletes.length > 0) void this.deleteCache(deletes);
        this.evictRows(slug);
    }

    /**
     * Fold the queued mutations for one row over a base, newest last.
     * `afterMutationId` skips everything up to and including that mutation,
     * which is how a just-replayed write avoids being applied on top of the
     * server's response to it.
     */
    private applyPendingToRow(
        slug: string,
        idKey: string,
        base: AnyRow | undefined,
        afterMutationId?: string
    ): AnyRow | undefined {
        let row = base;
        let skipping = afterMutationId !== undefined;
        for (const op of this.queue) {
            if (skipping) {
                if (op.mutationId === afterMutationId) skipping = false;
                continue;
            }
            if (op.collection !== slug) continue;
            if (op.type === "createMany") {
                const match = (op.data as AnyRow[] | undefined)?.find((r) => String(r.id) === idKey);
                if (match) row = { ...match };
                continue;
            }
            // The bulk verbs name their rows in a list rather than in `id`,
            // and were skipped here — so a server row arriving before the
            // replay (a realtime frame, a refetch) put back what an offline
            // bulk edit had changed, and a row deleted in bulk.
            if (op.type === "updateMany") {
                const update = op.updates?.find((u) => String(u.id) === idKey);
                if (update) row = { ...(row ?? {}), ...update.data, id: update.id };
                continue;
            }
            if (op.type === "deleteMany") {
                if (op.ids?.some((id) => String(id) === idKey)) row = undefined;
                continue;
            }
            if (op.id === undefined || String(op.id) !== idKey) continue;
            if (op.type === "create") row = { ...(op.data as AnyRow) };
            else if (op.type === "update") row = { ...(row ?? {}), ...(op.data as AnyRow), id: op.id };
            else if (op.type === "delete") row = undefined;
        }
        return row;
    }

    private recordSnapshot(
        slug: string,
        params: FindParams | undefined,
        result: FindResult<AnyRow>,
        ticket: ScopeTicket
    ): QuerySnapshot {
        const window = resolvePagination(params);
        const meta = result.meta ?? { total: result.data?.length ?? 0, ...window, hasMore: false };
        const snapshot: QuerySnapshot = {
            ids: (result.data ?? []).map((row) => row.id as string | number).filter((id) => id !== undefined),
            total: meta.total ?? result.data?.length ?? 0,
            limit: meta.limit ?? window.limit,
            offset: meta.offset ?? window.offset,
            hasMore: meta.hasMore ?? false,
            ...(isProjection(params) ? { rows: (result.data ?? []).map((row) => ({ ...row })) } : {})
        };
        if (!this.isCurrent(ticket) || ticket.unverified) return snapshot;
        const state = this.collectionState(slug);
        const key = buildQueryString(params);
        state.snapshots.set(key, snapshot);
        state.fresh.add(key);
        void this.writeCache(
            `${this.scope}|q|${slug}|${key}`,
            snapshot.rows ? { ...snapshot, rows: snapshot.rows.map((row) => dehydrateRow(row)) } : snapshot
        );
        this.evictSnapshots(slug);
        return snapshot;
    }

    /**
     * A write changed which rows belong in a list, and only the server can say
     * how — a row it generated is in no cached page, and the totals moved.
     * Re-run every live query on the table; queries nobody is watching
     * are corrected by their next `find`.
     *
     * Coalesced per microtask so a burst of writes costs one round trip, and
     * skipped entirely while offline, where the local database is already the
     * best answer available.
     */
    private scheduleRefresh(slug: string): void {
        if (this.refreshPending.has(slug)) return;
        const observers = this.observers.get(slug);
        if (!observers || observers.size === 0) return;
        this.refreshPending.add(slug);
        void Promise.resolve().then(() => {
            this.refreshPending.delete(slug);
            if (this.disposed || !this.connectivity.shouldAttempt()) return;
            for (const observer of [...(this.observers.get(slug) ?? [])]) void observer.refresh();
        });
    }

    private evictRows(slug: string): void {
        const state = this.collections.get(slug);
        if (!state || state.rows.size <= this.maxCachedRows) return;
        const evictable = [...state.rows.entries()]
            .filter(([key]) => !this.hasPending(slug, key))
            .sort((a, b) => a[1].cachedAt - b[1].cachedAt);
        const excess = state.rows.size - this.maxCachedRows;
        const doomed = evictable.slice(0, excess);
        for (const [key] of doomed) {
            state.rows.delete(key);
            state.etags?.delete(key);
        }
        if (doomed.length > 0) void this.deleteCache(doomed.map(([key]) => this.rowKey(slug, key)));
    }

    /**
     * Tombstones are tiny but unbounded — every row the app ever asked for and
     * did not find leaves one. Capped against the row budget, oldest first,
     * whenever one is added: the cap used to sit behind the row cache's own
     * early return, so it only applied once the rows were over theirs, and
     * looking up missing ids grew the set without limit.
     */
    private capTombstones(slug: string): void {
        const state = this.collections.get(slug);
        if (!state || state.absent.size <= this.maxCachedRows) return;
        const stale = [...state.absent].slice(0, state.absent.size - this.maxCachedRows);
        for (const key of stale) state.absent.delete(key);
        void this.deleteCache(stale.map((key) => this.absentKey(slug, key)));
    }

    private evictSnapshots(slug: string): void {
        const state = this.collections.get(slug);
        if (!state || state.snapshots.size <= this.maxCachedQueries) return;
        // Insertion order is recency order for a Map that re-sets on write.
        const excess = state.snapshots.size - this.maxCachedQueries;
        const doomed = [...state.snapshots.keys()].slice(0, excess);
        for (const key of doomed) {
            state.snapshots.delete(key);
            state.fresh.delete(key);
        }
        void this.deleteCache(doomed.map((key) => `${this.scope}|q|${slug}|${key}`));
    }

    // ─── Queue ───────────────────────────────────────────────────────────────

    private ensureQueueLoaded(): Promise<void> {
        if (this.scopeHold) return this.scopeKnown().then(() => this.ensureQueueLoaded());
        if (!this.queueLoad) {
            const scope = this.scope;
            this.queueLoad = this.readQueue(`${scope}|`).then((queue) => {
                // A scope switch during the load must not graft the old
                // user's queue onto the new one.
                if (this.scope !== scope) return;
                this.queue = queue;
                this.patchStatus({ pending: queue.length });
                this.notifyQueue();
            }).catch(() => undefined);
        }
        return this.queueLoad;
    }

    private enqueue(mutation: Omit<PendingMutation, "mutationId" | "queuedAt">, ticket: ScopeTicket): Promise<void> {
        const result = this.enqueueChain.then(async () => {
            await this.ensureQueueLoaded();

            // Made by a user who has since signed out. It is still their
            // write, so it is kept under their scope — it replays when they
            // are back — but it must not join the queue that now replays
            // under someone else's credentials.
            if (!this.isCurrent(ticket)) {
                const orphan: PendingMutation = {
                    ...mutation,
                    mutationId: createMutationId(),
                    queuedAt: Date.now(),
                    schemaVersion: QUEUE_SCHEMA_VERSION
                };
                await this.persistMutation(`${ticket.scope}|${orphan.mutationId}`, orphan);
                return;
            }

            // Tail coalescing: repeated edits to the most recently written row
            // (typing in a form) collapse into the queued op instead of
            // growing the queue. Only the queue *tail* may absorb an update —
            // merging into an earlier op would move this write across ops
            // queued after it, silently reordering what the app did.
            if (mutation.type === "update") {
                const tail = this.queue[this.queue.length - 1];
                if (tail
                    && !this.inFlight.has(tail.mutationId)
                    // Not into a create already sent: if that one committed,
                    // its replay is answered from the server's record of the
                    // first request, which an edit merged in here predates —
                    // so the edit stays a write of its own.
                    && tail.sent === undefined
                    // Nor into an entry a newer version wrote: this one cannot
                    // vouch for what it would be merging into.
                    && (tail.schemaVersion ?? 1) <= QUEUE_SCHEMA_VERSION
                    && tail.collection === mutation.collection
                    && (tail.type === "create" || tail.type === "update")
                    && tail.id === mutation.id
                    // Nor an edit with a precondition of its own the tail does
                    // not share: merged, it would be sent with the tail's.
                    && (mutation.ifMatch === undefined || mutation.ifMatch === tail.ifMatch)) {
                    // The id must survive the merge: a queued create carries
                    // the client-generated id inside its data. The rollback
                    // stays the tail's — the state before the *first* of the
                    // merged writes, which is what undoing them all restores.
                    //
                    // An update also remembers the edits it is made of, so a
                    // refusal of one of them is not a refusal of all (see
                    // `splitCoalesced`).
                    if (tail.type === "update") {
                        tail.parts = [...(tail.parts ?? [{ ...(tail.data as AnyRow) }]), { ...(mutation.data as AnyRow) }];
                    }
                    tail.data = { ...(tail.data as AnyRow), ...(mutation.data as AnyRow), id: tail.id };
                    await this.persistMutation(this.queueKey(tail), tail);
                    return;
                }
            }

            // Cancel-out: deleting a row whose create is still queued — and
            // whose id the SDK generated, so the server cannot already have a
            // row under it — means the server never saw the row. Remove every
            // queued op for it and queue nothing. Creates with caller-supplied
            // ids do NOT cancel (the id may name an existing server row, which
            // the delete must still remove), and neither do rows queued inside
            // a createMany (the bulk op replays first, then the delete).
            if (mutation.type === "delete") {
                // An in-flight create disqualifies the shortcut entirely: the
                // server is being told about the row as we speak, so "it never
                // saw it" is false and the delete has to replay after it.
                // A create already sent once disqualifies it the same way: it
                // may have reached the server before the connection failed.
                const hasPendingCreate = this.queue.some((m) =>
                    m.collection === mutation.collection && m.type === "create"
                    && m.id === mutation.id && m.generatedId === true
                    && m.sent === undefined
                    && !this.inFlight.has(m.mutationId));
                if (hasPendingCreate) {
                    const doomed = this.queue.filter((m) =>
                        m.collection === mutation.collection
                        && m.id === mutation.id
                        && (m.type === "create" || m.type === "update")
                        && !this.inFlight.has(m.mutationId));
                    for (const op of doomed) await this.store.dequeue(this.queueKey(op));
                    this.queue = this.queue.filter((m) => !doomed.includes(m));
                    this.afterQueueChange();
                    return;
                }
            }

            const full: PendingMutation = {
                ...mutation,
                mutationId: createMutationId(),
                queuedAt: Date.now(),
                schemaVersion: QUEUE_SCHEMA_VERSION
            };
            await this.persistMutation(this.queueKey(full), full);
            this.queue.push(full);
            this.queueChangedInPlace();
            this.afterQueueChange();
            this.requestPersistence();
        });
        // The chain must survive a failed enqueue, or every later write dies
        // on the same stale rejection.
        this.enqueueChain = result.catch(() => undefined);
        return result;
    }

    /**
     * Ask the browser to keep the offline database, once, when there is first
     * something in it worth keeping. Without it IndexedDB is best-effort
     * storage, evicted under pressure (and by Safari after seven days without
     * a visit) with the unsent writes in it.
     */
    private requestPersistence(): void {
        if (this.persistenceRequested || !(this.store instanceof IndexedDBOfflineStore)) return;
        this.persistenceRequested = true;
        const storage = (globalThis as { navigator?: { storage?: { persist?: () => Promise<boolean> } } }).navigator?.storage;
        if (typeof storage?.persist !== "function") return;
        storage.persist().then((persisted) => this.patchStatus({ persisted }), () => undefined);
    }

    /** The queue's row ids for one table — see {@link pendingIndex}. */
    private pendingIds(slug: string): PendingIds | undefined {
        if (!this.pendingIndex) {
            const index = new Map<string, PendingIds>();
            const note = (entry: PendingIds, key: string, op: PendingMutation) => {
                entry.writes.add(key);
                if (!entry.first.has(key)) entry.first.set(key, op);
            };
            for (const op of this.queue) {
                let entry = index.get(op.collection);
                if (!entry) index.set(op.collection, entry = { writes: new Set(), creates: new Set(), first: new Map() });
                if (op.type === "createMany") {
                    for (const row of (op.data as AnyRow[] | undefined) ?? []) {
                        note(entry, String(row.id), op);
                        entry.creates.add(String(row.id));
                    }
                } else if (op.type === "updateMany") {
                    for (const update of op.updates ?? []) note(entry, String(update.id), op);
                } else if (op.type === "deleteMany") {
                    for (const id of op.ids ?? []) note(entry, String(id), op);
                } else if (op.id !== undefined) {
                    note(entry, String(op.id), op);
                    if (op.type === "create") entry.creates.add(String(op.id));
                }
            }
            this.pendingIndex = index;
        }
        return this.pendingIndex.get(slug);
    }

    /**
     * Did the queued writes to this row bring it into the query's filter? The
     * row as it was before the first of them is that write's rollback; one
     * that did not match then is in no server page of the query, so only
     * this side can put it on screen.
     */
    private movedIntoFilter(slug: string, idKey: string, params: FindParams | undefined): boolean {
        const before = this.pendingIds(slug)?.first.get(idKey)?.rollback?.rows?.[idKey];
        return before !== undefined && before !== null && !matchesParams(before, params);
    }

    /** The queue's entries were changed without replacing the array. */
    private queueChangedInPlace(): void {
        this.pendingIndex = undefined;
    }

    private hasPending(slug: string, id: string | number): boolean {
        return this.pendingIds(slug)?.writes.has(String(id)) ?? false;
    }

    /** Does this table have any write the server has not seen? */
    private hasPendingIn(slug: string): boolean {
        return (this.pendingIds(slug)?.writes.size ?? 0) > 0;
    }

    /** Is this row one the server has never been told about? */
    private isLocallyCreated(slug: string, idKey: string): boolean {
        return this.pendingIds(slug)?.creates.has(idKey) ?? false;
    }

    /** How many rows the queue adds to (or removes from) a server-side count. */
    private pendingDelta(slug: string, params?: FindParams): number {
        if (!isExactlyEvaluable(params)) return 0;
        // Each write moves the count by whether its row matched before it
        // and after it. "Before" is the row the write's rollback keeps; a row
        // that was not cached when it was written is unknown, and moves
        // nothing rather than a guess.
        const counts = (row: AnyRow | null | undefined) => (row && matchesParams(row, params) ? 1 : 0);
        const before = (op: PendingMutation, id: string | number | undefined) =>
            id === undefined ? undefined : op.rollback?.rows?.[String(id)];
        let delta = 0;
        for (const op of this.queue) {
            if (op.collection !== slug) continue;
            if (op.type === "create" || op.type === "createMany") {
                const rows = op.type === "create" ? [op.data as AnyRow] : (op.data as AnyRow[] | undefined) ?? [];
                // A create over a row this device already held (a
                // caller-supplied id) replaces it rather than adding one.
                for (const row of rows) delta += counts(row) - counts(before(op, row?.id as string | number | undefined));
            } else if (op.type === "update") {
                const was = before(op, op.id);
                if (was) delta += counts({ ...was, ...(op.data as AnyRow) }) - counts(was);
            } else if (op.type === "updateMany") {
                for (const update of op.updates ?? []) {
                    const was = before(op, update.id);
                    if (was) delta += counts({ ...was, ...update.data }) - counts(was);
                }
            } else if (op.type === "delete") {
                delta -= counts(before(op, op.id));
            } else if (op.type === "deleteMany") {
                for (const id of op.ids ?? []) delta -= counts(before(op, id));
            }
        }
        return delta;
    }

    // ─── Replay ──────────────────────────────────────────────────────────────

    sync(): Promise<{ flushed: number; remaining: number }> {
        if (this.flushPromise) return this.flushPromise;
        // The lock is per user, so it is taken once the user is known.
        const run = () => this.withLock(() => this.flush());
        this.flushPromise = (this.scopeHold ? this.scopeKnown().then(run) : run())
            .finally(() => { this.flushPromise = undefined; });
        return this.flushPromise;
    }

    private async flush(): Promise<{ flushed: number; remaining: number }> {
        const ticket = this.ticket() ?? await this.nextTicket();
        await this.ensureQueueLoaded();
        // Another tab may have queued or drained work since we last looked.
        await this.reloadQueue();
        if (this.queue.length === 0) return { flushed: 0, remaining: 0 };
        // A user taken without a session: nobody's credentials are theirs to
        // replay under yet. See `keepLastUser`.
        if (this.unverified) return { flushed: 0, remaining: this.queue.length };
        // No `shouldAttempt` guard: every caller of `sync` — the app, the
        // retry timer, an `online` event, a sign-in — is asking for a real
        // attempt, and its outcome is what reopens the connection.

        this.patchStatus({ syncing: true });
        const touched = new Set<string>();
        const queuedAtStart = this.queue.length;
        let flushed = 0;
        // Creates a folded replay was refused or deferred for: from then on,
        // in this drain, they go one at a time — see `replayBatchSize`.
        const unbatched = new Set<string>();
        try {
            // Stops at a change of user: the queue in memory is theirs now.
            while (this.queue.length > 0 && !this.disposed && this.isCurrent(ticket)) {
                const op = this.queue[0];
                // Written by a newer version of the SDK, in a layout this one
                // may misread. It waits — with everything behind it, which may
                // depend on it — for a client that can replay it.
                if ((op.schemaVersion ?? 1) > QUEUE_SCHEMA_VERSION) {
                    this.patchStatus({
                        lastError: `A queued write was saved by a newer version of the SDK (layout ${String(op.schemaVersion)}); ` +
                            "it is kept, and replays once this page runs that version."
                    });
                    break;
                }
                touched.add(op.collection);
                const run = this.foldableRun(unbatched);
                if (run.length > 1) {
                    const outcome = await this.replayRun(run, ticket);
                    if (outcome === "offline") break;
                    if (outcome === "unbatch") {
                        for (const member of run) unbatched.add(member.mutationId);
                        continue;
                    }
                    flushed += run.length;
                    continue;
                }
                // Held across `drop` as well as `replay`: between the ACK and
                // the dequeue the op is still in `queue`, still the tail, and
                // still about to be removed — coalescing into it there loses
                // the write exactly as coalescing during the request does.
                this.inFlight.add(op.mutationId);
                try {
                    try {
                        await this.replay(op, ticket);
                    } catch (error) {
                        if (isNetworkError(error)) {
                            // Still offline — keep the op and everything behind it.
                            this.connectivity.markFailure();
                            break;
                        }
                        // The row moved on since the edit was made. Not a
                        // failure of the write: the app decides.
                        // Without `onConflict` the precondition was the
                        // caller's own, and its refusal is reported like any
                        // other: "overwrite" would undo what they asked for.
                        if ((op.type === "update" || op.type === "delete") && op.ifMatch && this.onConflict
                            && isPreconditionFailed(error)) {
                            this.connectivity.markSuccess();
                            await this.resolveConflict(op, error, ticket);
                            continue;
                        }
                        op.attempts = (op.attempts ?? 0) + 1;
                        op.lastError = (error as Error)?.message ?? String(error);
                        // A key the server is still holding gets a longer
                        // budget than a busy server does. The claim outlives
                        // the request that took it — the process was killed
                        // between the write and its answer — so it is refused
                        // until the claim's lease runs out, which is longer
                        // than the default five retries reach. Giving up on
                        // that schedule rolls back precisely the write the key
                        // exists to save.
                        const limit = isIdempotencyInProgressError(error)
                            ? Math.max(this.maxRetries, IN_PROGRESS_MIN_RETRIES)
                            : this.maxRetries;
                        if (isRetryableError(error) && op.attempts < limit) {
                            // The server is busy, not unhappy. Keep the op — and
                            // its place in line, since later writes may depend on
                            // it — and come back after a backoff.
                            await this.persistMutation(`${ticket.scope}|${op.mutationId}`, op).catch(() => undefined);
                            this.connectivity.deferRetry();
                            this.patchStatus({ lastError: op.lastError });
                            break;
                        }
                        // A delete of a row that is already gone did what it
                        // was for. Rolling it back put a row the server no
                        // longer has back on screen, and reported the opposite
                        // of what happened.
                        if (op.type === "delete" && isNotFoundError(error)) {
                            this.connectivity.markSuccess();
                            this.removeLocalRow(op.collection, op.id!, ticket, true);
                            await this.drop(op, ticket);
                            flushed++;
                            continue;
                        }
                        // Several edits merged into one request, refused as a
                        // whole: maybe over just one of them. Split it back,
                        // and let each edit stand or fall on its own.
                        if (isFieldRefusal(error) && (op.parts?.length ?? 0) > 1) {
                            await this.splitCoalesced(op, ticket);
                            continue;
                        }
                        await this.rejectMutation(op, error as Error, ticket);
                        continue;
                    }
                    this.connectivity.markSuccess();
                    // Acknowledged, so it leaves the queue of the user who
                    // made it — even if that is no longer the signed-in one.
                    await this.drop(op, ticket);
                    flushed++;
                } finally {
                    this.inFlight.delete(op.mutationId);
                }
            }
        } finally {
            this.patchStatus({ syncing: false });
        }

        // The user changed mid-drain. What there was to clean up for theirs
        // is done; nothing on screen is theirs any more.
        if (!this.isCurrent(ticket)) return { flushed, remaining: this.queue.length };

        if (this.queue.length !== queuedAtStart) {
            for (const slug of touched) {
                this.notifyCollection(slug);
                // The server has now seen these writes, and its page
                // composition and totals moved with them.
                this.scheduleRefresh(slug);
            }
            // One message for the whole drain — including a drain that only
            // rolled writes back, which other tabs need to hear about just as
            // much as one that succeeded.
            this.broadcast({ type: "queue" });
        }
        if (this.queue.length === 0) this.patchStatus({ lastSyncedAt: Date.now() });
        return { flushed, remaining: this.queue.length };
    }

    /**
     * The creates at the head of the queue that may replay as one request —
     * see {@link OfflineConfig.replayBatchSize}. Fewer than two means the head
     * replays on its own.
     *
     * Consecutive, so the queue's order holds; one table, since a bulk
     * write is one table's. Each is a create never sent (so its request
     * is still its own to choose) with an id the SDK minted as a string — a
     * lost answer then cannot duplicate it, because the server refuses that
     * id the second time and the single replay recognises the row as its
     * own. A create whose values name another member's minted id waits: the
     * server may give that row a different id, which only a replay one at a
     * time can carry over.
     */
    private foldableRun(unbatched: ReadonlySet<string>): PendingMutation[] {
        if (this.replayBatchSize < 2) return [];
        // A run already sent once (its answer lost) is sent again only as the
        // same request: the same members, under the same key. Never sent,
        // members join while they fit.
        const head = this.queue[0];
        const resent = head?.sent?.run;
        const foldable = (op: PendingMutation | undefined, collection?: string): op is PendingMutation =>
            op !== undefined
            && op.type === "create"
            && op.generatedId === true
            && typeof op.id === "string"
            && (resent === undefined ? op.sent === undefined : op.sent?.run === resent)
            && !op.upsert
            && (op.schemaVersion ?? 1) <= QUEUE_SCHEMA_VERSION
            && !unbatched.has(op.mutationId)
            && (collection === undefined || op.collection === collection);
        if (!foldable(head)) return [];
        const run = [head];
        for (let i = 1; i < this.queue.length && (resent !== undefined || run.length < this.replayBatchSize); i++) {
            const next = this.queue[i];
            if (!foldable(next, head.collection)) break;
            if (run.some((member) => mentionsMintedId(next, member.id!))) break;
            run.push(next);
        }
        // A member gone since (refused alone, say) makes it another request.
        if (resent !== undefined && runKey(run) !== resent) return [];
        return run;
    }

    /**
     * Replay a {@link foldableRun} as one `createMany`.
     *
     * - `"done"`: every member is acknowledged, adopted and dropped.
     * - `"offline"`: the connection failed; the members stay queued, as one
     *   write would.
     * - `"unbatch"`: anything else — a refusal, a busy server. Nothing was
     *   written (a bulk write is one transaction), and the caller replays the
     *   members one at a time, where each refusal, retry budget and recovery
     *   applies to its own write.
     *
     * The key names the run by its first and last member and its length,
     * which fixes its composition: a run re-sent after a lost answer is the
     * same request under the same key, and is answered from the server's
     * record of it.
     */
    private async replayRun(run: PendingMutation[], ticket: ScopeTicket): Promise<"done" | "offline" | "unbatch"> {
        const inner = this.innerFor(run[0].collection);
        const idempotencyKey = runKey(run);
        for (const member of run) this.inFlight.add(member.mutationId);
        try {
            // Every member is marked sent before the request goes out, as a
            // single create is: from then on the server may hold its row, so a
            // later edit queues as an update and a delete is sent rather than
            // cancelled against it. The mark names the run, which is sent
            // again whole if this answer is lost.
            for (const member of run) await this.markCreateSent(member, ticket, idempotencyKey);
            let rows: AnyRow[];
            try {
                rows = await inner.createMany(run.map((member) => member.data as AnyRow), { idempotencyKey });
            } catch (error) {
                if (!isNetworkError(error)) return "unbatch";
                this.connectivity.markFailure();
                return "offline";
            }
            this.connectivity.markSuccess();
            for (let i = 0; i < run.length; i++) {
                await this.adoptServerRow(run[i], run[i].id, rows[i], ticket);
                await this.drop(run[i], ticket);
            }
            return "done";
        } finally {
            for (const member of run) this.inFlight.delete(member.mutationId);
        }
    }

    private async replay(op: PendingMutation, ticket: ScopeTicket): Promise<void> {
        const inner = this.innerFor(op.collection);
        if (op.type === "create") {
            // Recorded as sent before the request goes out, as an update is:
            // tail coalescing and cancel-out both read an unmarked create as
            // one the server cannot hold. Left unmarked, a create that
            // committed and lost its answer took the next edit into its body
            // — whose replay answered 409 and adopted the old row, dropping
            // the edit — and a delete cancelled it out and was never sent.
            await this.markCreateSent(op, ticket);
            // The queued row already carries its (client-generated) id.
            let row: AnyRow | undefined;
            try {
                // The mutation id names this write, so a server that stores keys
                // recognises a replay instead of inserting a second row. This is
                // the only defence for a table with a server-assigned id: the id
                // the client chose was never used, so a duplicate is invisible
                // from here. Ignored by servers that do not support it.
                row = await this.sendQueuedWrite(
                    op,
                    (idempotencyKey) => inner.create(op.data as AnyRow, undefined, { idempotencyKey }),
                    (sent) => inner.create(sent.data as AnyRow, sent.id, { idempotencyKey: sent.idempotencyKey })
                );
            } catch (error) {
                // A lost response, not a rejection. The request reached the
                // server and committed; only the ACK went missing, so the
                // replay finds the row already there.
                //
                // Restricted to ids the SDK minted: a fresh uuid cannot name a
                // row anyone else created, so a duplicate under it is
                // necessarily this mutation's own first attempt. A
                // caller-supplied id carries no such guarantee — it may well
                // collide with a row that was already there, which is a real
                // conflict the caller has to hear about.
                //
                // Without this, `rejectMutation` rolled the write back and
                // DELETED the local row — the one case where the row does exist
                // on the server. The user watched their own saved record vanish.
                if (!(op.generatedId === true && isDuplicateKeyError(error))) throw error;
                // Only a row that reads back under our id proves the 409 was
                // our own first attempt. A 409 says nothing more than "a
                // unique constraint refused this": another row holding the
                // same email answers exactly the same way. The read used to
                // be trusted when it failed too (`.catch(() => undefined)` and
                // return) — so a refused create was dropped from the queue as
                // synced, `onSyncError` never fired, and the record the user
                // saw saved existed nowhere.
                //
                // A read that fails is thrown on: a network error keeps the
                // write queued, anything else is judged like any other
                // failure. A read that finds nothing means the conflict was
                // with some other row, and the original refusal is the answer.
                row = await inner.findById(op.id!) as AnyRow | undefined;
                if (!row) throw error;
            }
            await this.adoptServerRow(op, op.id, row, ticket);
        } else if (op.type === "createMany") {
            const queued = (op.data as AnyRow[]) ?? [];
            // The mutation id names this batch, exactly as it names a single
            // `create` above — and it matters more here. Without it, a batch
            // whose ACK went missing replays as a second genuine import and
            // duplicates every row it holds, not one. `upsert` masked that for
            // the callers who set it; nothing covered the ones who did not.
            const asSent = (sent: NonNullable<PendingMutation["sent"]>) => inner.createMany(sent.data as AnyRow[], {
                ...(op.upsert ? { upsert: true } : {}),
                ...(sent.onConflict?.length ? { onConflict: sent.onConflict } : {}),
                idempotencyKey: sent.idempotencyKey
            });
            // A natural-key upsert is only ever the request already sent: the
            // ids minted here must not reach a statement that decides for
            // itself which row each one lands on.
            const rows = op.sent?.onConflict?.length
                ? await asSent(op.sent)
                : await this.sendQueuedWrite(
                    op,
                    (idempotencyKey) => inner.createMany(queued, {
                        ...(op.upsert ? { upsert: true } : {}),
                        idempotencyKey
                    }),
                    asSent
                );
            for (let i = 0; i < rows.length; i++) {
                await this.adoptServerRow(op, queued[i]?.id as string | number | undefined, rows[i], ticket);
            }
        } else if (op.type === "updateMany") {
            const queued = op.updates ?? [];
            // Keyed like every other replay: an update re-applied in full is
            // naturally idempotent, but one interleaved with another writer's is
            // not, and a lost ACK would otherwise re-apply a stale batch over
            // newer data.
            const rows = await inner.updateMany(
                queued.map(u => ({ id: u.id,
data: u.data as AnyRow })),
                { idempotencyKey: op.mutationId }
            );
            for (let i = 0; i < rows.length; i++) {
                await this.ingestReplaced(op, queued[i].id, rows[i], ticket);
            }
        } else if (op.type === "update") {
            // Always keyed. An edit only ever queued is given its key here, on
            // its first send, and recorded as sent before the request goes
            // out: from then on its body is frozen (tail coalescing skips an
            // op with `sent`, so a later edit queues as a write of its own),
            // and a replay is the same request under the same key. Sent bare,
            // a replay whose first attempt committed and lost its answer wrote
            // the queued values again — over whatever a colleague had written
            // since.
            if (!op.sent) {
                op.sent = { idempotencyKey: op.mutationId };
                await this.persistMutation(`${ticket.scope}|${op.mutationId}`, op).catch(() => undefined);
            }
            const row = await inner.update(op.id!, op.data as AnyRow, {
                idempotencyKey: op.sent.idempotencyKey,
                ...(op.ifMatch ? { ifMatch: op.ifMatch } : {})
            });
            await this.ingestReplaced(op, op.id!, row, ticket);
        } else if (op.type === "deleteMany") {
            const ids = op.ids ?? [];
            try {
                await inner.deleteMany(ids, { idempotencyKey: op.mutationId });
            } catch (error) {
                // The batch is refused whole when one of its rows is already
                // gone — deleted by someone else while this one was queued.
                // That row is as gone as the user wanted it; the rest are
                // deleted one at a time, each under a key of its own, and a
                // row that is gone by then counts as deleted too. Treated as a
                // refusal, every row of the batch was put back.
                if (!isNotFoundError(error)) throw error;
                for (const id of ids) {
                    try {
                        await inner.delete(id, { idempotencyKey: `${op.mutationId}:${String(id)}` });
                    } catch (rowError) {
                        if (!isNotFoundError(rowError)) throw rowError;
                    }
                }
            }
            for (const id of ids) this.removeLocalRow(op.collection, id, ticket, true);
        } else if (op.type === "delete") {
            // A delete's request is its id, which nothing rewrites once it has
            // been sent, so it is always keyed: a replay of one that committed
            // is answered from the key instead of a 404 for the missing row.
            await inner.delete(op.id!, {
                idempotencyKey: op.sent?.idempotencyKey ?? op.mutationId,
                ...(op.ifMatch ? { ifMatch: op.ifMatch } : {})
            });
            this.removeLocalRow(op.collection, op.id!, ticket, true);
        }
    }

    /**
     * Record a queued create as sent, with the request about to go out, and
     * persist it — before the request, so a lost answer cannot leave it
     * unmarked. One already marked (sent online before it was queued, or by
     * an earlier replay) keeps what it holds: that is the request the server
     * may have stored.
     */
    private async markCreateSent(op: PendingMutation, ticket: ScopeTicket, run?: string): Promise<void> {
        if (op.sent) return;
        op.sent = { idempotencyKey: op.mutationId, data: { ...(op.data as AnyRow) }, ...(run ? { run } : {}) };
        await this.persistMutation(`${ticket.scope}|${op.mutationId}`, op).catch(() => undefined);
    }

    /**
     * Send a queued write under its key.
     *
     * A write the queue sent once already, before it was queued, carries that
     * attempt's key and is sent under it again, as queued. If the server holds
     * the key for a different request, the difference is the ids minted here
     * — so the first attempt committed and only its answer was lost, and
     * sending that request again returns the stored answer instead of a
     * second copy of the rows.
     */
    private async sendQueuedWrite<T>(
        op: PendingMutation,
        asQueued: (idempotencyKey: string) => Promise<T>,
        asSent: (sent: NonNullable<PendingMutation["sent"]>) => Promise<T>
    ): Promise<T> {
        try {
            return await asQueued(op.sent?.idempotencyKey ?? op.mutationId);
        } catch (error) {
            if (!op.sent || !isIdempotencyKeyReusedError(error)) throw error;
            return asSent(op.sent);
        }
    }

    /**
     * Take the server's version of a row the client created offline.
     *
     * The server may have assigned a different id — a serial column ignores
     * the id we invented — in which case every local trace of the temporary id
     * has to move with it, including queued writes that were made against it
     * before it was ever sent.
     */
    private async adoptServerRow(
        op: PendingMutation,
        localId: string | number | undefined,
        row: AnyRow | undefined,
        ticket: ScopeTicket
    ): Promise<void> {
        if (!row) return;
        const slug = op.collection;
        const serverId = row.id as string | number | undefined;
        if (localId !== undefined && serverId !== undefined && String(serverId) !== String(localId)) {
            const oldKey = String(localId);
            this.removeLocalRow(slug, localId, ticket);
            // The writes queued against the temporary id are the queue of the
            // user who made them, which is only the one in memory while they
            // are still signed in.
            const queue = this.isCurrent(ticket)
                ? this.queue
                : await this.readQueue(`${ticket.scope}|`).catch(() => []);
            // A minted id names nothing but this row, so wherever another
            // queued write carries it — a post's `author_id`, in any
            // table — it is a reference to this row, and has to follow it.
            // The queue is ordered across tables for exactly this case;
            // the id used to be moved only in the row's own table, so the
            // post replayed pointing at an author that never existed.
            const minted = op.type === "create" && op.generatedId === true;
            for (const queued of queue) {
                let dirty = false;
                if (minted && queued !== op) {
                    const data = replaceMintedId(queued.data, localId, serverId);
                    if (data.changed) {
                        queued.data = data.value as PendingMutation["data"];
                        dirty = true;
                    }
                    if (queued.updates) {
                        const updates = replaceMintedId(queued.updates.map((u) => u.data), localId, serverId);
                        if (updates.changed) {
                            const values = updates.value as AnyRow[];
                            queued.updates = queued.updates.map((u, i) => ({ id: u.id, data: values[i] }));
                            dirty = true;
                        }
                    }
                }
                if (queued.collection !== slug) {
                    if (dirty) await this.persistMutation(`${ticket.scope}|${queued.mutationId}`, queued).catch(() => undefined);
                    continue;
                }
                if (queued.id !== undefined && String(queued.id) === oldKey) {
                    queued.id = serverId;
                    this.queueChangedInPlace();
                    if (queued.data && !Array.isArray(queued.data)) {
                        (queued.data as AnyRow).id = serverId;
                    }
                    dirty = true;
                }
                // A bulk write names its rows in a list of its own. Left on
                // the temporary id, a queued `updateMany` was refused as
                // naming a row that does not exist and rolled back, and a
                // queued `deleteMany` found nothing to delete, counted the
                // row as already gone, and left the server's copy in place.
                if (queued.updates?.some((u) => String(u.id) === oldKey)) {
                    queued.updates = queued.updates.map((u) => String(u.id) === oldKey ? { id: serverId, data: u.data } : u);
                    this.queueChangedInPlace();
                    dirty = true;
                }
                if (queued.ids?.some((id) => String(id) === oldKey)) {
                    queued.ids = queued.ids.map((id) => String(id) === oldKey ? serverId : id);
                    this.queueChangedInPlace();
                    dirty = true;
                }
                // The rollback map is keyed by row id too, and restoring it
                // under a name the server never had would resurrect a ghost.
                const rollbackRows = queued.rollback?.rows;
                if (rollbackRows && oldKey in rollbackRows) {
                    rollbackRows[String(serverId)] = rollbackRows[oldKey];
                    delete rollbackRows[oldKey];
                    dirty = true;
                }
                if (dirty) await this.persistMutation(`${ticket.scope}|${queued.mutationId}`, queued).catch(() => undefined);
            }
        }
        await this.ingestReplaced(op, serverId ?? localId!, row, ticket);
    }

    /**
     * Write a server row over the local one, ignoring the mutation that just
     * produced it — re-applying that would put the pre-server values back on
     * top of the server's answer — but keeping every write queued *after* it.
     * Those are still unsent, and dropping them here would make the row snap
     * back to the server's version in front of the user, only to change again
     * when they replay a moment later.
     */
    private async ingestReplaced(op: PendingMutation, id: string | number, row: AnyRow, ticket: ScopeTicket): Promise<void> {
        if (!this.isCurrent(ticket)) return;
        const slug = op.collection;
        const state = await this.ensureCollection(slug);
        if (!this.isCurrent(ticket)) return;
        const key = String(id);
        this.noteETag(state, key, row);
        const merged = this.applyPendingToRow(slug, key, { ...row }, op.mutationId);
        if (merged === undefined) {
            // A queued delete is still waiting behind this write.
            this.removeLocalRow(slug, key, ticket);
            return;
        }
        const cachedAt = Date.now();
        state.rows.set(key, { row: merged, cachedAt, rev: ++this.revCounter });
        if (this.applyPendingToRow(slug, key, undefined, op.mutationId) === undefined) {
            // Nothing local is left on top of it, so this *is* the server's row.
            state.freshRows.add(key);
        }
        void this.writeCache(this.rowKey(slug, key), dehydrateRow(merged), cachedAt);
    }

    /**
     * The server refused a mutation. Put back what it changed, and discard the
     * queued writes that were built on top of it: an edit to a row whose
     * creation was rejected can only fail the same way, and applying it would
     * leave the local database claiming a row the server does not have.
     *
     * The cascade stops the moment a later write stops *depending* on the
     * rejected one. An `update` reads the row it edits, so it is doomed with
     * it; a `create` overwrites the row outright and a `delete` needs nothing
     * of it, so both stand on their own and are kept — dropping them would
     * silently lose writes the server would have accepted.
     */
    private async rejectMutation(op: PendingMutation, error: Error, ticket: ScopeTicket, report = true): Promise<void> {
        // Refused after its user signed out. Rolling back and reporting it
        // would put their write, and its error, in front of whoever is signed
        // in now; it stays in their queue and is refused again, to them, when
        // they are back.
        if (!this.isCurrent(ticket)) return;
        const ids = new Set(Object.keys(op.rollback?.rows ?? {}));
        if (op.id !== undefined) ids.add(String(op.id));

        const doomed: PendingMutation[] = [op];
        const orphaned = new Set(ids);
        // Rows created offline that the server will now never have. A write
        // anywhere in the queue that references one — a post whose author's
        // create was refused — can only fail on the reference, or worse, be
        // written pointing at nothing. See `replaceMintedId` for why matching
        // by value is sound for a minted id.
        const neverCreated: (string | number)[] = op.type === "create" && op.generatedId === true && op.id !== undefined
            ? [op.id]
            : [];
        const position = this.queue.indexOf(op);
        for (const later of this.queue.slice(position + 1)) {
            if (neverCreated.some((id) => mentionsMintedId(later, id))) {
                doomed.push(later);
                if (later.type === "create" && later.generatedId === true && later.id !== undefined) neverCreated.push(later.id);
                continue;
            }
            if (later.collection !== op.collection) continue;
            const hit = this.idsOf(later).filter((id) => orphaned.has(id));
            if (hit.length === 0) continue;
            if (later.type === "update") doomed.push(later);
            else for (const id of hit) orphaned.delete(id);
        }

        for (const dropped of doomed) await this.drop(dropped, ticket);
        if (!this.isCurrent(ticket)) return;

        // A write discarded for its reference was applied to rows of its own,
        // possibly in another table; put those back as well.
        const touched = new Set([op.collection]);
        for (const dropped of doomed) {
            if (dropped === op || !neverCreated.length || dropped.collection === op.collection && dropped.type === "update") continue;
            touched.add(dropped.collection);
            for (const [idKey, previous] of Object.entries(dropped.rollback?.rows ?? {})) {
                const restored = this.applyPendingToRow(dropped.collection, idKey, previous ?? undefined);
                if (restored === undefined) this.removeLocalRow(dropped.collection, idKey, ticket);
                else this.setLocalRow(dropped.collection, idKey, restored, ticket);
            }
        }

        // An edit refused because its row is gone on the server: the row the
        // edit started from is not there to restore. Putting it back showed a
        // row nobody has, and served it offline until something refetched.
        const goneKey = op.type === "update" && isNotFoundError(error) ? String(op.id) : undefined;
        for (const [idKey, previous] of Object.entries(op.rollback?.rows ?? {})) {
            const gone = idKey === goneKey;
            // With the doomed writes gone, whatever survives in the queue is
            // what the row should still look like on top of the restored base.
            const restored = this.applyPendingToRow(op.collection, idKey, gone ? undefined : previous ?? undefined);
            if (restored === undefined) this.removeLocalRow(op.collection, idKey, ticket, gone);
            else this.setLocalRow(op.collection, idKey, restored, ticket);
        }

        this.patchStatus({ lastError: error.message });
        for (const slug of touched) {
            this.notifyCollection(slug);
            this.scheduleRefresh(slug);
        }
        // The refused write is reported with the server's answer; the ones
        // discarded along with it were never sent, and say so — with that
        // answer as their cause, so "why" is one property away.
        for (const dropped of doomed) {
            // A write the app chose to discard is not news to it.
            if (dropped === op && !report) continue;
            callSafely(() => this.onSyncError?.(dropped === op ? error : dependencyRejected(op, error), dropped));
        }
    }

    /**
     * An edit replayed with `If-Match` and refused with a 412: ask
     * {@link OfflineConfig.onConflict}, and do what it says. A callback that
     * throws, or none, is "overwrite" — what replay did before it knew of
     * conflicts.
     */
    private async resolveConflict(op: PendingMutation, error: CorabaseApiError, ticket: ScopeTicket): Promise<ConflictResolution> {
        let resolution: ConflictResolution = "overwrite";
        if (this.onConflict) {
            try {
                resolution = await this.onConflict(error, op) === "discard" ? "discard" : "overwrite";
            } catch (callbackError) {
                console.error("Error in offline onConflict:", callbackError);
            }
        }
        if (resolution === "overwrite") {
            // Sent again under the same key: a refused precondition hands the
            // key back, and the body is the same.
            delete op.ifMatch;
            await this.persistMutation(`${ticket.scope}|${op.mutationId}`, op).catch(() => undefined);
            return resolution;
        }
        await this.rejectMutation(op, error, ticket, false);
        // The row as the server has it now, which is what the user is left
        // looking at once their edit is gone.
        const slug = op.collection;
        const id = op.id!;
        try {
            const row = await this.innerFor(slug).findById(id);
            if (this.isCurrent(ticket)) {
                if (row) await this.ingest(slug, [row], ticket);
                else if (!this.hasPending(slug, id)) this.removeLocalRow(slug, id, ticket, true);
                this.notifyCollection(slug);
            }
        } catch {
            // The next read or realtime frame brings it.
        }
        return resolution;
    }

    /**
     * Put the separate edits a coalesced `update` was made of back in the
     * queue, in its place and in their order, each with the row as it stood
     * before it as its rollback — so a refusal undoes that edit alone.
     *
     * Their ids extend the merged op's, which sorts them after it and before
     * whatever was queued next, so the queue's order survives a reload.
     */
    private async splitCoalesced(op: PendingMutation, ticket: ScopeTicket): Promise<void> {
        const parts = op.parts ?? [];
        const idKey = String(op.id);
        let before: AnyRow | null = op.rollback?.rows?.[idKey] ?? null;
        const pieces: PendingMutation[] = parts.map((part, index) => {
            const piece: PendingMutation = {
                mutationId: `${op.mutationId}:${index}`,
                collection: op.collection,
                type: "update",
                id: op.id,
                data: { ...part },
                queuedAt: op.queuedAt,
                // The version the first edit was made against; the rest were
                // made on top of it.
                ...(index === 0 && op.ifMatch ? { ifMatch: op.ifMatch } : {}),
                rollback: { rows: { [idKey]: before === null ? null : { ...before } } }
            };
            if (before !== null) before = { ...before, ...part };
            return piece;
        });
        for (const piece of pieces) {
            await this.persistMutation(`${ticket.scope}|${piece.mutationId}`, piece).catch(() => undefined);
        }
        await this.store.dequeue(`${ticket.scope}|${op.mutationId}`).catch(() => undefined);
        if (!this.isCurrent(ticket)) return;
        const position = this.queue.indexOf(op);
        this.queue.splice(position < 0 ? 0 : position, position < 0 ? 0 : 1, ...pieces);
        this.queueChangedInPlace();
        this.afterQueueChange(false);
    }

    /** Every row id a mutation writes to. */
    private idsOf(op: PendingMutation): string[] {
        if (op.type === "createMany") {
            return ((op.data as AnyRow[] | undefined) ?? []).map((r) => String(r.id));
        }
        if (op.type === "updateMany") return (op.updates ?? []).map((u) => String(u.id));
        if (op.type === "deleteMany") return (op.ids ?? []).map((id) => String(id));
        return op.id === undefined ? [] : [String(op.id)];
    }

    private async drop(op: PendingMutation, ticket: ScopeTicket): Promise<void> {
        // Under the scope it was queued in: computed from the current one, a
        // replay acknowledged after a change of user dequeued a key that did
        // not exist, and the write was sent again when its user came back.
        await this.store.dequeue(`${ticket.scope}|${op.mutationId}`).catch(() => undefined);
        if (!this.isCurrent(ticket)) return;
        this.queue = this.queue.filter((m) => m.mutationId !== op.mutationId);
        // No broadcast per item: draining a queue of fifty would be fifty
        // messages to every other tab. The flush announces itself once, at the end.
        this.afterQueueChange(false);
    }

    /** Replay uses unwrapped clients: a failure must never re-enqueue itself. */
    private innerFor(slug: string): SDKTableClient<AnyRow> {
        let inner = this.inners.get(slug);
        if (!inner) {
            inner = this.createInner(slug);
            this.inners.set(slug, inner);
        }
        return inner;
    }

    private async withLock<T>(fn: () => Promise<T>): Promise<T> {
        const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
        // Two tabs replaying the same queue would each send every mutation.
        if (!locks?.request) return this.withLeaseFallback(fn);
        // The request settles with the callback's own outcome, so a failure
        // of the work and a refusal of the lock look the same from here. Only
        // the refusal may fall back: a replay that had started and thrown was
        // run a second time with no lock held, alongside whichever tab was
        // waiting for it.
        let started = false;
        try {
            // The lock keeps its name from before the rename, with the database
            // it guards: a tab on an older build takes this same one.
            return await locks.request(`rebase-offline-sync:${this.scope}`, () => {
                started = true;
                return fn();
            }) as T;
        } catch (error) {
            if (started) throw error;
            // A browser that denies the lock (or a policy that blocks it) must
            // not stop the queue from draining at all.
            return this.withLeaseFallback(fn);
        }
    }

    /**
     * Serialise replay across tabs without Web Locks — see `offline-lease.ts`.
     * Where there is no `localStorage` either (a worker), there is no other
     * tab sharing this queue through it to guard against.
     */
    private withLeaseFallback<T>(fn: () => Promise<T>): Promise<T> {
        const storage = browserLeaseStorage();
        if (!storage) return fn();
        return withStorageLease(storage, `rebase-offline-sync:${this.scope}`, this.tabId, fn);
    }

    // ─── Cross-tab ───────────────────────────────────────────────────────────

    private broadcast(message: { type: "rows"; slugs: string[] } | { type: "queue" }, scope = this.scope): void {
        if (!this.channel) return;
        try {
            this.channel.postMessage({ ...message, scope, sender: this.tabId });
        } catch {
            // Structured-clone failures here would only cost cross-tab freshness.
        }
    }

    private onBroadcast(message: unknown): void {
        if (this.disposed || !message || typeof message !== "object") return;
        const msg = message as { type?: string; scope?: string; sender?: string; slugs?: string[] };
        // Held, this tab is nobody's yet: there is nothing in memory to keep fresh.
        if (this.scopeHold || msg.sender === this.tabId || msg.scope !== this.scope) return;
        if (msg.type === "rows") {
            for (const slug of msg.slugs ?? []) void this.reloadCollection(slug);
        } else if (msg.type === "queue") {
            void this.reloadQueue();
        }
    }

    /** Re-read one table from the store, replacing what is in memory. */
    private async reloadCollection(slug: string): Promise<void> {
        const state = this.collections.get(slug);
        if (!state?.loaded || this.scopeHold) return; // never loaded here — nothing to keep fresh
        await this.reloadQueue();
        const scope = this.scope;
        const [rows, snapshots, absent] = await Promise.all([
            this.store.listCacheEntries(`${scope}|row|${slug}|`).catch(() => []),
            this.store.listCacheEntries(`${scope}|q|${slug}|`).catch(() => []),
            this.store.listCache(`${scope}|abs|${slug}|`).catch(() => [])
        ]);
        if (this.scope !== scope || this.collections.get(slug) !== state) return;
        const next = new Map<string, RowEntry>();
        for (const entry of rows) {
            const row = entry.value as AnyRow | undefined;
            if (!row || row.id === undefined || row.id === null) continue;
            const key = String(row.id);
            const existing = state.rows.get(key);
            const hydrated = hydrateRow(row);
            // Keep the previous revision when nothing actually changed, so a
            // cross-tab ping does not re-render every observer.
            const unchanged = existing && JSON.stringify(existing.row) === JSON.stringify(hydrated);
            next.set(key, {
                row: hydrated,
                cachedAt: entry.cachedAt,
                rev: unchanged ? existing!.rev : ++this.revCounter
            });
        }
        state.rows = next;
        state.snapshots = new Map();
        for (const entry of snapshots) {
            const key = entry.key.slice(`${scope}|q|${slug}|`.length);
            if (entry.value) state.snapshots.set(key, readSnapshot(entry.value));
        }
        state.absent = new Set(absent.map((entry) => entry.key.slice(`${scope}|abs|${slug}|`.length)));
        this.notifyCollection(slug, false);
    }

    private async reloadQueue(): Promise<void> {
        if (this.scopeHold) return;
        const scope = this.scope;
        const queue = await this.readQueue(`${scope}|`).catch(() => undefined);
        if (!queue || this.scope !== scope) return;
        this.queue = queue;
        this.afterQueueChange(false);
    }

    // ─── Notifications ───────────────────────────────────────────────────────

    private afterQueueChange(broadcast = true): void {
        this.patchStatus({ pending: this.queue.length });
        this.notifyQueue();
        if (broadcast) this.broadcast({ type: "queue" });
    }

    private notifyQueue(): void {
        for (const listener of this.queueListeners) callSafely(() => listener(this.queue.length));
    }

    private patchStatus(patch: Partial<OfflineStatus>): void {
        let changed = false;
        for (const [key, value] of Object.entries(patch) as [keyof OfflineStatus, never][]) {
            if (this.currentStatus[key] !== value) {
                this.currentStatus[key] = value;
                changed = true;
            }
        }
        if (!changed) return;
        const snapshot = { ...this.currentStatus };
        for (const listener of this.statusListeners) callSafely(() => listener(snapshot));
    }

    // ─── Store keys and access ───────────────────────────────────────────────

    private countKey(slug: string, params?: FindParams): string {
        return `${this.scope}|count|${slug}|${buildQueryString(params)}`;
    }

    private rowKey(slug: string, id: string | number): string {
        return `${this.scope}|row|${slug}|${String(id)}`;
    }

    private absentKey(slug: string, id: string | number): string {
        return `${this.scope}|abs|${slug}|${String(id)}`;
    }

    private queueKey(mutation: PendingMutation): string {
        return `${this.scope}|${mutation.mutationId}`;
    }

    /** Queue a write in the store, its rows encoded as the cache's are. */
    private persistMutation(key: string, op: PendingMutation): Promise<void> {
        return this.store.enqueue(key, dehydrateMutation(op));
    }

    /** The store's queue under `prefix`, its rows revived. */
    private async readQueue(prefix: string): Promise<PendingMutation[]> {
        return (await this.store.listQueue(prefix)).map(hydrateMutation);
    }

    private async readCache<T>(key: string): Promise<T | undefined> {
        try {
            const entry = await this.store.getCache(key);
            return entry?.value as T | undefined;
        } catch {
            // A broken cache read must degrade to "no cache", never break the app.
            return undefined;
        }
    }

    private async writeCache(key: string, value: unknown, cachedAt = Date.now()): Promise<void> {
        try {
            await this.store.setCache(key, { value, cachedAt });
        } catch {
            // Quota errors and private-browsing restrictions must not fail the
            // read or write that got us here.
        }
    }

    private async deleteCache(keys: string[]): Promise<void> {
        try {
            await this.store.deleteCache(keys);
        } catch {
            // Same rationale as writeCache.
        }
    }
}
