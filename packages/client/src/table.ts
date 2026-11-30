import {
    assertFilterValuesDefined,
    buildAggregateQueryString,
    buildQueryBody,
    buildQueryString,
    FindParams,
    CorabaseApiError,
    Transport,
    type ResponseMeta,
    type SoftDeletedRows,
    writeFilterBody
} from "./transport";
import type { CorabaseWebSocketClient } from "./websocket";
import {
    FindAllParams,
    FindResult,
    IterateParams,
    LogicalCondition,
    SDKTableClient,
    SDKQueryBuilderInterface,
    WhereFilterOp,
    WhereValueFor,
    WriteOptions,
    type AggregateMeta,
    type AggregateParams,
    type RefreshOptions,
    type AggregateResult,
    type AggregateRow,
    type ByIdReadOptions,
    type CollectionUpdateMeta,
    type IncludeSpec,
    type NullsPlacement,
    type UpdateValues,
    type UpsertOptions,
    type FilteredWriteParams,
    type WhereFor,
    isUnsupported,
    unsupportedMethod,
    type ComputedSortField,
    type FieldPath,
    type RelationAggregateSort,
    type RestoreOptions,
    type TrashClient,
    CorabaseClientError
} from "@corabase/types";
import { collectAllPages, etagOf, normalizeOrderBy, paginateFind, resolveFindWindow, withETag } from "@corabase/common";

import { SDKQueryBuilder } from "./sdk_query_builder";

/**
 * What `listen`/`listenById` say on a client that has no socket.
 *
 * One sentence, in one place: it used to live in `SDKQueryBuilder.listen` only,
 * so the same failure reached callers of `client.data.posts.listen` as
 * `undefined is not a function`.
 */
const NO_SOCKET =
    "Listen is only available when CorabaseClient is configured with a websocketUrl, "
    + "and not when it was created with realtime: false.";

/**
 * The refusal of a filter holding an `undefined` value — in `where`, in the
 * `logical` group, or in an `include`'s per-relation filters — or `undefined`
 * when every value is there. Every subscription asks this before it opens:
 * a frame is JSON, where `undefined` becomes `null` or vanishes, and either
 * reading matches rows the caller never named.
 */
function undefinedFilterRefusal(params: Pick<FindParams, "where" | "logical" | "include"> | undefined): CorabaseClientError | undefined {
    if (!params) return undefined;
    try {
        assertFilterValuesDefined(params);
    } catch (error) {
        if (error instanceof CorabaseClientError) return error;
        throw error;
    }
    return undefined;
}

/**
 * Why a live query cannot be opened for these parameters, or `undefined` when
 * it can.
 *
 * A `listen()` is the same query as the `find()` beside it, so what `find()`
 * refuses it refuses too. The socket would not: a frame is JSON, where an
 * `undefined` filter value becomes `null`, so `["!=", uid]` with `uid` unset
 * subscribed to every row whose column is NOT NULL — an ownership filter
 * widened instead of refused. And `after` names a place in one run of the
 * query, which a subscription re-runs on every write; the server keeps no
 * cursor for one, so it was dropped, and page one streamed to a caller who had
 * asked for page two.
 */
function listenRefusal(params: FindParams | undefined): CorabaseClientError | undefined {
    const filterRefusal = undefinedFilterRefusal(params);
    if (filterRefusal) return filterRefusal;
    if (params?.after) {
        return new CorabaseClientError(
            "listen() cannot continue from a cursor: a subscription re-runs its query on every write, and "
            + "`after` names a place in one run of it. Use `offset` or `page` for a live window, or "
            + "`find({ after })` to read the page once.",
            { code: "CURSOR_NOT_LIVE" }
        );
    }
    return undefined;
}

/**
 * The part of a {@link Transport} a table client uses: its requests, and
 * the address they go to (to tell when a query is too long for a URL).
 */
export type TableTransport = Pick<Transport, "request" | "baseUrl" | "apiPath">;

/** The part of the realtime client a table client listens through. */
export type TableRealtime = Pick<CorabaseWebSocketClient, "listenCollection" | "listenOne">;

/**
 * Counts currently in flight, **per client**, keyed by the exact request they
 * issue. Entries live only for the duration of the request — see `count()` for
 * why they exist at all.
 *
 * The map used to be module-level, shared by every client in the process. A
 * request key is a path and a query string: it says nothing about *who* is
 * asking. So two clients holding different credentials — an admin panel beside
 * a signed-in user's client, a per-request server client in a Node process, a
 * test asserting one client's calls — counting the same table would share
 * one request, and whichever arrived second was answered with the first one's
 * total. Row-level security makes those genuinely different numbers.
 *
 * Keyed on the transport instead, which is the object a credential lives on.
 * A `WeakMap`, so a closed client's entry goes with it.
 */
const inflightCounts = new WeakMap<TableTransport, Map<string, Promise<number>>>();

/** The in-flight map for one transport, created on first use. */
function inflightCountsFor(transport: TableTransport): Map<string, Promise<number>> {
    let map = inflightCounts.get(transport);
    if (!map) {
        map = new Map<string, Promise<number>>();
        inflightCounts.set(transport, map);
    }
    return map;
}

/**
 * Transports whose server reads `?count=none` as a filter on a column named
 * `count`.
 *
 * Every server released before the parameter existed does, and answers a 400
 * `UNKNOWN_FILTER_FIELD` naming `count`. Skipping the count only ever saves
 * the server work, so a read refused for it is sent again without it, and
 * later reads through the same transport (one per client, so one server) stop
 * sending it. Membership is never cleared: a server does not lose the
 * parameter, and one that gains it in an upgrade gets it again on the next
 * page load.
 */
const serversWithoutCountParam = new WeakSet<TableTransport>();

/**
 * The longest URL a `find()` sends as a `GET`. Past it the parameters go in
 * the body of `POST /data/<table>/query` instead.
 *
 * Not the server's own ceiling but the one in front of it: nginx refuses a
 * request line over 8 KB by default (414), and a proxy or CDN is in front of
 * most deployments. 6 KB leaves the rest of the request line, and the headers
 * some proxies count against the same buffer, room.
 */
