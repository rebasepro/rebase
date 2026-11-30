import {
    DEFAULT_LIST_LIMIT,
    FindAllParams,
    FindParams,
    FindResult,
    IterateParams,
    CorabaseClientError
} from "@corabase/types";
import { normalizeOrderBy } from "./sort-dialect";

/**
 * The pagination engine behind `iterate()` / `findAll()`.
 *
 * It lives here, above both transports, on purpose: the HTTP client and the
 * in-process accessor implement the same `SDKTableClient` contract, and a
 * helper written twice is a helper that drifts. Both call into this file, so
 * "the SDK paginates like *this*" has exactly one definition.
 *
 * Everything below is expressed in terms of a single `find(params)` function,
 * which is all either transport has to supply.
 */

/** Rows requested per page when the caller does not say. */
export const DEFAULT_PAGE_SIZE = 200;

/** Rows `findAll()` will materialise before it refuses to continue. */
export const DEFAULT_FIND_ALL_MAX_ROWS = 10_000;

/**
 * Requests one walk may make before it gives up on the server ever saying
 * `hasMore: false`. At the default page size that is two million rows — far
 * past any legitimate walk, and short of running forever.
 */
export const DEFAULT_MAX_PAGES = 10_000;

/** Why a pagination walk refused to continue. */
export type PaginationErrorCode =
    /** `findAll()` matched more rows than its ceiling allows. */
    | "max-rows"
    /** The walk made its maximum number of requests without the server finishing. */
    | "max-pages"
    /**
     * The server said there was another page but issued no cursor to reach it.
     *
     * A query whose ordering has no stored value to seek on — relevance — is the
     * case that produces this. Page it by offset instead.
     */
    | "cursor-missing"
    /** Two consecutive pages returned the same cursor, so the walk cannot advance. */
    | "cursor-stalled";

/**
 * Thrown when a walk stops for a reason the caller needs to know about.
 *
 * Every one of these is a case where the alternative would be silent: a
 * truncated array that looks complete, or a loop that never returns. Check
 * {@link code} to tell them apart.
 */
export class CorabasePaginationError extends Error {
    readonly code: PaginationErrorCode;

    constructor(code: PaginationErrorCode, message: string) {
        super(message);
        this.name = "CorabasePaginationError";
        this.code = code;
        // Keeps `instanceof` working when this is compiled down for an older
        // target, where extending a builtin otherwise loses the prototype.
        Object.setPrototypeOf(this, CorabasePaginationError.prototype);
    }
}

/**
 * What a read naming both `page` and `offset` is refused with — by the server
 * (400 `PAGE_WITH_OFFSET`) and, before any request, by every client.
 */
export const PAGE_WITH_OFFSET_MESSAGE = "`page` and `offset` describe the same window; send one.";

/** The one thing a transport has to provide to be paginated. */
export type PageFinder<M extends Record<string, unknown> = Record<string, unknown>> =
    (params: FindParams<M>) => Promise<FindResult<M>>;

/**
 * Resolve `limit`/`offset`/`page` into the window a read will actually use.
 *
 * Lives here, next to the walk, for the reason at the top of this file: every
 * transport has to mean the same thing by "page two". Four of them did not —
 * the REST layer strode by {@link DEFAULT_LIST_LIMIT}, the local-first
 * evaluator by {@link DEFAULT_PAGE_SIZE}, the in-process accessor by 20, and
 * the published type documented a fourth number. Pages that overlap or skip
 * rows are the mildest of those outcomes.
 *
 * `page` and `offset` together are refused with `PAGE_WITH_OFFSET`, as the
 * server refuses them: they name one window twice, and `page` used to win
 * silently over an `offset` the caller then never saw applied. `driverOffset`
 * is the value to hand a driver: it stays `undefined` when the caller named no
 * offset, because keyset pagination seeks with a `where` clause and must not
 * look like it is paging by offset.
 */
export function resolveFindWindow(
    params?: Pick<FindParams, "limit" | "offset" | "page">
): { limit: number; offset: number; driverOffset: number | undefined } {
    if (params?.page != null && params.offset != null) {
        throw new CorabaseClientError(PAGE_WITH_OFFSET_MESSAGE, { code: "PAGE_WITH_OFFSET" });
    }
    const limit = params?.limit ?? DEFAULT_LIST_LIMIT;
    const offset = params?.page != null
        ? Math.max(0, (params.page - 1) * limit)
        : (params?.offset ?? 0);
    return {
        limit,
        offset,
        driverOffset: params?.page != null ? offset : params?.offset
    };
}

function normalizePageSize(raw: number | undefined): number {
    if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_PAGE_SIZE;
    return Math.max(1, Math.floor(raw));
}

function normalizeMaxPages(raw: number | undefined): number {
    if (raw === undefined) return DEFAULT_MAX_PAGES;
    if (raw === Number.POSITIVE_INFINITY) return raw;
    if (!Number.isFinite(raw)) return DEFAULT_MAX_PAGES;
    return Math.max(1, Math.floor(raw));
}