const MAX_FIND_URL_LENGTH = 6 * 1024;

/**
 * Transports whose server has no `POST …/query` — every server before 0.24.
 *
 * Such a server answers the POST 404 (or a proxy 405), and the read is sent
 * again as the `GET` it has always been, which may well be refused for its
 * length: that refusal is the old server's answer, and the caller sees it.
 * Membership is never cleared, as for {@link serversWithoutCountParam}.
 */
const serversWithoutQueryRoute = new WeakSet<TableTransport>();

/** {@link serversWithoutQueryRoute}, for `POST …/count`. */
const serversWithoutCountRoute = new WeakSet<TableTransport>();

/**
 * Whether a read goes as its `POST` twin rather than `GET`: always for a
 * vector search, whose embedding is a JSON array in the URL (768 dimensions
 * are 17 KB of it, past Node's 16 KB and nginx's 8 KB), and for anything else
 * whose URL would not fit through a proxy.
 */
function sendsQueryBody(
    transport: TableTransport,
    path: string,
    queryString: string,
    params: FindParams | undefined,
    serversWithoutRoute: WeakSet<TableTransport>
): boolean {
    if (serversWithoutRoute.has(transport)) return false;
    if (params?.vectorSearch) return true;
    return `${transport.baseUrl ?? ""}${transport.apiPath ?? ""}${path}${queryString}`.length > MAX_FIND_URL_LENGTH;
}

/**
 * A read whose parameters go in the URL of `GET <path>`, or — where
 * {@link sendsQueryBody} says so — in the JSON body of its `POST` twin:
 * `POST …/query` for a listing, `POST …/count` for a count.
 *
 * Against a server without the twin (404, or a proxy's 405) the `GET` is sent
 * instead, and the transport remembers — unless the `GET` 404s as well, which
 * is the table's answer, not the route's.
 */
/**
 * A success whose body is not the shape the method reads: no body at all (a
 * `204`, or a `200` with nothing in it), or JSON without the page's `data`
 * list. Usually a proxy or a route that is not the Corabase API answering. It
 * used to resolve as an empty page, or the row `{}`, or throw a bare
 * `TypeError` — none of which `switch (e.code)` could tell from a real answer.
 */
function unexpectedResponse(slug: string, method: string, status: number, expected: string): CorabaseApiError {
    return new CorabaseApiError(
        `${method} on "${slug}" got ${status === 204 ? "a 204 with no body" : `a ${status} without ${expected}`} from the server. ` +
        "This usually means something other than the Corabase API answered — a proxy, or a route outside the API — so check the API URL configuration.",
        { status, code: "UNEXPECTED_RESPONSE" }
    );
}

/**
 * A bulk call given something other than an array. A `CorabaseClientError` with
 * the code the server uses for the same mistake in a request body, so one
 * `case "INVALID_BULK_BODY"` covers both.
 */
export function invalidBulkBody(message: string): CorabaseClientError {
    return new CorabaseClientError(message, { code: "INVALID_BULK_BODY" });
}

async function readWithParams<T>(
    transport: TableTransport,
    path: string,
    postPath: string,
    params: FindParams | undefined,
    serversWithoutRoute: WeakSet<TableTransport>,
    deleted?: SoftDeletedRows
): Promise<T> {
    const queryString = buildQueryString(params, deleted);
    const get = () => transport.request<T>(path + queryString, { method: "GET" });
    if (!sendsQueryBody(transport, path, queryString, params, serversWithoutRoute)) return get();
    try {
        return await transport.request<T>(postPath, {
            method: "POST",
            body: JSON.stringify(buildQueryBody(params, deleted))
        });
    } catch (error) {
        if (!(error instanceof CorabaseApiError) || (error.status !== 404 && error.status !== 405)) throw error;
        // A server without the route, or a table it does not
        // have: the GET tells the two apart. A 404 from it as well
        // is the table's, and says nothing about the route.
        try {
            const answer = await get();
            serversWithoutRoute.add(transport);
            return answer;
        } catch (getError) {
            if (!(getError instanceof CorabaseApiError && getError.status === 404)) {
                serversWithoutRoute.add(transport);
            }
            throw getError;
        }
    }
}

function isCountReadAsFilter(error: unknown): boolean {
    if (!(error instanceof CorabaseApiError) || error.status !== 400 || error.code !== "UNKNOWN_FILTER_FIELD") {
        return false;
    }
    const details = error.details;
    return typeof details === "object" && details !== null && "field" in details && details.field === "count";
}

// `etagOf` lives in `@corabase/common` with `withETag`, because the admin's
// entity layer reads the same tag and cannot depend on this package.
export { etagOf };

/**
 * The headers a write's options ask for.
 *
 * One function rather than a spread at each call site: the three headers are
 * easy to add to one method and forget on the next, which is exactly how single
 * `PATCH` and `DELETE` came to send an `Idempotency-Key` the server never read
 * and `delete()` came to have no options at all.
 */