function normalizeMaxRows(raw: number | undefined): number {
    if (raw === undefined) return DEFAULT_FIND_ALL_MAX_ROWS;
    if (raw === Number.POSITIVE_INFINITY) return raw;
    if (!Number.isFinite(raw)) return DEFAULT_FIND_ALL_MAX_ROWS;
    return Math.max(0, Math.floor(raw));
}

/**
 * Walk every row a query matches, yielding one row at a time and fetching the
 * next page only when the consumer asks for it.
 *
 * See {@link SDKTableClient.iterate} for the caller-facing contract,
 * including the offset-drift caveat and the `cursor` alternative.
 *
 * @param find   the transport's single-page read
 * @param params `find()` parameters minus the window, plus the walk options
 * @param label  the collection name, so an error says which walk failed
 */
export async function* paginateFind<M extends Record<string, unknown> = Record<string, unknown>>(
    find: PageFinder<M>,
    params?: IterateParams<M>,
    label = "table"
): AsyncGenerator<M, void, undefined> {
    const {
        pageSize,
        cursor,
        maxPages,
        // The window is the walk's, but where it starts is the caller's. Left
        // in `rest`, these rode along on every page beside the walk's own: a
        // caller's `after` went out next to `offset=0`, which the server
        // refuses outright (CURSOR_WITH_OFFSET), and a caller's `offset` was
        // overwritten by that `0`, so the walk silently started over from the
        // top. `IterateParams` omits `offset` and `page`, but the query builder
        // hands its whole state to `iterate()`, `.offset(40)` included.
        after: startAfter,
        offset: startOffset,
        page: startPage,
        ...rest
    } = (params ?? {}) as IterateParams<M> & Pick<FindParams<M>, "offset" | "page">;

    // No page of a walk is counted. Nothing it returns carries a total —
    // `iterate()` yields rows, `findAll()` an array — and `hasMore`, the one
    // thing it reads off `meta`, does not need one: without a count the read
    // asks for one row past the page. The count is most of what a list read
    // costs on a large table (1.8 s of a 100k-row walk's SQL, 26 ms without).
    // A caller's own `count` is overridden for the same reason.
    const findParams = { ...rest, count: "none" } as FindParams<M>;
    const size = normalizePageSize(pageSize);
    const pageCap = normalizeMaxPages(maxPages);

    // ── Cursor (keyset) setup ────────────────────────────────────────────────
    //
    // The walk no longer builds a keyset of its own. It used to: a `>`/`<` on
    // one column, expressed as an extra `where`, which threw on any multi-key
    // sort ("keyset pagination advances along a single column") and dropped
    // every row whose sort value was NULL, because `> value` answers *unknown*
    // against NULL. The driver has had a NULL-correct multi-key comparison all
    // along and nothing over HTTP could reach it.
    //
    // So this is now a *request* for seeking, not an implementation of it: the
    // server issues `meta.nextCursor` and the walk hands it back as `after`.
    // Multi-key sorts and nullable keys work because the comparison is the
    // driver's, and there is one of it.
    //
    // A caller's own `after` is a request for seeking too: it is a cursor
    // issued for this query's sort, so the walk continues from it by the same
    // handoff.
    const seekRequested = (cursor !== undefined && cursor !== null) || !!startAfter;
    if (cursor !== undefined && cursor !== null) {
        // A named column still means "sort by this and seek along it", which is
        // what every existing caller wrote. It is an `orderBy` now rather than
        // a second pagination mode — the seeking itself needs no column named,
        // since the cursor carries whatever keys the sort used.
        const field = typeof cursor === "string" ? cursor : cursor.field;
        const requested = (typeof cursor === "object" && cursor !== null) ? cursor.direction : undefined;
        const explicit = normalizeOrderBy(findParams.orderBy);
        // An explicit `orderBy` wins and the named column is redundant, not
        // wrong: seeking follows whatever the query is sorted by, so there is
        // no longer a mismatch to refuse.
        if (!explicit) {
            findParams.orderBy = [field, requested ?? "asc"] as FindParams<M>["orderBy"];
        }
    }

    // `page` counts in pages of this walk's size, by the one rule every read
    // resolves it with.
    let offset = resolveFindWindow({ limit: size, offset: startOffset, page: startPage }).offset;
    let pages = 0;
    let after: string | undefined = startAfter || undefined;

    // ── The default walk seeks too, whenever the server lets it ─────────────
    //
    // A walk nobody asked to seek still continues from `meta.nextCursor` when a
    // page carries one. Advancing `offset` instead made every request skip
    // `offset` rows in the database before reading the next page, so the walk
    // cost grew with the square of the collection: 4.5 s of SQL for 100k rows
    // where seeking is 1.8 s — and the order is the same, because the cursor
    // is the server's, built over the very sort the offset pages used.
    //
    // Where no cursor comes — relevance, a vector search, a distinct read, a
    // server that predates cursors — it pages by offset exactly as before, from
    // the position it has reached (`offset` keeps counting rows either way).
    // `after` and `offset` never go out together: the server refuses that
    // (`CURSOR_WITH_OFFSET`). Only an explicit `cursor`/`after` walk treats a
    // missing or stalled cursor as an error; this one never promised to seek.
    let seekingByServerCursor = false;

    for (;;) {
        if (pages >= pageCap) {
            throw new CorabasePaginationError(
                "max-pages",
                `Iterating "${label}" made ${pages} requests without the server reporting the end of ` +
                `the table. Stopping rather than looping forever — raise \`maxPages\` if the walk ` +
                `is genuinely this long, or check that the backend sets \`meta.hasMore\`.`
            );
        }

        const pageParams: FindParams<M> = { ...findParams, limit: size };
        if (seekRequested) {
            if (after) pageParams.after = after;
        } else if (seekingByServerCursor && after) {
            pageParams.after = after;
        } else {
            pageParams.offset = offset;
        }

        const page = await find(pageParams);
        pages += 1;

        const rows = page?.data ?? [];
        // A page with nothing on it always ends the walk, whatever the server
        // claims about `hasMore` — there is no cursor to advance and no offset
        // that would ever move past it.
        if (rows.length === 0) return;

        for (const row of rows) {
            yield row;
        }

        // The server is the only authority on whether more rows exist. Never
        // infer it from `rows.length >= size`: a last page that happens to be
        // exactly full is indistinguishable from a middle one, and guessing
        // there drops every row after it.
        if (page?.meta?.hasMore !== true) return;

        if (seekRequested) {
            const next = page.meta.nextCursor;
            if (!next) {
                throw new CorabasePaginationError(
                    "cursor-missing",
                    `Cannot seek past the last row of "${label}": the server reported another page but ` +
                    `issued no cursor for it. An ordering with no stored value to compare against — ` +
                    `relevance (\`_score\`) — cannot key a cursor. Drop \`cursor\` to page by offset.`
                );
            }
            if (next === after) {
                throw new CorabasePaginationError(
                    "cursor-stalled",
                    `Iterating "${label}" is stuck: two pages in a row ended on the same cursor, so the ` +
                    `walk cannot advance. Continuing would loop forever. Page by offset instead, or ` +
                    `report this — a cursor that does not move is a server-side bug.`
                );
            }
            after = next;
        } else {
            // Advance by what actually arrived, not by the page size: a server
            // free to return fewer rows than asked for would otherwise leave a
            // hole in the walk. Counted on seeked pages too, so a fallback to
            // offset resumes exactly where the walk has got to.
            offset += rows.length;
            const next = page.meta.nextCursor;
            // A cursor equal to the one just sent cannot advance the walk;
            // offset still can.
            seekingByServerCursor = !!next && next !== after;
            after = seekingByServerCursor ? next : undefined;
        }
    }
}