function writeHeaders(options?: WriteOptions): { headers: Record<string, string> } | undefined {
    const headers: Record<string, string> = {};
    if (options?.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
    if (options?.ifMatch) headers["If-Match"] = options.ifMatch;
    // A preference, not an instruction: the server answers `Preference-Applied`
    // when it honoured it, and the methods below read the body they get rather
    // than assuming a 204.
    if (options?.returning === false) headers["Prefer"] = "return=minimal";
    return Object.keys(headers).length > 0 ? { headers } : undefined;
}

/**
 * A live query result: a normal {@link FindResult} plus what an interface
 * needs to decide whether to show a "saving…" or "offline" affordance over it.
 *
 * The three flags are always `false` on a client without offline support —
 * every result there came straight from the server.
 */
export interface LiveResult<M extends Record<string, unknown>> extends FindResult<M> {
    /** The data came from the local database, not from a completed request. */
    fromCache: boolean;
    /** At least one row here carries a write the server has not accepted yet. */
    hasPendingWrites: boolean;
    /**
     * The local database may not hold every row the server would have
     * returned, so treat this as a best effort rather than a complete answer.
     */
    partial: boolean;
    /** The most recent revalidation failure, when the last one failed. */
    error?: Error;
}

/** Snapshot metadata for a single observed row. */
export interface RowSnapshotMeta {
    fromCache: boolean;
    hasPendingWrites: boolean;
}

export interface ObserveOptions {
    /**
     * Keep the subscription live off the realtime socket, so changes made by
     * other clients arrive without a refetch. On by default whenever realtime
     * is enabled on the client; pass `false` for a one-shot read that still
     * reports offline/pending metadata.
     */
    realtime?: boolean;
}

/**
 * Options for `observeById`: {@link ObserveOptions}, plus the relations to load
 * into the row. `include` reaches both of its reads — the one-shot
 * `findById` and the `listenById` subscription — so every emission carries
 * the same relations.
 */
export interface ObserveByIdOptions<Inc = IncludeSpec> extends ObserveOptions, ByIdReadOptions<Inc> {}

/**
 * {@link TrashClient} and {@link RestoreOptions} are the transport-agnostic
 * contract in `@corabase/types`. On this client every call goes to the
 * server. With `offline` enabled the trash is not cached and nothing in it is
 * queued: the local database never holds a trashed row, so it cannot answer
 * for one, and a restore or a purge made offline would act on a row this
 * device cannot see. They reject with `OFFLINE` instead (see
 * `isOfflineError`). A restored row joins the local database; a purged one
 * leaves it.
 */
export type { RestoreOptions, TrashClient };

/** What `softDelete: true` names the field a delete stamps. */
const DEFAULT_SOFT_DELETE_FIELD = "deletedAt";

/**
 * The concrete, HTTP-backed implementation of the public
 * {@link SDKTableClient} contract — flat rows (no Entity wrapper), plus
 * fluent query-builder methods (`.where()`, `.orderBy()`, …).
 *
 * This is what `createCorabaseClient().data.<table>` returns. It is not a
 * separate API from {@link SDKTableClient}; it only widens it with
 * `count()` and the reactive `observe()` pair. Program against
 * {@link SDKTableClient} when you want a transport-agnostic type.
 */
export interface TableClient<
    M extends Record<string, unknown> = Record<string, unknown>,
    I = Partial<M>,
    U = Partial<M>,
    Inc = IncludeSpec
> extends SDKTableClient<M, I, U, Inc> {
    count(params?: FindParams<M, Inc>): Promise<number>;

    /**
     * The table's trash: list, count, restore and purge the rows a soft
     * delete stamped. See {@link TrashClient}.
     */
    trash: TrashClient<M, Inc>;

    /**
     * Subscribe to a query's results.
     *
     * This is the reactive read primitive, and the one to reach for in a UI:
     * unlike `find()` it keeps emitting. On a client with `offline` enabled it
     * is local-first — the first emission comes from the local database, with
     * no request in the way — and re-emits on every local write, every queued
     * write reaching the server, and every rollback. With realtime enabled it
     * also re-emits on changes made by other clients.
     *
     * Emissions are de-duplicated: a refresh that changes nothing does not
     * call back.
     *
     * @returns An unsubscribe function.
     */
    observe(
        params: FindParams<M, Inc> | undefined,
        onResult: (result: LiveResult<M>) => void,
        onError?: (error: Error) => void,
        options?: ObserveOptions
    ): () => void;

    /** {@link TableClient.observe} for a single row. */
    observeById(
        id: string | number,
        onResult: (row: M | undefined, meta: RowSnapshotMeta) => void,
        onError?: (error: Error) => void,
        options?: ObserveByIdOptions<Inc>
    ): () => void;
}

/**
 * The part of {@link ObserveByIdOptions} that is a read option: `include`, and
 * nothing else, so `realtime` never travels as a query parameter.
 */
export function byIdRead<Inc>(options: ObserveByIdOptions<Inc> | undefined): ByIdReadOptions<Inc> | undefined {
    return options?.include !== undefined ? { include: options.include } : undefined;
}

/**
 * The bulk route names the row a failure came from — "Row 0 of 1 (id 7)
 * failed: …" — which is what a caller needs from a 10,000-row import and noise
 * from `upsert()`, which the caller wrote as one row and which only travels as
 * a one-row batch. Drops that prefix and nothing else: the error keeps its
 * class, status, code, details and cause. `createMany` does not call this.
 */
const ONE_ROW_BULK_PREFIX = /^Row 0 of 1 \(.*?\) failed: /;

function withoutBulkRowPrefix(error: unknown): unknown {
    if (error instanceof Error && ONE_ROW_BULK_PREFIX.test(error.message)) {
        error.message = error.message.replace(ONE_ROW_BULK_PREFIX, "");
    }
    return error;
}

/** Whether a URL path segment is `.` or `..`, percent-encoded or not. */
function isDotSegment(segment: string): boolean {
    return /^(?:\.|%2e){1,2}$/i.test(segment);
}

/**
 * A table path as the URL path under `/data/`, refused when one of its
 * segments is `.` or `..`.
 *
 * The path may hold slashes (a nested table), so it is not encoded whole,
 * and `fetch` resolves a dot segment before the request leaves: `../admin/users`
 * would read another route, as whoever this client is. The URL parser also
 * reads `\` as `/` and drops tabs and newlines, so the path is split as it
 * will.
 */
function tablePathSegment(slug: string): string {
    if (slug.replace(/[\t\n\r]/g, "").split(/[/\\]/).some(isDotSegment)) {
        throw new CorabaseClientError(
            `Invalid table path ${JSON.stringify(slug)}: a \`.\` or \`..\` segment would leave /data.`,
            { code: "INVALID_TABLE_PATH", details: { path: slug } }
        );
    }
    return slug;
}

/**
 * A row id as one URL path segment. Encoded, which keeps a `/` or `?` inside
 * it; and refused when it is `.` or `..`, which encoding leaves as they are and
 * `fetch` resolves, moving the request up a level.
 */
function rowIdSegment(id: string | number): string {
    const segment = encodeURIComponent(String(id));
    if (isDotSegment(segment)) {
        throw new CorabaseClientError(
            `Invalid row id ${JSON.stringify(String(id))}: it would address the table, not a row.`,
            { code: "INVALID_ID", details: { id } }
        );
    }
    return segment;
}

export function createTableClient<M extends Record<string, unknown> = Record<string, unknown>>(transport: TableTransport, slug: string, ws?: TableRealtime): TableClient<M> {
    const basePath = `/data/${tablePathSegment(slug)}`;

    /**
     * A listing — the live rows, or with `deleted` the trash's. One reader for
     * both, so the trash takes every parameter, and every fallback for an
     * older server, that `find()` does.
     */
    async function findRows(params: FindParams<M> | undefined, deleted?: SoftDeletedRows): Promise<FindResult<M>> {
        type Page = { data: Record<string, unknown>[]; meta: FindResult<M>["meta"] };
        const method = deleted ? "trash.find()" : "find()";
        const read = async (p: FindParams<M> | undefined): Promise<Page> => {
            const page = await readWithParams<Page | undefined>(transport, basePath, `${basePath}/query`, p, serversWithoutQueryRoute, deleted);
            // The transport answers `undefined` for a 204 and nothing
            // else, and a read route answers every other success with 200.
            if (!page || !Array.isArray(page.data)) {
                throw unexpectedResponse(slug, method, page ? 200 : 204, "a page with a `data` list");
            }
            return page;
        };
        const counted = { ...params, count: undefined };
        let raw: Awaited<ReturnType<typeof read>>;
        if (params?.count !== "none") {
            raw = await read(params);
        } else if (serversWithoutCountParam.has(transport)) {
            raw = await read(counted);
        } else {
            try {
                raw = await read(params);
            } catch (error) {
                if (!isCountReadAsFilter(error)) throw error;
                serversWithoutCountParam.add(transport);
                raw = await read(counted);
            }
        }
        return {
            data: raw.data as M[],
            meta: raw.meta
        };
    }

    /** A count — of the live rows, or with `deleted` of the trash's. */
    async function countRows(params: FindParams<M> | undefined, deleted?: SoftDeletedRows): Promise<number> {
        const countParams: FindParams<M> = {
            ...params,
            limit: undefined,
            offset: undefined,
            // A count reads no relation data, so `include` can only add
            // joins — and a join that does not match drops rows, which
            // would make the total disagree with the `find()` it describes.
            // Same reasoning as limit/offset: parameters that cannot affect
            // the answer are not forwarded.
            include: undefined,
            // Whether a *page* is counted beside it; this is the count.
            count: undefined
        };
        const qs = buildQueryString(countParams, deleted);

        // One count per query in flight, not one per caller.
        //
        // A count is a property of the query, and every concurrent caller
        // asking the same question wants the same answer — so they can
        // share the one request. This is not a micro-optimisation: a live
        // subscription re-counts on every push (see `listen` below), and
        // `listenCollection` deliberately collapses identical queries onto
        // a single socket subscription while keeping one callback per
        // subscriber. Each push therefore woke N subscribers, and each of
        // them issued its own identical count. A table showing one relation
        // column fired one count per visible cell, on every update.
        //
        // The entry is dropped as soon as it settles, so this merges
        // concurrent calls only and never serves a cached total. The key
        // carries `?deleted=`, so a trash count never answers a live one.
        const key = basePath + "/count" + qs;
        const inflight = inflightCountsFor(transport);
        const existing = inflight.get(key);
        if (existing) return existing;

        // The verb `find()` would use for the same filters: a vector
        // search or a URL too long for a proxy goes as `POST …/count`, so
        // a count beside a `find()` that worked is not the request a
        // 431/414 refuses.
        const request = readWithParams<{ count: number }>(
            transport, `${basePath}/count`, `${basePath}/count`, countParams, serversWithoutCountRoute, deleted
        ).then((raw) => raw.count ?? 0);
        inflight.set(key, request);
        try {
            return await request;
        } finally {
            inflight.delete(key);
        }
    }

    const restoreField = (options?: RestoreOptions<M>): string => options?.field ?? DEFAULT_SOFT_DELETE_FIELD;

    const client: TableClient<M> = {
        find(params?: FindParams<M>): Promise<FindResult<M>> {
            return findRows(params);
        },

        trash: {
            find: (params?: FindParams<M>) => findRows(params, "only"),
            count: (params?: FindParams<M>) => countRows(params, "only"),
            // A restore is the update the soft-delete docs describe — the
            // field back to `null` — so it goes through `update()` and keeps
            // its headers, its verb and its answer.
            restore: (id: string | number, options?: RestoreOptions<M>) =>
                client.update(id, { [restoreField(options)]: null } as Partial<M>, options),
            restoreMany: (ids: (string | number)[], options?: RestoreOptions<M>) => {
                if (!Array.isArray(ids)) {
                    return Promise.reject(invalidBulkBody("trash.restoreMany expects an array of ids."));
                }
                const data = { [restoreField(options)]: null } as Partial<M>;
                return client.updateMany(ids.map((id) => ({ id, data })), options);
            },
            async purge(id: string | number, options?: WriteOptions) {
                await transport.request<void>(`${basePath}/${rowIdSegment(id)}?hard=true`, {
                    method: "DELETE",
                    ...writeHeaders(options)
                });
            },
            async purgeMany(ids: (string | number)[], options?: WriteOptions) {
                if (!Array.isArray(ids)) {
                    throw invalidBulkBody("trash.purgeMany expects an array of ids.");
                }
                if (ids.length === 0) return;
                await transport.request<void>(`${basePath}/bulk/delete?hard=true`, {
                    method: "POST",
                    body: JSON.stringify({ ids }),
                    ...writeHeaders(options)
                });
            }
        },

        // The pagination engine lives in `@corabase/common`, shared with the
        // in-process accessor: `iterate()` has to mean the same thing whichever
        // transport the caller happens to be holding.
        iterate(params?: IterateParams<M>) {
            return paginateFind<M>((p) => client.find(p), params, slug);
        },

        findAll(params?: FindAllParams<M>) {
            return collectAllPages<M>((p) => client.find(p), params, slug);
        },

        async findById(id: string | number, options?: ByIdReadOptions) {
            try {
                const meta: ResponseMeta = {};
                const raw = await transport.request<Record<string, unknown>>(
                    `${basePath}/${rowIdSegment(id)}${buildQueryString({ include: options?.include })}`,
                    { method: "GET" },
                    meta
                );
                if (!raw) return undefined;
                // An empty body reads as `{}`, and no row has no columns.
                if (Object.keys(raw).length === 0) throw unexpectedResponse(slug, "findById()", meta.status ?? 200, "a row");
                return withETag(raw as M, meta.etag);
            } catch (err) {
                if (err instanceof CorabaseApiError && err.status === 404) {
                    return undefined;
                }
                throw err;
            }
        },

        async get(id: string | number) {
            const row = await client.findById(id);
            if (row === undefined) {
                // 404 rather than a bespoke code: it is the same outcome the
                // transport would have surfaced, and row-level security makes
                // "no such row" and "not yours" the same answer on purpose.
                throw new CorabaseApiError(
                    `No record with id ${JSON.stringify(String(id))} in "${slug}".`,
                    { status: 404, code: "NOT_FOUND" }
                );
            }
            return row;
        },

        async create(data: Partial<M>, id?: string | number, options?: WriteOptions) {
            const body: Record<string, unknown> = { ...data };
            if (id !== undefined) {
                body.id = id;
            }
            const raw = await transport.request<Record<string, unknown>>(basePath, {
                method: "POST",
                body: JSON.stringify(body),
                ...writeHeaders(options)
            });
            return raw as M;
        },

        /**
         * Insert, or replace the row already occupying the conflict target.
         *
         * One statement server-side (`INSERT ... ON CONFLICT DO UPDATE`), so
         * unlike a `findById` followed by `create`-or-`update` it cannot lose
         * the race between the two.
         *
         * Sent as a one-row bulk write with `upsert: true`, which is what the
         * in-process accessor and the offline queue already send. It used to be
         * `POST /data/<slug>` with `?on_conflict=` only when a target was
         * named — and the route reads that POST without the parameter as the
         * plain insert a `create` is, so the documented default ("on the
         * primary key") never happened online: re-upserting an existing row
         * answered 409, while the same call succeeded offline and in a
         * function.
         */
        async upsert(data: Partial<M>, options?: UpsertOptions<M>) {
            const raw = await transport.request<{ data?: Record<string, unknown>[] } | undefined>(`${basePath}/bulk`, {
                method: "POST",
                body: JSON.stringify({
                    rows: [data],
                    upsert: true,
                    ...(options?.onConflict?.length ? { onConflict: options.onConflict } : {}),
                    ...(options?.where ? writeFilterBody({ where: options.where }) : {}),
                    ...(options?.ignoreDuplicates ? { ignoreDuplicates: true } : {})
                }),
                ...writeHeaders(options)
            }).catch((error: unknown) => {
                throw withoutBulkRowPrefix(error);
            });
            // With `returning: false` the bulk route answers the id, not the
            // row — and `create` resolves to nothing there, so this does too.
            // Under a conflict rule a stored row the rule kept is not in
            // `data`, and resolves to nothing as well.
            const row = options?.returning === false ? undefined : raw?.data?.[0];
            return row as M;
        },

        async createMany(
            data: Partial<M>[],
            options?: { upsert?: boolean; onConflict?: readonly string[]; where?: WhereFor<M>; ignoreDuplicates?: boolean } & WriteOptions
        ) {
            if (!Array.isArray(data)) {
                throw invalidBulkBody("createMany expects an array of records.");
            }
            if (data.length === 0) return [];

            const raw = await transport.request<{ data: Record<string, unknown>[] }>(`${basePath}/bulk`, {
                method: "POST",
                body: JSON.stringify({
                    rows: data,
                    ...(options?.upsert ? { upsert: true } : {}),
                    ...(options?.onConflict?.length ? { onConflict: options.onConflict } : {}),
                    ...(options?.where ? writeFilterBody({ where: options.where }) : {}),
                    ...(options?.ignoreDuplicates ? { ignoreDuplicates: true } : {})
                }),
                ...writeHeaders(options)
            });
            // With `returning: false` the server answers the ids rather than
            // the rows, and those are not `M`. Handing back `[]` is the honest
            // answer to "you said you did not want them": the alternative is a
            // typed array of objects that have one field.
            if (options?.returning === false) return [];
            return (raw.data || []) as M[];
        },

        /**
         * `PATCH`, the verb for a merge — `update(id, data: Partial<M>)` sends
         * only the keys the caller named and the server merges the rest.
         *
         * `PATCH` is the verb the OpenAPI spec names, so a spec-validating
         * gateway in front of the API sees the operation this sends. The
         * server also answers `PUT` on the same route, as a deprecated alias
         * marked `Deprecation: true` and left out of the spec; this client
         * never sends it.
         */
        async update(id: string | number, data: Partial<M> | UpdateValues<Partial<M>>, options?: WriteOptions) {
            const meta: ResponseMeta = {};
            const raw = await transport.request<Record<string, unknown>>(`${basePath}/${rowIdSegment(id)}`, {
                method: "PATCH",
                body: JSON.stringify(data),
                ...writeHeaders(options)
            }, meta);
            // The version this write produced, so `etagOf(updated)` chains
            // the next conditional write without reading the row back.
            return withETag(raw as M, meta.etag);
        },

        async updateMany(
            updates: { id: string | number; data: Partial<M> | UpdateValues<Partial<M>> }[],
            options?: WriteOptions
        ) {
            if (!Array.isArray(updates)) {
                throw invalidBulkBody("updateMany expects an array of { id, data } entries.");
            }
            if (updates.length === 0) return [];

            const raw = await transport.request<{ data: Record<string, unknown>[] }>(`${basePath}/bulk`, {
                method: "PATCH",
                body: JSON.stringify({ updates }),
                ...writeHeaders(options)
            });
            if (options?.returning === false) return [];
            return (raw.data || []) as M[];
        },

        /** `PATCH .../bulk` with `{ where, logical, data }`: one statement server-side. */
        async updateWhere(query: FilteredWriteParams<M>, data: Partial<M> | UpdateValues<Partial<M>>, options?: WriteOptions) {
            const raw = await transport.request<{ data: Record<string, unknown>[] }>(`${basePath}/bulk`, {
                method: "PATCH",
                body: JSON.stringify({ ...writeFilterBody(query), data }),
                ...writeHeaders(options)
            });
            if (options?.returning === false) return [];
            return (raw.data || []) as M[];
        },

        /** `POST .../bulk/delete` with `{ where, logical }`, for the reason `deleteMany` posts. */
        async deleteWhere(query: FilteredWriteParams<M>, options?: WriteOptions) {
            const raw = await transport.request<{ meta?: { deleted?: number } }>(`${basePath}/bulk/delete`, {
                method: "POST",
                body: JSON.stringify(writeFilterBody(query)),
                ...writeHeaders(options)
            });
            return raw?.meta?.deleted ?? 0;
        },

        async delete(id: string | number, options?: WriteOptions) {
            await transport.request<void>(`${basePath}/${rowIdSegment(id)}`, {
                method: "DELETE",
                // The only write on this surface that took no options at all,
                // so the one mutation a retry cannot make safe on its own — a
                // replayed delete answers 404, which an offline queue reads as
                // permanent failure — was also the one that could not carry a
                // key or a precondition.
                ...writeHeaders(options)
            });
        },

        /**
         * `POST .../bulk/delete`, not `DELETE .../bulk`.
         *
         * The honest verb would take the ids in a DELETE body, and that is the
         * one request shape the HTTP ecosystem handles unreliably: bodies on
         * DELETE are permitted but widely dropped by proxies and CDNs, and
         * several OpenAPI generators ignore `requestBody` on a DELETE
         * operation, so a generated client would send the request without its
         * ids. A backend deployed behind arbitrary ingress cannot take that
         * bet. Same reason `:batchDelete` exists in Google's API guidelines.
         */
        async deleteMany(ids: (string | number)[], options?: WriteOptions) {
            if (!Array.isArray(ids)) {
                throw invalidBulkBody("deleteMany expects an array of ids.");
            }
            if (ids.length === 0) return;

            await transport.request<void>(`${basePath}/bulk/delete`, {
                method: "POST",
                body: JSON.stringify({ ids }),
                ...writeHeaders(options)
            });
        },

        count(params?: FindParams<M>): Promise<number> {
            return countRows(params);
        },

        // Reactive reads. Without the offline layer there is no local database
        // to read from, so this is a fetch plus — when realtime is available —
        // the live subscription that keeps it current.
        observe(
            params: FindParams<M> | undefined,
            onResult: (result: LiveResult<M>) => void,
            onError?: (error: Error) => void,
            options?: ObserveOptions
        ) {
            let closed = false;
            // Two sources race into one callback: the one-shot fetch below and
            // the subscription beside it. Whichever resolves last used to win,
            // so a socket update that landed first was overwritten by the
            // fetch's older snapshot and stayed wrong until the next change.
            // `listenCollection` replays cached rows synchronously to a second
            // subscriber, so a second component observing the same query hit
            // that ordering every time.
            let liveDelivered = false;
            let signature: string | undefined;

            const deliver = (result: FindResult<M>, fromLive: boolean) => {
                if (closed) return;
                // Once the socket has spoken, the fetch issued alongside it is
                // older news — delivering it would move the app backwards.
                if (fromLive) liveDelivered = true;
                else if (liveDelivered) return;
                // The de-duplication `observe()` documents. Keyed on the rows
                // and the total, the same two things the offline layer keys on,
                // so both implementations mean the same thing by "changed".
                const next = `${result.meta?.total ?? ""}|${JSON.stringify(result.data)}`;
                if (signature !== undefined && next === signature) return;
                signature = next;
                onResult({ ...result, fromCache: false, hasPendingWrites: false, partial: false });
            };

            // `observe()` degrades to the single fetch below rather than
            // throwing, so it asks the capability question explicitly — the
            // method itself is always there now.
            const wantsLive = options?.realtime !== false && !isUnsupported(client.listen);

            // A query the live half would refuse is refused whole, and once.
            // Left to each half, an undefined filter value was reported twice
            // — by `find()` and again by `listen()` — and a cursor was served
            // once and then never kept current, which is not what this
            // promises.
            const refusal = wantsLive ? listenRefusal(params) : undefined;
            if (refusal) {
                queueMicrotask(() => {
                    if (!closed) onError?.(refusal);
                });
                return () => {
                    closed = true;
                };
            }

            // Subscribe first. A socket that already holds this query's rows —
            // another observer has the same subscription — replays them
            // synchronously, and then the fetch could only ever be dropped by
            // `deliver` above, after the server had run the query and its
            // count for it. Only when the socket has nothing yet does the fetch
            // go out, as the fast path to a first answer.
            const live = wantsLive
                ? client.listen(params, (result) => deliver(result, true), onError)
                : undefined;
            if (!liveDelivered) {
                client.find(params).then((result) => deliver(result, false)).catch((error) => {
                    if (!closed) onError?.(error as Error);
                });
            }
            return () => {
                closed = true;
                live?.();
            };
        },

        observeById(
            id: string | number,
            onResult: (row: M | undefined, meta: RowSnapshotMeta) => void,
            onError?: (error: Error) => void,
            options?: ObserveByIdOptions
        ) {
            let closed = false;
            let liveDelivered = false;
            let signature: string | undefined;

            // Same ordering and de-duplication rules as `observe`, for one row.
            const deliver = (row: M | undefined, fromLive: boolean) => {
                if (closed) return;
                if (fromLive) liveDelivered = true;
                else if (liveDelivered) return;
                const next = row === undefined ? "\u0000missing" : JSON.stringify(row);
                if (signature !== undefined && next === signature) return;
                signature = next;
                onResult(row, { fromCache: false, hasPendingWrites: false });
            };

            // Subscribe first, for the reason `observe` does: a replayed row
            // makes the fetch one whose answer would be dropped.
            const live = options?.realtime !== false && !isUnsupported(client.listenById)
                ? client.listenById(id, (row) => deliver(row, true), onError, byIdRead(options))
                : undefined;
            if (!liveDelivered) {
                client.findById(id, byIdRead(options)).then((row) => deliver(row, false)).catch((error) => {
                    if (!closed) onError?.(error as Error);
                });
            }
            return () => {
                closed = true;
                live?.();
            };
        },

        // Fluent builder instantiation
        where(columnOrCondition: string | LogicalCondition, operator?: WhereFilterOp, value?: unknown) {
            const builder = new SDKQueryBuilder<M>(client);
            if (typeof columnOrCondition === "object") {
                return builder.where(columnOrCondition);
            }
            return builder.where(columnOrCondition as keyof M & string, operator!, value as WhereValueFor<WhereFilterOp, M[keyof M & string]>);
        },
        orderBy(
            column: FieldPath<M> | ComputedSortField | RelationAggregateSort,
            direction?: "asc" | "desc",
            nulls?: NullsPlacement
        ) {
            return new SDKQueryBuilder<M>(client).orderBy(column, direction, nulls);
        },
        limit(count: number) {
            return new SDKQueryBuilder<M>(client).limit(count);
        },
        offset(count: number) {
            return new SDKQueryBuilder<M>(client).offset(count);
        },
        search(searchString: string, options?: { explain?: boolean }) {
            return new SDKQueryBuilder<M>(client).search(searchString, options);
        },
        vectorSearch(
            property: string,
            vector: number[],
            options?: { distance?: "cosine" | "l2" | "inner_product"; threshold?: number }
        ) {
            return new SDKQueryBuilder<M>(client).vectorSearch(property, vector, options);
        },
        include(...relations: (string | IncludeSpec)[]) {
            return new SDKQueryBuilder<M>(client).include(...relations);
        },
        fields(...columns: (FieldPath<M> | string)[]) {
            return new SDKQueryBuilder<M>(client).fields(...columns);
        },
        distinct(enabled?: boolean) {
            return new SDKQueryBuilder<M>(client).distinct(enabled);
        },
        after(cursor: string) {
            return new SDKQueryBuilder<M>(client).after(cursor);
        },

        /**
         * `count`/`sum`/`avg`/`min`/`max` over the matching rows, optionally
         * grouped — `GET /<table>/aggregate`.
         *
         * The REST route has served this since aggregates landed and the SDK
         * had no method for it, so the only way to reach it from a typed client
         * was to hand-build the URL. `findAll()` and a reduce is the thing this
         * exists to replace: wrong under a `limit`, unaffordable without one.
         */
        async aggregate(params: AggregateParams<M>): Promise<AggregateResult> {
            const qs = buildAggregateQueryString(params);
            const raw = await transport.request<{ data: AggregateRow[]; meta?: AggregateMeta }>(
                `${basePath}/aggregate${qs}`, { method: "GET" }
            );
            // The route pages a grouped aggregate like a listing — the list
            // default when no `limit` was sent — and says `hasMore`. Returning
            // `raw.data` alone dropped that, so a "sum by customer" over 300
            // customers came back as 50 with nothing to say it was cut off.
            // Non-enumerable, so the result is still just the rows to a spread
            // or a `JSON.stringify`.
            const rows: AggregateResult = raw.data || [];
            if (raw.meta) Object.defineProperty(rows, "meta", { value: raw.meta, enumerable: false });
            return rows;
        },

        /** Recompute a materialized view's rows — `POST /<table>/refresh`. */
        async refresh(options?: RefreshOptions): Promise<void> {
            await transport.request(`${basePath}/refresh`, {
                method: "POST",
                body: JSON.stringify({ concurrently: options?.concurrently === true })
            });
        },

        // `listen`/`listenById` are part of the contract, so they are always
        // here to call. Without a socket they are stubs that say why, rather
        // than absent properties every call site had to null-check — a check
        // that was indistinguishable from "does this transport support
        // realtime?", which is `isUnsupported()` and is what the admin panel
        // actually asks before choosing to poll instead.
        listen: unsupportedMethod(NO_SOCKET),
        listenById: unsupportedMethod(NO_SOCKET),
        listenCount: unsupportedMethod(NO_SOCKET)
    };

    if (ws) {
        client.listen = (params: FindParams<M> | undefined, onUpdate: (response: FindResult<M>) => void, onError?: (error: Error) => void) => {
            let active = true;
            // Refused before anything opens, and through `onError` — where the
            // server's own refusals of a subscription (a vector search, a limit
            // over the ceiling) arrive — rather than thrown into the effect
            // that called this.
            const refusal = listenRefusal(params);
            if (refusal) {
                queueMicrotask(() => {
                    if (active) onError?.(refusal);
                });
                return () => {
                    active = false;
                };
            }
            let lastUpdateId = 0;
            // The last total a `count()` actually returned. A later count that
            // fails says nothing about how big the table is, so it must
            // not be allowed to replace this with the length of one page.
            let lastKnownTotal: number | undefined;
            const window = resolveFindWindow(params);
            const unsub = ws.listenCollection(
                {
                    path: slug,
                    filter: params?.where,
                    // The group used to be dropped here, so a subscription
                    // filtered with `or(...)` was pushed every row instead.
                    logical: params?.logical,
                    limit: params?.limit,
                    // `offset` used to be stringified into `startAfter`, which
                    // is a cursor *row*, not a row count — so the server was
                    // handed "20" where it expected a keyset value, and the
                    // offset it does understand never arrived at all.
                    offset: window.driverOffset,
                    // `page` reaches the server as itself rather than being
                    // resolved into an offset here, so the server resolves the
                    // window once. A `page` with an `offset` never gets this
                    // far: `resolveFindWindow` above refuses the pair.
                    page: params?.page,
                    // The three a subscription could not ask for. A `listen()`
                    // is the same query as the `find()` beside it, so it takes
                    // the same parameters — and until it did, the two returned
                    // different row shapes for one query.
                    include: params?.include,
                    fields: params?.fields,
                    distinct: params?.distinct,
                    // The list form, so a multi-key sort reaches the socket
                    // whole. Indexing `[0]`/`[1]` here read a tuple-of-tuples as
                    // a field name and a direction, and a live subscription came
                    // back in a different order from the same query fetched.
                    orderBy: normalizeOrderBy(params?.orderBy),
                    searchString: params?.searchString,
                    searchExplain: params?.searchExplain,
                    // Forwarded so the SERVER can refuse it. `realtimeService`
                    // rejects a subscription carrying `vectorSearch` — a
                    // subscription is re-run on every matching write and
                    // nothing there computes distances — and the docs promise
                    // that refusal. Both producers hand-list their fields and
                    // both omitted this one, so the guard could not fire and
                    // `.vectorSearch(…).listen()` returned an ordinary
                    // `id DESC` listing with no `_distance` and no error.
                    vectorSearch: params?.vectorSearch
                },
                (incomingRows: Record<string, unknown>[], frameMeta?: CollectionUpdateMeta) => {
                    const currentUpdateId = ++lastUpdateId;
                    // What the server pages by when the caller names no limit.
                    // A hardcoded 20 here described a window the rows had not
                    // come from, and any app sizing its next request off
                    // `meta.limit` was told the wrong number.
                    const requestedLimit = window.limit;
                    const offset = window.offset;

                    // WS client already delivers flat rows — just cast
                    const rows = incomingRows as M[];

                    const emit = (total: number, hasMore: boolean, nextCursor?: string) => {
                        if (!active || currentUpdateId !== lastUpdateId) return;
                        onUpdate({
                            data: rows,
                            meta: {
                                total,
                                limit: frameMeta?.limit ?? requestedLimit,
                                offset: frameMeta?.offset ?? offset,
                                hasMore,
                                ...(nextCursor && { nextCursor })
                            }
                        });
                    };

                    // The frame's own metadata, when it carries any.
                    //
                    // Every push used to be followed by a `GET /count` from
                    // here — one extra round trip per write, per subscriber,
                    // forever, and a window in which the count and the rows
                    // described different states of the table. The server
                    // already knows the query; it counts beside the rows now,
                    // inside the same RLS-bound transaction that read them.
                    if (frameMeta && frameMeta.total !== undefined) {
                        lastKnownTotal = frameMeta.total;
                        emit(frameMeta.total, frameMeta.hasMore, frameMeta.nextCursor);
                        return;
                    }

                    // A frame whose count failed (`partial`), or a server too
                    // old to send `meta` at all. A count that failed is not
                    // evidence about the size of the table, so keep the
                    // last real answer.
                    if (lastKnownTotal !== undefined) {
                        emit(lastKnownTotal, offset + rows.length < lastKnownTotal, frameMeta?.nextCursor);
                        return;
                    }

                    // Nothing to go on yet. Ask once — and only once, on the
                    // first push of a subscription that has never had a total.
                    //
                    // A push that lands while the count is in flight bumps
                    // `lastUpdateId`, and `emit` drops the stale one, so the
                    // wait cannot deliver a total belonging to an older page.
                    client.count(params)
                        .then((total) => {
                            lastKnownTotal = total;
                            emit(total, offset + rows.length < total, frameMeta?.nextCursor);
                        })
                        .catch(() => {
                            // With no count to go on, the only defensible total
                            // is a lower bound: the rows on this page plus the
                            // ones paged past to reach them. Reporting
                            // `rows.length` claimed a table read at offset
                            // 10 held two rows.
                            emit(offset + rows.length, rows.length >= requestedLimit, frameMeta?.nextCursor);
                        });
                },
                onError
            );

            return () => {
                active = false;
                unsub();
            };
        };

        /**
         * The count as a subscription of its own: `countOnly` asks the server
         * to read no rows. One that predates it reads the single row
         * `limit: 1` asks for and counts as usual, and the frame's `meta`
         * answers either way. One that sends no `meta` at all is asked with
         * `count()` on each frame instead.
         */
        client.listenCount = (params: FindParams<M> | undefined, onCount: (total: number) => void, onError?: (error: Error) => void) => {
            let active = true;
            // The count of the rows `listen()` would stream, so refused where
            // `listen()` is: an `undefined` filter value would count rows the
            // caller never named.
            const refusal = undefinedFilterRefusal(params);
            if (refusal) {
                queueMicrotask(() => {
                    if (active) onError?.(refusal);
                });
                return () => {
                    active = false;
                };
            }
            let last: number | undefined;
            const emit = (total: number) => {
                if (!active || total === last) return;
                last = total;
                onCount(total);
            };
            const unsub = ws.listenCollection(
                {
                    path: slug,
                    filter: params?.where,
                    logical: params?.logical,
                    searchString: params?.searchString,
                    limit: 1,
                    countOnly: true
                },
                (_rows, meta) => {
                    if (typeof meta?.total === "number") emit(meta.total);
                    // `partial`: the count failed this time; the last total stands.
                    else if (!meta) client.count(params).then(emit).catch((error: unknown) => {
                        if (active) onError?.(error instanceof Error ? error : new Error(String(error)));
                    });
                },
                onError
            );
            return () => {
                active = false;
                unsub();
            };
        };

        client.listenById = (id: string | number, onUpdate: (data: M | undefined) => void, onError?: (error: Error) => void, options?: ByIdReadOptions) => {
            // `findById()` refuses an include whose filter holds an `undefined`
            // value; the frame would carry it as `null` and load the wrong rows.
            const refusal = undefinedFilterRefusal({ include: options?.include });
            if (refusal) {
                let active = true;
                queueMicrotask(() => {
                    if (active) onError?.(refusal);
                });
                return () => {
                    active = false;
                };
            }
            return ws.listenOne(
                {
                    path: slug,
                    id: String(id),
                    // The relations every frame loads. Without them a to-many
                    // relation was absent from each frame, and a form built on
                    // one saved it as empty.
                    ...(options?.include !== undefined ? { include: options.include } : {})
                },
                (row: Record<string, unknown> | null) => {
                    if (row) {
                        onUpdate(row as M);
                    } else {
                        onUpdate(undefined);
                    }
                },
                onError
            );
        };
    }

    return client;
}