/**
 * {@link paginateFind}, collected into an array under a ceiling.
 *
 * See {@link SDKTableClient.findAll}.
 */
export async function collectAllPages<M extends Record<string, unknown> = Record<string, unknown>>(
    find: PageFinder<M>,
    params?: FindAllParams<M>,
    label = "table"
): Promise<M[]> {
    const { maxRows, ...rest } = (params ?? {}) as FindAllParams<M> & Record<string, unknown>;
    const cap = normalizeMaxRows(maxRows as number | undefined);

    const out: M[] = [];
    for await (const row of paginateFind<M>(find, rest as IterateParams<M>, label)) {
        out.push(row);
        if (out.length > cap) {
            throw new CorabasePaginationError(
                "max-rows",
                `findAll("${label}") matched more than ${cap} rows. Returning the first ${cap} would ` +
                `look like the whole answer and quietly not be one, so this throws instead. Raise ` +
                `\`maxRows\` if you meant to load them all, or stream with \`iterate()\`.`
            );
        }
    }
    return out;
}

/**
 * Build the `iterate` / `findAll` pair for one collection from its `find`.
 *
 * Both transports call this, which is what keeps the two implementations from
 * being two implementations.
 */
export function createPaginationHelpers<M extends Record<string, unknown> = Record<string, unknown>>(
    find: PageFinder<M>,
    label: string
): {
    iterate: (params?: IterateParams<M>) => AsyncIterableIterator<M>;
    findAll: (params?: FindAllParams<M>) => Promise<M[]>;
} {
    return {
        iterate: (params?: IterateParams<M>) => paginateFind<M>(find, params, label),
        findAll: (params?: FindAllParams<M>) => collectAllPages<M>(find, params, label)
    };
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabasePaginationError` in 0.39. */
export { CorabasePaginationError as RebasePaginationError };
