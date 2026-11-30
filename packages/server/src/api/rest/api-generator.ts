import { Hono, type Context, type MiddlewareHandler } from "hono";
import { AuthAdapter, DataDriver, JUNCTION_PIVOT_KEY, scopeGrants, type RelationDescriptor, type RowPrecondition, type TableDescriptor, type UserCreationFinalizeResult, type UserCreationPrepareResult } from "@rebasepro/types";
import { QueryOptions, HonoEnv } from "../types";
import { ApiError } from "../errors";
import { hostEnv } from "../../utils/host";
import { parseQueryOptions, orderByEntriesToTuples, parseAggregateSelect, parseGroupBy, parseWriteFilter, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, type ListLimitOptions } from "./query-parser";
import { apiHiddenKeys, COMPOSITE_ID_SEPARATOR, cursorToStartAfter, isSoftDeleteRestore, pivotTable, relationOf } from "@rebasepro/common";
import { isObject } from "@rebasepro/utils";
import { assertNoHiddenAggregateNames, assertQueryFieldsReadable, assertReadableFields, requestViewer } from "./field-access-query";
import { assertRelationReadScopes, assertRelationWriteScopes, narrowedScopes } from "./relation-scopes";
import { assertJunctionWritable, assertKnownWriteFields, assertWriteRequestValid, assertWriteValuesValid, projectResponseFields } from "./write-validation";
import { assertFieldOpsValid, assertNoFieldOpsOnCreate } from "./field-ops";
import { resolveConflictTarget } from "./conflict-target";
import { assertNestedWriteAllowed, type NestedWriteKind } from "./nested-write-access";
import { ETAG_HEADER, IF_MATCH_HEADER, assertIfMatch, rowETag } from "./etag";
import { assertRefsResolvable, containsBatchRef, parseBatchBody, type ParsedBatchOperation } from "./batch";
import { httpMethodToOperation, type DataOperation } from "../../auth/api-keys/http-operation";
import { refuseSimulatedWrite } from "../../auth/simulation-read-only";
import {
    assertNoUserUpsert,
    assertUserCreationBodyValid,
    completeUserCreations,
    createUserThroughAuthTable,
    createsUsers,
    deletingAuthTableUsers,
    isAuthTable,
    prepareAuthTableUpdates,
    prepareUserCreations,
    type UserCreatingAdapter
} from "./auth-table-writes";
import { servedTables, type RestTables, type ServedTable, type TableLookup } from "./served-table";
import type { FieldViewer } from "@rebasepro/common";
import {
    createIdempotencyStore,
    IDEMPOTENCY_HEADER,
    requestFingerprint,
    type IdempotencyStore
} from "./idempotency";
import { HARD_DELETE_QUERY_PARAM, parseHardDelete } from "./soft-delete-params";
import { queryDictFromBody } from "./query-body";

/**
 * Parse a JSON request body for a create/update. An empty body yields `{}`
 * (a valid "no explicit fields" write), but a **malformed** body throws a 400
 * rather than being silently swallowed to `{}` — which would turn bad input
 * into an unintended empty write.
 *
 * So does valid JSON that is not an object. Every body this API takes is one —
 * a row, or an envelope around rows — and the cast used to let anything
 * through: `null` reached the validators and threw a TypeError, a 500 for the
 * caller's mistake, while `42` or `true` passed them and was handed to the
 * driver as a row's values.
 */
async function parseJsonBody(c: Context<HonoEnv>): Promise<Record<string, unknown>> {
    const raw = await c.req.text();
    if (!raw || raw.trim() === "") return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw ApiError.badRequest("Invalid JSON body");
    }
    if (!isObject(parsed)) {
        const got = parsed === null ? "null" : Array.isArray(parsed) ? "an array" : `a ${typeof parsed}`;
        throw ApiError.badRequest(`The request body must be a JSON object, not ${got}.`);
    }
    return parsed;
}

/**
 * Whether the caller asked not to be sent the row back.
 *
 * RFC 7240's `Prefer: return=minimal`. Every write on this API answers with the
 * full row, which is the right default — it carries what the *server* decided,
 * a serial id, an `autoValue` stamp, whatever `beforeSave` rewrote — and the
 * wrong one for an import, where it is a row serialisation and (on Postgres) a
 * read-back per written row, thrown away on arrival.
 *
 * A preference, not an instruction: a server is free to ignore it, so a client
 * cannot depend on the 204 without checking. `Preference-Applied` on the
 * response is how it finds out, and this API always applies it.
 */
function prefersMinimal(c: Context<HonoEnv>): boolean {
    const header = c.req.header("Prefer");
    if (!header) return false;
    return header
        .split(",")
        .some((part) => part.trim().toLowerCase().replace(/\s*=\s*/, "=") === "return=minimal");
}

/**
 * The `204` a minimal write answers with, saying that it honoured the ask.
 * Built on the context, so a header the route set (a `PATCH`'s `ETag`) is
 * kept: the version a write produced is not part of the body it leaves out.
 */
function minimalResponse(c: Context<HonoEnv>): Response {
    return c.body(null, 204, { "Preference-Applied": "return=minimal" });
}

/**
 * What a minimal *bulk* answer carries: the ids, and nothing else.
 *
 * A 204 would be the symmetric answer and is the wrong one here. On a create
 * the id is the one thing the caller cannot compute — it is the server's to
 * assign — so a batch import that discarded them would have to re-read the
 * table by some natural key to find out what it just wrote, which is more work
 * than the rows it was trying not to receive.
 *
 * A single key comes back as the scalar; a composite key as an object of its
 * columns, because there is no correct way to flatten two columns into one
 * value that a caller could then use as an address.
 */
function rowIdentity(row: Record<string, unknown>, table: TableDescriptor): unknown {
    const keys = table.primaryKey;
    if (keys.length === 0) return null;
    if (keys.length === 1) return row[keys[0]] ?? null;
    return Object.fromEntries(keys.map(key => [key, row[key] ?? null]));
}

/**
 * Refuse an address with the wrong number of parts for a table's key.
 *
 * A table keyed on `(agency_id, id)` is addressed as `<agency_id>:::<id>`.
 * Given `/proposals/p1`, the parts did not match, the read found nothing, and
 * the answer was the 404 that says the row "may be hidden from this caller by
 * row-level security", which sent the caller to the policies. Exported for
 * the test.
 */
export function assertKeyAddress(table: Pick<TableDescriptor, "slug" | "primaryKey">, id: string): void {
    const keys = table.primaryKey;
    if (keys.length < 2) return;
    const parts = id.split(COMPOSITE_ID_SEPARATOR).length;
    if (parts === keys.length) return;
    throw new ApiError(
        400,
        "COMPOSITE_KEY_ADDRESS",
        `'${table.slug}' has a composite key (${keys.join(", ")}), and '${id}' names ${parts} of its ${keys.length} parts. ` +
        `Address a row as /${table.slug}/${keys.map(key => `<${key}>`).join(COMPOSITE_ID_SEPARATOR)}, each part URL-encoded.`,
        { collection: table.slug, primaryKey: keys }
    );
}

/**
 * A live key presented on a different request than the one it was claimed for.
 *
 * Refused rather than replayed, because the replay is the dangerous answer: a
 * delete sent under the key of an earlier create used to be handed the create's
 * `200` and its rows, so the caller saw a success for rows that are still
 * there. A `422` names the mistake instead — the key is well-formed, the
 * request is not repeatable under it.
 */
function idempotencyKeyReused(key: string): ApiError {
    return new ApiError(
        422,
        "IDEMPOTENCY_KEY_REUSED",
        `Idempotency-Key '${key}' was already used for a different request. ` +
        "A key names one write: use a new key for each distinct request, and re-send " +
        "the identical request to replay its answer."
    );
}

/**
 * A nested path — `authors/1/posts`, `authors/1/posts/2/comments` — resolved
 * to what it addresses.
 */
interface NestedPath {
    /**
     * The path to hand the driver: the caller's, with its first segment spelled
     * as the table's slug. The driver then resolves the table this route
     * resolved, rather than re-deriving it from a spelling.
     */
    path: string;
    /**
     * Every table the path passes through, root first. The last is the one the
     * path addresses — whose rows it reads and writes.
     */
    chain: ServedTable[];
    /** The relation the path's last relation segment names, on the table before the last. */
    relation: RelationDescriptor;
}

/**
 * The row a single-row write addresses, as its route found it.
 *
 * `/comments/7` and `/posts/1/comments/7` address the same kind of row — a row
 * of `comments` — two ways, and a write to it is one operation whichever way
 * it arrived: the same body checks, the same `If-Match`, the same
 * `Idempotency-Key`, the same answer. It was two pipelines, and the nested one
 * re-listed two of the root's checks by hand and skipped the rest.
 */
export interface RowAddress {
    /** The table the row belongs to: what a body is checked against and an `ETag` computed for. */
    served: ServedTable;
    /**
     * The path the driver reads and writes at: the table's own, or a nested
     * one, which the driver resolves and scopes to its parent row.
     */
    path: string;
    /** What a 404 calls the address. */
    name: string;
}
/**
 * The link columns of the junction a relation of `owner` reaches through, as
 * a table, or `undefined` when it is not a `manyToMany` carrying `pivot`
 * columns.
 */
function junctionTableFor(owner: TableDescriptor, relation: RelationDescriptor): TableDescriptor | undefined {
    if (relation.kind !== "manyToMany" || relation.through.pivot.length === 0) return undefined;
    return pivotTable(owner, relation);
}

/**
 * Lightweight REST API generator that leverages existing Corabase DataDriver.
 * Supports `include` query parameter for eager-loading relations via Drizzle.
 */
/** Rows accepted by a single POST /<collection>/bulk. See `maxBulkRows`. */
export const DEFAULT_MAX_BULK_ROWS = 1000;

export class RestApiGenerator {
    /** Every served table: its descriptor for the routes' decisions, its collection for the driver. */
    private served: ServedTable[];
    /** Any table's descriptor by slug: what a relation's target names. */
    private lookup: TableLookup;
    private router: Hono<HonoEnv>;
    private driver: DataDriver;
    private maxBulkRows: number;
    private listLimits: ListLimitOptions;

    private authAdapter?: AuthAdapter;

    constructor(
        /** The tables to serve; see {@link RestTables}. */
        tables: RestTables,
        driver: DataDriver,
        authAdapter?: AuthAdapter,
        maxBulkRows: number = DEFAULT_MAX_BULK_ROWS,
        listLimits: ListLimitOptions = {},
        /**
         * `provision: false` is a backend that changes nothing in its database:
         * the idempotency-key table is used if it is there, never created.
         */
        storeOptions: { provision?: boolean } = {}
    ) {
        const { served, lookup } = servedTables(tables);
        this.served = served;
        this.lookup = lookup;
        this.driver = driver;
        this.authAdapter = authAdapter;
        this.maxBulkRows = maxBulkRows;
        this.provision = storeOptions.provision;
        this.listLimits = {
            defaultLimit: listLimits.defaultLimit ?? DEFAULT_LIST_LIMIT,
            maxLimit: listLimits.maxLimit ?? MAX_LIST_LIMIT
        };
        this.router = new Hono<HonoEnv>();
    }

    /**
     * Built on first use rather than in the constructor: it probes the driver
     * for SQL support and creates a table, and most requests never send a key.
     */
    private idempotencyStore?: IdempotencyStore | null;
    private readonly provision: boolean | undefined;
    private idempotency(): IdempotencyStore | undefined {
        this.idempotencyStore ??= createIdempotencyStore(this.driver, { provision: this.provision }) ?? null;
        return this.idempotencyStore ?? undefined;
    }

    /**
     * Parse request query params into QueryOptions, applying this generator's
     * list-pagination bounds (default page size + hard max limit) so no read
     * path can be tricked into buffering an entire table into memory.
     */
    private parseQuery(
        queryDict: Record<string, unknown>,
        /**
         * The collection this query reads and the caller reading it, so a
         * `where`, `orderBy` or `fields` naming a field their roles cannot read
         * is refused here rather than answered. Optional only for the one route
         * that resolves its collection *after* parsing (see `_batch`).
         */
        access?: { table: TableDescriptor; c: Context<HonoEnv> }
    ): QueryOptions {
        const options = parseQueryOptions(queryDict, this.listLimits, access && {
            table: access.table,
            lookup: this.lookup,
            viewer: requestViewer(access.c)
        });
        // Every table the read reaches through a relation — an include, a
        // filter path, a relation-aggregate sort — is a table a narrowed
        // credential must hold `data:read` for, as the nested routes require
        // of every table on their path.
        if (access) {
            assertRelationReadScopes(narrowedScopes(access.c), options, access.table, this.lookup);
        }
        return options;
    }

    /**
     * `parseWriteFilter`, plus the narrowed-credential check of every table
     * the filter reaches through a relation path (`author.email`): a filtered
     * write reads the rows it matches, so its filter is a read.
     */
    private parseScopedWriteFilter(
        c: Context<HonoEnv>,
        body: { where?: unknown; logical?: unknown },
        table: TableDescriptor
    ): ReturnType<typeof parseWriteFilter> {
        const parsed = parseWriteFilter(body, { table, lookup: this.lookup, viewer: requestViewer(c) });
        assertRelationReadScopes(narrowedScopes(c), { where: parsed.filter, logical: parsed.logical }, table, this.lookup);
        return parsed;
    }



    /**
     * Generate REST routes using existing DataDriver
     */
    generateRoutes(): Hono<HonoEnv> {
        this.nameTheCollection();

        // Before the per-collection routes, so `_batch` can never be read as a
        // collection slug — the same ordering `/bulk` relies on one level down.
        this.createBatchRoute();

        this.served.forEach(served => {
            this.createTableRoutes(served);
        });

        // Catch-all routes for subcollection paths like
        // /authors/111094/posts  and  /authors/111094/posts/43
        // The DataDriver already knows how to resolve nested relation paths.
        this.createSubcollectionRoutes();

        // Last, so it only ever sees what nothing above matched.
        this.createUnmatchedRoute();

        return this.router;
    }

    /**
     * `POST /api/data/_batch` — writes across collections, as one transaction.
     *
     * `/bulk` is one collection at a time, which is the wrong shape for the
     * writes that most need to be atomic: an order and its line items, a user
     * and their membership row, a document and its audit entry. Sent as
     * separate requests those half-succeed, and the recovery — read back, work
     * out which half landed, undo it — is code nobody writes and everybody
     * needs.
     *
     * Underscored so it cannot collide with a collection: a slug is a table
     * name and Postgres identifiers do not start with one, so `_batch` is a
     * name no `db push` can produce.
     *
     * Every operation is checked before the transaction opens — shape, unknown
     * collections, unknown fields, value constraints, field operations,
     * conflict targets, forward `$ref`s — because a batch is all-or-nothing and
     * finding a typo at operation 40 costs the rollback of the 39 writes before
     * it. Inside, each operation runs the pipeline its single-row route runs:
     * the same callbacks, the same row-level security, as the same role.
     */
    private createBatchRoute(): void {
        const bySlug = new Map(this.served.map(served => [served.table.slug, served]));
        const knownTables = new Set(bySlug.keys());

        this.router.post("/_batch", async (c) => {
            const driver = this.getScopedDriver(c);
            const body = await parseJsonBody(c) as { operations?: unknown };

            const operations = parseBatchBody(body, {
                knownTables,
                // The same cap as a bulk write, and for the same reason: one
                // batch is one transaction and holds its locks for the whole of
                // it, so an unbounded one is a self-inflicted outage.
                maxOperations: this.maxBulkRows
            });
            if (operations.length === 0) {
                return c.json({ data: [], meta: { operations: 0 } });
            }
            assertRefsResolvable(operations);

            if (!driver.batchWrite) {
                throw ApiError.badRequest(
                    "This backend's data driver does not support cross-table batches. " +
                    "Send the writes as separate requests, or per-table /bulk calls.",
                    "BATCH_UNSUPPORTED"
                );
            }

            // A permission per operation, against the collection that operation
            // names — not one check for the request. A key scoped to write
            // `orders` and nothing else must not be able to reach `users`
            // because the two travelled in one body.
            // One viewer for the whole body: a batch is one request from one
            // caller, whatever collections it names.
            const batchViewer = requestViewer(c);
            // The creates on the auth collection: user creations, whose rows
            // the adapter prepares and whose credentials it delivers.
            const userCreations: { index: number; adapter: UserCreatingAdapter; served: ServedTable }[] = [];
            operations.forEach((operation, index) => {
                this.enforceApiKeyPermission(
                    { get: c.get, req: { method: operation.op === "delete" ? "DELETE" : "POST" } },
                    operation.table,
                    operation.op === "delete" ? "delete" : "write"
                );
                const served = bySlug.get(operation.table)!;
                const table = served.table;
                if (operation.op === "upsert") assertNoUserUpsert(this.authAdapter, table, `Operation ${index}`);
                this.assertNoUserAdministrationRef(table, operation, index);
                if (!operation.values) return;
                assertRelationWriteScopes(narrowedScopes(c), operation.values, table, this.lookup);
                if (operation.op === "create" && createsUsers(this.authAdapter, table)) {
                    // A user creation, as on `POST /users`: what it consumes,
                    // `password` included, is the adapter's to say.
                    assertUserCreationBodyValid(this.authAdapter, served, operation.values, batchViewer, undefined, this.lookup);
                    assertNoFieldOpsOnCreate(operation.values, `Operation ${index}`, table);
                    userCreations.push({ index, adapter: this.authAdapter, served });
                    return;
                }
                assertKnownWriteFields(operation.values, table, { viewer: batchViewer, relatedTables: this.lookup });
                // A create or an upsert may insert, so `required` holds for it,
                // as it does on `POST` and `POST /bulk` — here, before the
                // transaction opens, rather than as the INSERT's NOT NULL error
                // after the operations before it have written.
                assertWriteValuesValid(operation.values, table, {
                    status: operation.op === "update" ? undefined : "new"
                });
                if (operation.op === "update") {
                    assertFieldOpsValid(operation.values, table, { operationIndex: index });
                } else {
                    // A create or an upsert may insert, so there is no stored
                    // value for an operation to act on.
                    assertNoFieldOpsOnCreate(operation.values, `Operation ${index}`, table);
                }
                if (operation.op === "upsert") {
                    operation.onConflict = resolveConflictTarget(
                        operation.onConflict,
                        table,
                        { where: `Operation ${index}` }
                    );
                }
            });

            const execute = async () => {
                // The auth collection's updates and deletes are user
                // administration, as on its own routes: checked together,
                // before the transaction opens.
                const userUpdates: ParsedBatchOperation[] = [];
                const userDeletes: string[] = [];
                let usersTable: TableDescriptor | undefined;
                for (const operation of operations) {
                    const table = bySlug.get(operation.table)!.table;
                    if (!isAuthTable(table) || operation.id === undefined) continue;
                    usersTable = table;
                    if (operation.op === "update" && operation.values) userUpdates.push(operation);
                    if (operation.op === "delete") userDeletes.push(String(operation.id));
                }
                if (usersTable && userUpdates.length > 0) {
                    const prepared = await this.prepareUserUpdates(usersTable, userUpdates.map(operation => ({
                        uid: String(operation.id),
                        values: operation.values!
                    })));
                    userUpdates.forEach((operation, index) => { operation.values = prepared[index]; });
                }
                const creations: UserCreationPrepareResult[] = [];
                const written = await this.deletingUsers(usersTable, userDeletes, async () => {
                    // The user creations' own step (a create hook among it)
                    // last, once every check that can refuse the batch has.
                    for (const creation of userCreations) {
                        const operation = operations[creation.index];
                        const [prepared] = await prepareUserCreations(creation.adapter, creation.served, [operation.values!], batchViewer);
                        operation.values = prepared.values;
                        creations.push(prepared);
                    }
                    return driver.batchWrite!({
                        operations: operations.map((operation: ParsedBatchOperation) => ({
                            op: operation.op,
                            path: operation.table,
                            id: operation.id,
                            values: operation.values,
                            onConflict: operation.onConflict,
                            ref: operation.ref
                        }))
                    });
                });
                // After the commit, so a batch that rolled back invites nobody.
                const deliveries = new Map<number, UserCreationFinalizeResult>();
                for (const [position, creation] of userCreations.entries()) {
                    const [delivery] = await completeUserCreations(
                        creation.adapter, [creations[position]], [written[creation.index] ?? {}]
                    );
                    deliveries.set(creation.index, delivery);
                }
                return {
                    data: written.map((row, index) => (row
                        ? { ...(this.formatResponse(row) as Record<string, unknown>), ...deliveries.get(index) }
                        : null)),
                    meta: { operations: written.length }
                };
            };
            const respond = (result: unknown) => {
                // A batch that creates users answers in full and is never
                // replayed, as `POST /users` is: its temporary passwords are
                // shown once. See `createUsers`.
                if (!prefersMinimal(c) || userCreations.length > 0) return c.json(result);
                const rows = ((result as { data?: unknown })?.data ?? []) as (Record<string, unknown> | null)[];
                c.header("Preference-Applied", "return=minimal");
                return c.json({
                    data: rows.map((row, index) =>
                        row ? rowIdentity(row, bySlug.get(operations[index].table)!.table) : null),
                    meta: (result as { meta?: unknown })?.meta
                });
            };
            return userCreations.length > 0
                ? respond(await execute())
                : this.runIdempotent(c, body, execute, respond);
        });
    }

    /**
     * Refuse a `$ref` in what the auth adapter judges about a batch's update or
     * delete of a user.
     *
     * The adapter's user administration — the last administrator stays one,
     * `beforeUserDelete` may veto, an email is stored normalized and not taken
     * by another account, the sessions end with the account — runs before the
     * transaction opens, on the uid and the values as sent. A `$ref` is resolved
     * only inside the transaction, so those checks would be asked about the
     * marker: `{ "op": "delete", "collection": "users", "id": { "$ref": "x.uid" } }`
     * reads to them as the user `[object Object]` and passes every one, while
     * the driver deletes whichever account the reference resolves to — the last
     * administrator included, with the veto never asked and that user's
     * sessions left alive. So such an operation is refused before anything runs.
     */
    private assertNoUserAdministrationRef(
        table: TableDescriptor,
        operation: ParsedBatchOperation,
        index: number
    ): void {
        if (!isAuthTable(table)) return;
        const judged = operation.op === "delete"
            ? !!this.authAdapter?.prepareUserDeletions || !!this.authAdapter?.finalizeUserDeletions
            : operation.op === "update" && !!this.authAdapter?.prepareUserUpdates;
        if (!judged) return;
        if (!containsBatchRef(operation.id) && !(operation.op === "update" && containsBatchRef(operation.values))) return;
        throw ApiError.badRequest(
            `Operation ${index}: an ${operation.op} on table "${table.slug}", whose rows are the users, cannot carry a ` +
            "`$ref`. Its user-administration checks run before the batch's transaction opens, where a reference is " +
            "not yet a value. Name the user and the values directly.",
            "INVALID_BATCH_REF"
        );
    }

    /**
     * Refuse a filtered write on the collection whose rows are the users.
     *
     * A user update or delete runs administration checks per user before the
     * write's transaction opens (the last administrator, sessions to end), and
     * a filter does not name the users until it runs. Name them: `updateMany`
     * and `deleteMany` with their ids.
     */
    private assertNoFilteredUserWrite(table: TableDescriptor): void {
        if (!isAuthTable(table)) return;
        throw ApiError.badRequest(
            `Table "${table.slug}" holds the users, whose updates and deletes are checked user by user before they run. ` +
            "A filter names no user until it runs: read the users, then update or delete them by id.",
            "FILTERED_USER_WRITE"
        );
    }

    /**
     * A 404 that says which row was not found, and names the other reason.
     *
     * "Entity not found" was the entire message on five routes. It does not say
     * which collection, which id, or — the part that costs the most time — that
     * a row can be perfectly present and invisible: authenticated requests run
     * as a restricted role, so a `SELECT` policy that excludes this caller
     * produces exactly this 404. Somebody checking whether the row exists finds
     * it in psql, concludes the API is broken, and goes looking in the wrong
     * place.
     *
     * The collection and the id are both in the URL the caller just sent, so
     * naming them back reveals nothing. `details` is withheld in production
     * anyway, on the same principle as the database diagnostics one layer up:
     * structured fields are for the people building against this, and a
     * deployed API answers strangers.
     *
     * `read` marks the 404 of a `GET` by id as expected (see
     * {@link ApiError.expected}), so the request log writes it at info. Asking
     * whether a row exists is what a read by id is for: the SDK's `findById`
     * turns this answer into `null`, and an app looking up a code a user typed
     * gets it whenever the code has expired. Logged at warn, one such lookup
     * per visitor filled a `--level warn` read of the log with misses. A write
     * that names a missing row stays at warn: it acts on an id it believed in.
     */
    private entityNotFound(collection: string, id: string, read = false): ApiError {
        return new ApiError(
            404,
            "NOT_FOUND",
            `No row with id '${id}' in '${collection}'. It may not exist, ` +
            "or it may be hidden from this caller by row-level security.",
            hostEnv().NODE_ENV === "production" ? undefined : { collection, id },
            read
        );
    }

    /**
     * Record which collection a request is about, before anything can fail.
     *
     * One middleware rather than a `c.set` in each of the fifteen handlers,
     * because the value has to be there for the ones that throw *before*
     * reaching a handler body — an API-key permission check, a query parser
     * refusing an operator — which is exactly the set of requests whose log
     * line is worth reading.
     *
     * The slug is validated against the collections this backend serves, so the
     * field is always a real collection and never whatever a caller typed. An
     * unknown slug leaves it unset; the path is still logged, and the
     * unmatched-route handler already says the collection does not exist.
     */
    private nameTheCollection(): void {
        const known = new Set(this.served.map(served => served.table.slug));
        // A route param, not `c.req.path`: inside a mounted sub-app the latter
        // is still the FULL request path (`/api/data/posts`), so splitting it
        // yields `api`. `:maybeSlug` is matched relative to where this router
        // was mounted, which is the thing being asked for.
        const remember: MiddlewareHandler<HonoEnv> = async (c, next) => {
            const slug = c.req.param("maybeSlug");
            if (slug && known.has(slug)) c.set("collection", slug);
            await next();
        };
        this.router.use("/:maybeSlug", remember);
        this.router.use("/:maybeSlug/*", remember);
    }

    /**
     * Answer anything left under `/api/data` in the canonical error envelope.
     *
     * Without this, `GET /api/data/nonexistent` fell through to Hono's default
     * handler and came back as the plain text `404 Not Found` — the one error
     * on the data API that is not `{"error":{"message","code","requestId"}}`.
     * A client that does `res.json()` on the error path got a parse failure
     * where every other 4xx hands it a code, so a mistyped collection name
     * surfaced as "invalid JSON" rather than "no such collection".
     *
     * Registered after every real route, so a request reaches it only when the
     * slug is unknown *or* the method/sub-path is: those are different
     * mistakes, and the message says which. The collection list is deliberately
     * not enumerated — an unauthenticated request to this same URL is answered
     * 401 before routing, on purpose, and echoing the full set of slugs back
     * would undo that for any signed-in caller.
     *
     * Every answer here is `expected`, so it logs at debug (see
     * {@link ApiError.expected}). This path used to log *nothing at all* —
     * Hono's default 404 never reaches `errorHandler` — so routing it through
     * the handler at warn would have traded a missing error envelope for a
     * `⚠️` line on every request from any frontend holding a stale slug. The
     * envelope is the fix; the log volume is not part of it.
     */
    private createUnmatchedRoute(): void {
        const known = new Set(this.served.map(served => served.table.slug));
        const notFound = (message: string): ApiError =>
            new ApiError(404, "NOT_FOUND", message, undefined, true);

        this.router.all("/:slug{.*}", (c) => {
            const slug = (c.req.param("slug") ?? "").split("/")[0];
            if (!slug) {
                throw notFound("No table in the request path. Expected /api/data/<table>.");
            }
            if (known.has(slug)) {
                throw notFound(`No ${c.req.method} route on table '${slug}' at this path.`);
            }
            throw notFound(
                `Unknown table '${slug}'. It is not defined in this backend, `
                + "or its route is not exposed."
            );
        });
    }

    /**
     * Check a narrowed credential's data scope for a collection operation:
     * `data:<operation>` on the collection, or unqualified.
     *
     * Throws 403 when it is missing. A person's own session holds the whole
     * data plane — their rows are RLS's to decide — so this only ever refuses
     * an API key or a token.
     */
    private enforceApiKeyPermission(
        c: { get: (key: string) => unknown; req: { method: string } },
        collectionSlug: string,
        /**
         * What this route actually does, when the verb does not say it.
         *
         * `POST /bulk/delete` is a POST for transport reasons the route's own
         * docblock explains — a body on DELETE is dropped by proxies and by
         * several OpenAPI generators. Deriving the operation from the method
         * would classify it `write`, and a key holding `data:read` and
         * `data:write` with `data:delete` deliberately withheld — the shape the
         * docs recommend for an agent — would delete every row it named. The
         * verb is a transport detail; the scope is about intent, so the route
         * states it.
         */
        operationOverride?: DataOperation
    ): void {
        const operation = operationOverride ?? httpMethodToOperation(c.req.method);
        // Every route states its operation here, so this is also where
        // "Simulate access" stays read-only — each operation of a `_batch`
        // included, and `POST …/query` / `…/count` still allowed as the reads
        // they are.
        refuseSimulatedWrite(c, operation);

        const narrowed = c.get("scopes");
        if (!Array.isArray(narrowed)) return;
        const held = narrowed.filter((entry): entry is string => typeof entry === "string");

        const scope = `data:${operation}`;
        if (!scopeGrants(held, scope, collectionSlug)) {
            throw new ApiError(403, "SCOPE_MISSING",
                `This credential does not hold "${scope}" for table "${collectionSlug}". ` +
                `A key needs "${scope}" or "${scope}:${collectionSlug}".`,
                { requiredScope: `${scope}:${collectionSlug}` });
        }
    }

    /**
     * Data-scope check for nested paths.
     *
     * The operation lands on the collection the path addresses — the target
     * of its last relation — so that is the collection the key must hold the
     * route's operation for; checking only the parent would let a key scoped
     * to `authors` write `posts`. The *collection*, not the path segment: a
     * relation's name is not its target's slug, and a key for `notes` read
     * `internal_notes` through `projects/1/notes` because the check read the
     * name off the URL.
     *
     * Every collection the path passes through is addressed as well — "the
     * posts of author 1" goes through a row of `authors` — so the key must be
     * able to read each of them.
     */
    private enforceSubcollectionApiKeyPermission(
        c: { get: (key: string) => unknown; req: { method: string } },
        nested: NestedPath
    ): void {
        const target = nested.chain[nested.chain.length - 1];
        this.enforceApiKeyPermission(c, target.table.slug);
        nested.chain.slice(0, -1).forEach(parent => this.enforceApiKeyPermission(c, parent.table.slug, "read"));
    }

    /**
     * The collection a path's first segment names.
     *
     * By the rule the driver's registry applies (`CollectionRegistry.get`),
     * because the driver is what a nested path is forwarded to: the slug, then
     * the slug written in kebab case — URLs are — then the table name. Matching
     * the slug alone left the other two spellings resolving in the driver and
     * in nothing here, so a nested request spelled either way was checked
     * against no collection at all.
     */
    private tableNamed(segment: string): ServedTable | undefined {
        const bySlug = (slug: string) => this.served.find(served => served.table.slug === slug);
        return bySlug(segment)
            ?? (segment.includes("-") ? bySlug(segment.replace(/-/g, "_")) : undefined)
            ?? this.served.find(served => served.table.table === segment);
    }

    /**
     * Walk a nested path to the collection it addresses — the target of the
     * relation its last segment names.
     *
     * Needed so a nested request can be checked against a schema at all: the
     * fields a body may write and a query may read are the target's. A path
     * that names nothing is a 404 here, before anything else happens. This
     * used to return `undefined` instead and leave the refusal to the driver,
     * and every check on these routes was written `if (target) …` — so a path
     * the driver could resolve and this walk could not was a request with no
     * checks on it, rather than a refused one.
     *
     * The path handed back is spelled with the root's slug, which is what
     * makes the two agree: whatever spelling arrived, the driver is asked about
     * the collection this route checked the request against.
     */
    private resolveNestedPath(collectionPath: string): NestedPath {
        const segments = collectionPath.split("/").filter(Boolean);
        const root = this.tableNamed(segments[0]);
        if (!root) {
            throw new ApiError(
                404,
                "NOT_FOUND",
                `Unknown table '${segments[0]}'. It is not defined in this backend, `
                + "or its route is not exposed.",
                undefined,
                true
            );
        }

        const chain = [root];
        let relation: RelationDescriptor | undefined;
        for (let i = 2; i < segments.length; i += 2) {
            const current = chain[chain.length - 1].table;
            // A private relation is one the API does not have: a segment
            // naming it names nothing, in the same words as a typo.
            relation = apiHiddenKeys(current, this.lookup).has(segments[i]) ? undefined : relationOf(current, segments[i]);
            if (!relation) {
                throw new ApiError(
                    404,
                    "UNKNOWN_RELATION",
                    `Table '${current.slug}' has no relation '${segments[i]}'.`,
                    undefined,
                    true
                );
            }
            const targetSlug = relation.target;
            const target = this.served.find(served => served.table.slug === targetSlug);
            if (!target) {
                throw new ApiError(
                    404,
                    "UNKNOWN_RELATION",
                    `The relation '${segments[i]}' of table '${current.slug}' points at table '${targetSlug}', ` +
                    "which this API does not serve.",
                    undefined,
                    true
                );
            }
            chain.push(target);
        }
        if (!relation) {
            throw ApiError.notFound(`'${collectionPath}' names a table, not a relation of one.`);
        }

        return { path: [root.table.slug, ...segments.slice(1)].join("/"), chain, relation };
    }

    /**
     * Refuse a write through `nested` that sets a relation this caller may not
     * write — the parent's relation, or the parent's key on the child. See
     * {@link assertNestedWriteAllowed}; the socket asks it the same question.
     */
    private assertNestedRelationWritable(c: Context<HonoEnv>, nested: NestedPath, kind: NestedWriteKind): void {
        assertNestedWriteAllowed({
            parent: nested.chain[nested.chain.length - 2].table,
            relation: nested.relation,
            target: nested.chain[nested.chain.length - 1].table
        }, kind, nested.path, requestViewer(c), this.lookup);
    }

    /**
     * `PATCH <collection>/<id>/<relation>/<targetId>` with a `_pivot` body: set
     * the columns that one many-to-many link carries.
     *
     * The membership array on the parent (`PATCH posts/1 { tags: [...] }`) sets
     * *which* links exist; this sets what one of them holds. They are separate
     * because the array cannot express a single-link edit without either
     * unlinking everything it omits or re-sending the whole set — and re-sending
     * the set to change one `role` is exactly the lost update that the
     * membership diff exists to avoid.
     *
     * Validated against the junction's own properties, through the same
     * `assertWriteRequestValid` a row's values go through: `required`, `enum`,
     * `min`/`max`/`matches` and per-field `access.write` mean the same thing on
     * a payload column as on a collection's, or the promise that they are
     * "declared exactly like collection properties" is not one.
     */
    private async updateRelationPivotFromBody(
        c: Context<HonoEnv>,
        driver: DataDriver,
        nested: NestedPath,
        targetId: string,
        body: Record<string, unknown>
    ): Promise<Response> {
        const collectionPath = nested.path;
        const extras = Object.keys(body).filter(key => key !== JUNCTION_PIVOT_KEY);
        if (extras.length > 0) {
            throw ApiError.badRequest(
                `A \`${JUNCTION_PIVOT_KEY}\` write sets the link's own columns, so it cannot also carry ` +
                `${extras.map(k => `'${k}'`).join(", ")} — those belong to the row on the far side. ` +
                "Send them as a separate request to the same address without `_pivot`.",
                "VALIDATION_UNKNOWN_FIELDS",
                { fields: extras, path: collectionPath }
            );
        }

        const pivot = body[JUNCTION_PIVOT_KEY];
        if (!pivot || typeof pivot !== "object" || Array.isArray(pivot)) {
            throw ApiError.badRequest(
                `\`${JUNCTION_PIVOT_KEY}\` must be an object of the junction's columns.`,
                "VALIDATION_CONSTRAINT",
                { path: collectionPath }
            );
        }

        const junction = junctionTableFor(nested.chain[nested.chain.length - 2].table, nested.relation);
        if (!junction) {
            throw ApiError.badRequest(
                `'${collectionPath}' does not reach its target through a \`manyToMany\` that declares ` +
                "`pivot` columns, so there is no link payload to write.",
                "RELATION_HAS_NO_PIVOT",
                { path: collectionPath }
            );
        }
        assertWriteRequestValid(pivot as Record<string, unknown>, junction, { viewer: requestViewer(c) });
        // Through a declared junction table, its own column rules hold too —
        // the rule the body spelling (`{ tags: [{ id, _pivot }] }`) obeys.
        if (nested.relation.kind === "manyToMany") {
            assertJunctionWritable(nested.chain[nested.chain.length - 2].table, nested.relation, { link: false, pivot: pivot as Record<string, unknown> }, {
                viewer: requestViewer(c),
                relatedTables: this.lookup
            });
        }

        if (!driver.updateRelationPivot) {
            throw ApiError.badRequest(
                "This data source cannot write junction columns.",
                "RELATION_PIVOT_UNSUPPORTED",
                { path: collectionPath }
            );
        }

        await driver.updateRelationPivot({
            path: collectionPath,
            targetId,
            pivot: pivot as Record<string, unknown>
        });

        return new Response(null, { status: 204 });
    }

    /**
     * Updates to rows of the auth collection, checked and put in stored form
     * by the auth adapter — `AuthAdapter.prepareUserUpdates`. Those rows are
     * the users, so an update is user administration and holds to what
     * `/admin/users` holds to: the last administrator stays one, an email is
     * stored the way sign-in looks it up. Any other collection's values, and
     * an adapter with no such step, pass through unchanged.
     */
    private async prepareUserUpdates(
        table: TableDescriptor,
        updates: { uid: string; values: Record<string, unknown> }[]
    ): Promise<Record<string, unknown>[]> {
        return prepareAuthTableUpdates(this.authAdapter, table, updates);
    }

    /**
     * Delete rows of the auth collection as user administration: the adapter's
     * checks and `beforeUserDelete` before (either may refuse), its session
     * cleanup and `afterUserDelete` after. See {@link prepareUserUpdates}.
     */
    private async deletingUsers<T>(
        table: TableDescriptor | undefined,
        uids: string[],
        remove: () => Promise<T>
    ): Promise<T> {
        return deletingAuthTableUsers(this.authAdapter, table, uids, remove);
    }

    /**
     * `POST /users/bulk`: every row a user creation, the rows written as one
     * transaction, the invitations sent once it has committed.
     *
     * Answered in full whatever `Prefer` says, and never replayed from the
     * idempotency store, as `POST /users` is: the answer can carry temporary
     * passwords, which are shown once. Dropped from a minimal answer they are
     * gone, and handed out again on a replayed key they are disclosed.
     */
    private async createUsers(
        driver: DataDriver,
        adapter: UserCreatingAdapter,
        path: string,
        served: ServedTable,
        rows: Record<string, unknown>[],
        caller: FieldViewer
    ): Promise<{ data: Record<string, unknown>[]; meta: { written: number } }> {
        const prepared = await prepareUserCreations(adapter, served, rows, caller, true);
        const written = await driver.saveMany!({
            path,
            rows: prepared.map(creation => creation.values),
        });
        const deliveries = await completeUserCreations(adapter, prepared, written);
        return {
            data: written.map((row, index) => ({
                ...(this.formatResponse(row) as Record<string, unknown>),
                ...deliveries[index]
            })),
            meta: { written: written.length }
        };
    }

    /**
     * Get the request-scoped driver. Throws if none is set — never falls
     * back to the unscoped `this.driver` to avoid bypassing RLS/auth.
     */
    private getScopedDriver(c: { get: (key: string) => unknown }): DataDriver {
        const driver = c.get("driver") as DataDriver | undefined;
        if (!driver) throw ApiError.internal("Scoped driver not available");
        return driver;
    }



    /**
     * Run a write under an idempotency key.
     *
     * Every keyed route needs the identical claim-before-write dance — claim,
     * replay on a repeat, 409 while one is in flight, release on failure,
     * complete on success — and getting one of those steps wrong is exactly the
     * bug the key exists to prevent. Written once so they cannot drift into
     * different notions of "already done".
     *
     * It lived inside `createCollectionRoutes` and served the three bulk routes
     * only, which is why the single-row `PATCH` and `DELETE` ignored the header
     * the SDK has always sent them: the mechanism was one closure away from
     * them, and nothing said so. A method reaches every route, including the
     * cross-collection batch.
     *
     * `body` is what the key is claimed *for*: the same key on a different
     * request is a caller mistake, and replaying a create's answer to a delete
     * would report a deletion that never happened.
     *
     * `respond` is applied to the *stored* result rather than the stored result
     * being a response, so a replay honours the `Prefer` header of the request
     * replaying it rather than the one that first answered. `replayed` says
     * the result is the stored one, so a route can restore what it put in a
     * header rather than the body (the `PATCH`'s `ETag`).
     */
    private async runIdempotent(
        c: Context<HonoEnv>,
        body: unknown,
        run: () => Promise<unknown>,
        respond: (body: unknown, replayed: boolean) => Response | Promise<Response>
    ): Promise<Response> {
        const idempotencyKey = c.req.header(IDEMPOTENCY_HEADER);
        const uid = (c.get("user") as { uid?: string } | undefined)?.uid;
        const store = this.idempotency();
        // Claimed before the write, not after: the two-step recall-then-write
        // let concurrent replays of one key both through.
        const claimed = idempotencyKey && store
            ? await store.claim(
                idempotencyKey,
                uid,
                await requestFingerprint(c.req.method, c.req.path, body, new URL(c.req.url).searchParams)
            )
            : undefined;
        if (claimed?.status === "replay") {
            return respond(claimed.response, true);
        }
        if (claimed?.status === "mismatch") {
            throw idempotencyKeyReused(idempotencyKey!);
        }
        if (claimed?.status === "in-flight") {
            throw ApiError.conflict(
                `A request with Idempotency-Key '${idempotencyKey}' is already in progress. ` +
                "Retry once it has answered; its result will be replayed.",
                "IDEMPOTENCY_KEY_IN_PROGRESS"
            );
        }

        let response: unknown;
        try {
            response = await run();
        } catch (error) {
            // Hand the key back, or one transient failure would refuse every
            // retry of it until the row aged out.
            if (claimed?.status === "claimed" && idempotencyKey && store) {
                await store.release(idempotencyKey, uid);
            }
            throw error;
        }

        if (claimed?.status === "claimed" && idempotencyKey && store) {
            await store.complete(idempotencyKey, uid, response);
        }
        return respond(response, false);
    }

    /**
     * The row an `ETag` is hashed from: the REST read of it, with no
     * `?fields=` projection and no `?include=`.
     *
     * The read routes and the write routes both take their tag from here, so a
     * tag a `GET` handed out and the tag a write compares it against are
     * hashes of one rendering of the row. (A driver's `fetchOne` once returned
     * the admin view model, a date as a `{ __type: "date" }` envelope; hashing
     * that matched no tag any read handed out, so every conditional write to a
     * table with an `on_update` date was a 412.)
     *
     * A driver without a REST read serves `GET /:id` from `fetchOne` too, so
     * there the row already read is the rendering to hash.
     *
     * @param withDeleted how the row was read — a purge reads a trashed row,
     *   and a tag compared against a read that hides it compares against
     *   nothing.
     */
    static async rowForETag(
        driver: DataDriver,
        address: RowAddress,
        id: string,
        alreadyRead: Record<string, unknown> | undefined,
        withDeleted?: QueryOptions["withDeleted"]
    ): Promise<Record<string, unknown> | undefined> {
        const fetchService = driver.restFetchService;
        if (!fetchService) return alreadyRead;
        return await fetchService.fetchOneForRest(address.path, id, undefined, undefined, { withDeleted }) ?? undefined;
    }

    /**
     * `GET /:id`, at a row's own address or through a parent: the row as the
     * query asked for it, and the `ETag` naming its version.
     *
     * The tag names the row, not the read. `?fields=` and `?include=` change
     * what the response carries, and hashing what they produced gave one row a
     * different tag for every way of reading it — none of them the tag a write
     * computes, so the `If-Match` of any caller that read a projection or a
     * relation was a 412. A narrowed read therefore takes its tag from
     * {@link rowForETag}, the read the write routes make.
     */
    static async readRow(
        driver: DataDriver,
        address: RowAddress,
        id: string,
        queryOptions: QueryOptions
    ): Promise<{ row: Record<string, unknown>; etag: string | undefined } | undefined> {
        const { withDeleted } = queryOptions;
        const fetchService = driver.restFetchService;
        if (!fetchService) {
            // `fetchOne` has no projection and no include, so this row is
            // already the one a write compares against.
            const row = await driver.fetchOne({
                path: address.path,
                id,
                withDeleted
            });
            return row ? { row, etag: await rowETag(row, address.served.table) } : undefined;
        }

        const narrowed = queryOptions.fields !== undefined || queryOptions.include !== undefined;
        // `fields` reaches the driver as a projection: the same columns a list
        // read would select, so one row and a page of them cost the same per
        // row rather than the get route paying for every column.
        const readNarrowed = (reader: DataDriver) => (reader.restFetchService ?? fetchService).fetchOneForRest(
            address.path, id, queryOptions.include, undefined,
            { fields: queryOptions.fields, withDeleted }
        );
        if (!narrowed) {
            const row = await readNarrowed(driver);
            return row ? { row, etag: await rowETag(row, address.served.table) } : undefined;
        }

        // Both reads in one transaction where the driver can run them so: they
        // were two, each with its own checkout, identity setup and commit, and
        // a write could land between them. On one snapshot the tag names the
        // version the body was rendered from. Where they stay two, the tag is
        // read first: a write landing between them then leaves the tag older
        // than the body — a 412 the caller recovers from by reading again —
        // and never newer, which would pass a write made against the older
        // body over the change it never saw.
        const readBoth = async (reader: DataDriver) => {
            const tagged = await RestApiGenerator.rowForETag(reader, address, id, undefined, withDeleted);
            return { tagged, row: await readNarrowed(reader) };
        };
        const { tagged, row } = driver.readTogether
            ? await driver.readTogether(readBoth)
            : await readBoth(driver);
        if (!row) return undefined;
        return { row, etag: await rowETag(tagged, address.served.table) };
    }

    /**
     * Answer a bulk write, honouring `Prefer: return=minimal`.
     *
     * Minimal is a 200 carrying the ids rather than a 204 — see
     * {@link rowIdentity} for why a batch keeps them when a single write does
     * not. `meta.written` is unchanged either way, so a caller that only wants
     * the count never has to ask for the rows.
     */
    private respondBulk(
        c: Context<HonoEnv>,
        result: unknown,
        table: TableDescriptor
    ): Response {
        if (!prefersMinimal(c)) return c.json(result);
        const rows = ((result as { data?: unknown })?.data ?? []) as Record<string, unknown>[];
        const meta = (result as { meta?: unknown })?.meta;
        c.header("Preference-Applied", "return=minimal");
        return c.json({
            data: rows.map((row) => rowIdentity(row, table)),
            meta
        });
    }

    /**
     * Create one row: `POST /<collection>`, and the same create reached through
     * a parent, `POST /<parent>/<id>/<relation>`.
     *
     * Errors from here are deliberately not re-classified. This layer cannot
     * tell a constraint violation from an unreachable database, and it used to
     * call both `BAD_REQUEST` — a claim that the caller sent something wrong and
     * should not retry. The driver holds the SQLSTATE and raises an `ApiError`
     * for what is genuinely the request's fault; anything still unclassified
     * here is ours, and that is a 500.
     */
    private async createRow(
        c: Context<HonoEnv>,
        driver: DataDriver,
        address: RowAddress,
        body: Record<string, unknown>
    ): Promise<Response> {
        const { served, path } = address;
        const table = served.table;

        // `?on_conflict=email` turns the create into an upsert on a natural
        // key. A query parameter rather than a body field because the body
        // is the row: mixing a directive into it would collide with a
        // column of the same name the day someone declares one.
        const onConflict = resolveConflictTarget(
            c.req.query("on_conflict"),
            table,
            { where: "`on_conflict`" }
        );
        if (onConflict) assertNoUserUpsert(this.authAdapter, table);

        // A relation in the body writes (or, for a `belongsTo` key, reads)
        // the table it targets, so a narrowed credential needs that table's
        // scope too.
        assertRelationWriteScopes(narrowedScopes(c), body, table, this.lookup);

        // Auth signups carry credential fields (`password`, provider
        // bits) that the users collection does not declare as columns —
        // `prepareUserCreation` turns them into what the table has. The
        // adapter says which those are, so the body can still be checked
        // for everything else. Skipping the check outright (as this used
        // to) meant a typo on the users table was silently dropped and
        // answered 201, while the same typo on `posts` was a 400.
        if (!isAuthTable(table)) {
            assertKnownWriteFields(body, table, { viewer: requestViewer(c), relatedTables: this.lookup });
            assertWriteValuesValid(body, table, { status: "new" });
            assertNoFieldOpsOnCreate(body, "A create", table);
        } else {
            assertUserCreationBodyValid(this.authAdapter, served, body, requestViewer(c), undefined, this.lookup);
        }

        // A create on the auth collection is a user creation, through the
        // same steps as `POST /admin/users` and MCP's `create_document`.
        const created = await createUserThroughAuthTable(this.authAdapter, served, body, requestViewer(c), values => driver.save({
            path,
            values,
            status: "new"
        }));
        if (created) {
            const response = this.formatResponse(created.row) as Record<string, unknown>;
            return c.json({ ...response, ...created.delivery }, 201);
        }

        // Deliberately not applied to the auth-signup branch above: that
        // response can carry a temporary password, and handing it out
        // again on a replayed key is a credential disclosure the plain
        // data path has no equivalent of.
        return this.runIdempotent(c, body, async () => {
            const entity = await driver.save({
                path,
                values: body,
                status: "new",
                // An upsert only when a target was named. Left off, this is
                // the plain insert it has always been, and a duplicate key
                // still raises — which is the answer a create should give.
                ...(onConflict ? { upsert: true, onConflict } : {})
            });
            return this.formatResponse(entity);
        }, (result) => prefersMinimal(c)
            ? minimalResponse(c)
            : c.json(result, 201));
    }

    /**
     * Update one row: `PATCH /<collection>/<id>`, and the same row reached
     * through a parent. Errors are not re-classified; see {@link createRow}.
     */
    private async updateRow(
        c: Context<HonoEnv>,
        driver: DataDriver,
        address: RowAddress,
        id: string,
        body: Record<string, unknown>
    ): Promise<Response> {
        const { path } = address;
        const table = address.served.table;

        assertRelationWriteScopes(narrowedScopes(c), body, table, this.lookup);
        assertKnownWriteFields(body, table, { viewer: requestViewer(c), relatedTables: this.lookup });
        assertWriteValuesValid(body, table);
        // `{ views: { $inc: 1 } }` and the rest. Validated here, against the
        // table's own columns, so a `$push` on a number is a 400 naming
        // the column rather than a Postgres type error raised from inside
        // the driver's transaction.
        assertFieldOpsValid(body, table);

        // The SDK has sent `Idempotency-Key` on `update()` since the option
        // existed; this route read it off no request at all. A `PATCH` is
        // not naturally idempotent — the field operations above make it
        // emphatically not — so a retry after a lost ACK applied the edit
        // twice, and `$inc` twice is a number nobody asked for.
        //
        // The existence read is *inside* the claim, so a replay is answered
        // by the key rather than by re-reading. Outside it, a replay sent
        // after the row was deleted in the meantime would 404 for an edit
        // that had already committed — the same class of lie the delete
        // route exists to stop. A 404 or a failed precondition throws,
        // which releases the key, so neither burns it.
        // A restore — the soft-delete field set back to `null` — is an ordinary
        // update of a row every default read hides, so it looks the row up with
        // the trashed ones included, as `?hard=true` does for the purge.
        // Anything else stays an edit of live rows: a trashed one is a 404.
        const restoring = isSoftDeleteRestore(table, body) ? true : undefined;

        return this.runIdempotent(c, body, async () => {
            const ifMatch = c.req.header(IF_MATCH_HEADER);
            const precondition = await this.storedRowPrecondition(driver, address, id, restoring, ifMatch);

            const [values] = await this.prepareUserUpdates(table, [{ uid: id, values: body }]);
            const entity = await driver.save({
                path,
                id,
                values,
                status: "existing",
                ...(precondition ? { precondition } : {})
            });
            // The version just written, so the caller's next conditional
            // write can name it without reading the row back. Hashed from the
            // row this write answers with, which is the rendering a `GET`
            // hashes — a read after the commit could already be someone
            // else's version, and handing that out with this body would let
            // the next `If-Match` pass over a change the caller never saw.
            const etag = await rowETag(entity as Record<string, unknown> | undefined, table);
            if (etag) c.header(ETAG_HEADER, etag);
            return this.formatResponse(entity);
        }, async (result, replayed) => {
            // A replay answers from the stored body, which is the row this
            // write answered with: its tag is that row's tag, so the retry of
            // a lost answer names the same version the answer did.
            if (replayed && result && typeof result === "object") {
                const etag = await rowETag(result as Record<string, unknown>, table);
                if (etag) c.header(ETAG_HEADER, etag);
            }
            return prefersMinimal(c) ? minimalResponse(c) : c.json(result);
        });
    }

    /**
     * The 404 and the `If-Match` of an update or a delete, as a precondition
     * the driver runs inside the write — or, for a driver that cannot, and for
     * the auth collection, the same judgement made here on a read first.
     *
     * Inside the write is the point. The route used to read the row in a
     * transaction of its own, through the admin's view-model walk, before
     * writing it: every declared relation of the row was loaded — all 200,000
     * comments of a post, for a PATCH of its title — and thrown away, and the
     * write's own read of the row then repeated the lookup. And two writes
     * carrying the same tag could both pass: each compared before either had
     * written. Judged on the write's own read, after the row is locked when a
     * tag is sent, the second one reads what the first wrote and is a 412.
     *
     * The auth collection is still read here first, without relations: the
     * adapter's steps run before the write (`prepareUserUpdates`, and a
     * deletion's `beforeUserDelete` veto, a hook of the application's), and an
     * unknown uid must be the 404 before them, as it always was.
     *
     * @returns The precondition to hand the driver, or `undefined` for a driver
     *   that does not run one (the row was judged here).
     */
    private async storedRowPrecondition(
        driver: DataDriver,
        address: RowAddress,
        id: string,
        withDeleted: true | undefined,
        ifMatch: string | undefined
    ): Promise<RowPrecondition | undefined> {
        const table = address.served.table;
        const judge = async (stored: Record<string, unknown> | undefined): Promise<void> => {
            if (!stored) throw this.entityNotFound(address.name, id);
            if (ifMatch) {
                await assertIfMatch(ifMatch, stored, table, { collection: table.slug, id });
            }
        };

        if (!driver.checksRowPreconditions) {
            // Read as it always was. A driver without a REST read hashes the
            // row `fetchOne` returns, which is what its `GET` hashed too.
            const existing = await driver.fetchOne({
                path: address.path,
                id,
                withDeleted
            });
            if (!existing) throw this.entityNotFound(address.name, id);
            if (ifMatch) await judge(await RestApiGenerator.rowForETag(driver, address, id, existing, withDeleted));
            return undefined;
        }

        if (isAuthTable(table)) {
            await judge(await RestApiGenerator.rowForETag(driver, address, id, undefined, withDeleted));
        }
        return { lock: ifMatch !== undefined, check: judge };
    }

    /**
     * Delete one row: `DELETE /<collection>/<id>`, and the same row reached
     * through a parent.
     */
    private async deleteRow(
        c: Context<HonoEnv>,
        driver: DataDriver,
        address: RowAddress,
        id: string,
        /**
         * The address reaches the row through a junction, so the driver drops
         * the link and leaves the row. On the auth collection that is a user
         * leaving a team, not an account being deleted: none of the account
         * deletion's checks, hooks or session revocation apply to it.
         */
        unlinks = false
    ): Promise<Response> {
        const { path } = address;
        const table = address.served.table;

        // The header the SDK sends and this route ignored.
        //
        // The existence read is inside the claim, and on this route that is
        // the entire mechanism: a delete replayed after the first attempt
        // committed finds the row gone and answers 404 — which an offline
        // queue reads as a permanent failure, and reports to the user as an
        // error, for a delete that in fact succeeded. Under a key the
        // replay is answered from the key and the row is never read again.
        return this.runIdempotent(c, { id }, async () => {
            // `?hard=true` — a real DELETE on a soft-delete collection. Same
            // permission as the delete it replaces; see `soft-delete-params.ts`.
            const hardDelete = parseHardDelete(c.req.query(HARD_DELETE_QUERY_PARAM));
            // `withDeleted` when the caller asked to purge: a hard delete of an
            // ALREADY soft-deleted row is the "empty trash" operation, and the
            // default read hides exactly the rows it is meant to remove. Without
            // this the route answered 404 for a row `?deleted=only` was listing a
            // moment earlier, so a trashed row could never be purged at all.
            //
            // A conditional delete is the one that matters most: "remove the
            // row I read" is a different instruction from "remove whatever is
            // there now", and only the first is safe once somebody else has
            // edited it in between. See `storedRowPrecondition`.
            const precondition = await this.storedRowPrecondition(
                driver, address, id, hardDelete ? true : undefined, c.req.header(IF_MATCH_HEADER)
            );

            await this.deletingUsers(unlinks ? undefined : table, [id], () => driver.delete({
                hard: hardDelete,
                ...(precondition ? { precondition } : {}),
                row: {
                    // The address is the one in the URL, not something read
                    // back off the row: a row is only its columns, so
                    // `existingEntity.id` is undefined for any table not
                    // keyed on `id` — and the delete went looking for a row
                    // called "undefined". The row itself the driver reads.
                    id,
                    path
                },
            }));
            return null;
        }, () => new Response(null, { status: 204 }));
    }

    /**
     * A listing — `GET /<collection>` and `POST /<collection>/query`, and the
     * same two through a parent — from the parameters as the `GET` reads them
     * off its URL.
     *
     * One method for both verbs is the whole contract of the POST route: the
     * same parser, the same field-access refusals, the same page, count,
     * cursor and include, the same errors. The caller has already checked the
     * credential's scope for `collection`.
     *
     * @param collectionPath a nested listing's `parent/:id/child` path; unset
     *   for the collection's own.
     */
    private async listRows(
        c: Context<HonoEnv>,
        served: ServedTable,
        queryDict: Record<string, string[]>,
        collectionPath?: string
    ): Promise<Response> {
        const queryOptions = this.parseQuery(queryDict, { table: served.table, c });
        const searchString = Array.isArray(queryDict.searchString) ? queryDict.searchString[queryDict.searchString.length - 1] : undefined;
        // `?searchExplain=true` asks each row which declared field matched.
        // Opt-in per request because it costs a `ts_headline` per field per
        // row; any value other than "true" is a no.
        const searchExplainRaw = Array.isArray(queryDict.searchExplain) ? queryDict.searchExplain[queryDict.searchExplain.length - 1] : undefined;

        const page = await RestApiGenerator.readPage(
            this.getScopedDriver(c),
            served,
            queryOptions,
            searchString,
            searchExplainRaw === "true",
            collectionPath
        );

        return c.json({
            data: page.rows,
            meta: page.meta
        });
    }

    /**
     * A collection's count, from the query parameters in `queryDict`: the
     * URL's for `GET …/count`, a body's for `POST …/count`. One method for
     * both, as {@link listRows} is for the listing — the same parser, the same
     * field-access refusals, the same count. The caller has already checked
     * the credential's scope for `collection`.
     *
     * @param collectionPath a nested count's `parent/:id/child` path; unset
     *   for the collection's own.
     */
    private async countRows(
        c: Context<HonoEnv>,
        served: ServedTable,
        queryDict: Record<string, string[]>,
        collectionPath?: string
    ): Promise<Response> {
        const queryOptions = this.parseQuery(queryDict, { table: served.table, c });
        const searchString = Array.isArray(queryDict.searchString) ? queryDict.searchString[queryDict.searchString.length - 1] : undefined;
        const total = await RestApiGenerator.countRawEntities(
            this.getScopedDriver(c), served, queryOptions, searchString, collectionPath
        );
        return c.json({ count: total });
    }

    /** A `POST …/query` or `POST …/count` body, as the dictionary {@link listRows} and {@link countRows} read. See `query-body.ts`. */
    private async queryDictFromRequest(c: Context<HonoEnv>): Promise<Record<string, string[]>> {
        const body = await parseJsonBody(c);
        return queryDictFromBody(body, Object.keys(c.req.queries()));
    }

    /**
     * Create the REST routes of one served table.
     */
    private createTableRoutes(served: ServedTable): void {
        const table = served.table;
        const basePath = `/${table.slug}`;
        // This table's rows at their own address. The nested routes reach the
        // same rows through a parent, and read and write them through the
        // same methods.
        const ownRow = (path: string): RowAddress => ({
            served,
            path,
            name: table.slug
        });

        // GET /collection/count - Count entities (with optional filters)
        this.router.get(`${basePath}/count`, async (c) => {
            this.enforceApiKeyPermission(c, table.slug);
            return this.countRows(c, served, c.req.queries());
        });

        // POST /collection/count — the same count, its parameters in the body,
        // as `POST …/query` is the listing's. A count carries the filters of
        // the `find()` it describes, so a vector search's embedding or a long
        // `in` list makes its URL just as long. A read: `data:read`, as the GET.
        this.router.post(`${basePath}/count`, async (c) => {
            this.enforceApiKeyPermission(c, table.slug, "read");
            return this.countRows(c, served, await this.queryDictFromRequest(c));
        });

        // GET /collection/aggregate - count/sum/avg/min/max, optionally grouped
        //
        // Beside `/count` and before `/:id`, or "aggregate" is read as an id
        // and the endpoint 404s for a row that was never asked for.
        this.router.get(`${basePath}/aggregate`, async (c) => {
            this.enforceApiKeyPermission(c, table.slug);
            const queryDict = c.req.queries();
            const queryOptions = this.parseQuery(queryDict, { table, c });
            const searchString = Array.isArray(queryDict.searchString) ? queryDict.searchString[queryDict.searchString.length - 1] : undefined;
            const { rows, meta } = await RestApiGenerator.aggregate(
                this.getScopedDriver(c),
                served,
                queryOptions,
                queryDict.select,
                queryDict.groupBy,
                requestViewer(c),
                this.lookup,
                searchString,
                narrowedScopes(c)
            );
            return c.json(meta ? { data: rows, meta } : { data: rows });
        });

        // POST /collection/refresh — recompute a materialized view's rows.
        // Only on a table that is one, so no other table's namespace gains a
        // route; the driver judges the caller's roles.
        if (table.kind === "view" && table.view?.materialized) {
            this.router.post(`${basePath}/refresh`, async (c) => {
                this.enforceApiKeyPermission(c, table.slug, "write");
                const driver = this.getScopedDriver(c);
                if (!driver.refreshView) {
                    throw new ApiError(501, "REFRESH_NOT_SUPPORTED", "This backend's data driver has no materialized views to refresh.");
                }
                const body = await c.req.json().catch(() => ({})) as { concurrently?: unknown };
                await driver.refreshView(table.slug, { concurrently: body?.concurrently === true });
                return c.json({ refreshed: true });
            });
        }

        // GET /collection - List entities
        this.router.get(basePath, async (c) => {
            this.enforceApiKeyPermission(c, table.slug);
            return this.listRows(c, served, c.req.queries());
        });

        // POST /collection/query — the same listing, its parameters in the
        // body. For a query whose URL would not fit: a vector search's
        // embedding, a long `in` list. See `query-body.ts`.
        //
        // A read, so it needs `data:read` and not the `data:write` its verb
        // would map to: a key scoped to read must be able to search, and one
        // scoped to write must not read through it.
        this.router.post(`${basePath}/query`, async (c) => {
            this.enforceApiKeyPermission(c, table.slug, "read");
            return this.listRows(c, served, await this.queryDictFromRequest(c));
        });

        // GET /collection/:id - Get single entity
        this.router.get(`${basePath}/:id`, async (c) => {
            this.enforceApiKeyPermission(c, table.slug);
            const id = c.req.param("id");
            assertKeyAddress(table, String(id));
            const queryDict = c.req.queries();
            const queryOptions = this.parseQuery(queryDict, { table, c });
            const driver = this.getScopedDriver(c);

            const read = await RestApiGenerator.readRow(driver, ownRow(table.slug), String(id), queryOptions);
            if (!read) {
                throw this.entityNotFound(table.slug, String(id), true);
            }

            // The version this read saw, so the write that follows can name it
            // and be refused if the row has moved on.
            if (read.etag) c.header(ETAG_HEADER, read.etag);

            // One row, shaped exactly as this route's list shapes each of its
            // own. Kept as a `body` rather than returned inline so the response
            // stays easy to extend with headers a caller has to see.
            const body = projectResponseFields(
                [read.row],
                queryOptions.fields,
                table,
                { include: queryOptions.include }
            )[0];

            return c.json(body);
        });

        /**
         * Validate the envelope every bulk route shares: an array, non-empty,
         * of objects, within the row cap.
         *
         * The cap is the load-bearing one. A batch is a single transaction that
         * holds its locks for its whole duration, so an unbounded one is a
         * self-inflicted outage — and the message names both the limit and the
         * actual count so the caller can chunk to it rather than guess.
         */
        const assertBulkShape = (
            items: unknown,
            field: string,
            requireObjects: boolean
        ): void => {
            if (!Array.isArray(items)) {
                throw ApiError.badRequest(
                    `Expected a JSON body of { ${field}: [...] }.`,
                    "INVALID_BULK_BODY"
                );
            }
            if (requireObjects && items.some((it) => typeof it !== "object" || it === null || Array.isArray(it))) {
                throw ApiError.badRequest(
                    `Every entry in \`${field}\` must be an object.`,
                    "INVALID_BULK_BODY"
                );
            }
            if (items.length > this.maxBulkRows) {
                throw ApiError.badRequest(
                    `Too many rows: ${items.length} exceeds the ${this.maxBulkRows}-row limit for a single bulk write. ` +
                    `Send it in chunks of ${this.maxBulkRows} or fewer.`,
                    "BULK_TOO_LARGE"
                );
            }
        };

        // POST /collection/bulk - Write many rows as one transaction.
        //
        // Registered before POST /collection/:id-shaped routes so "bulk" is never
        // read as an id.
        this.router.post(`${basePath}/bulk`, async (c) => {
            this.enforceApiKeyPermission(c, table.slug);
            const driver = this.getScopedDriver(c);
            const path = table.slug;

            const body = await parseJsonBody(c) as { rows?: unknown; upsert?: unknown; onConflict?: unknown; where?: unknown; ignoreDuplicates?: unknown };

            assertBulkShape(body?.rows, "rows", true);
            const rows = body.rows as Record<string, unknown>[];
            if (rows.length === 0) {
                return c.json({ data: [], meta: { written: 0 } });
            }
            if (body.upsert !== undefined && typeof body.upsert !== "boolean") {
                throw ApiError.badRequest("`upsert` must be a boolean.", "INVALID_BULK_BODY");
            }
            if (body.upsert === true) assertNoUserUpsert(this.authAdapter, table);
            // Checked whether or not `upsert` is set, so naming a target and
            // forgetting the flag is an error rather than a silently ignored
            // field that turns a re-runnable import into a duplicating one.
            const onConflict = resolveConflictTarget(body.onConflict, table);
            if (onConflict && body.upsert !== true) {
                throw ApiError.badRequest(
                    "`onConflict` names where an upsert matches, but `upsert` is not set. " +
                    "Send `upsert: true`, or drop `onConflict`.",
                    "INVALID_BULK_BODY"
                );
            }
            // What an upsert does to a row already on its conflict target: left
            // alone, or replaced only when it matches `where` (the stored row's
            // columns, in the `?where=` dialect). Refused without `upsert`, as
            // `onConflict` is.
            if (body.ignoreDuplicates !== undefined && typeof body.ignoreDuplicates !== "boolean") {
                throw ApiError.badRequest("`ignoreDuplicates` must be a boolean.", "INVALID_BULK_BODY");
            }
            const conflictWhere = body.where !== undefined
                ? this.parseScopedWriteFilter(c, { where: body.where }, table).filter
                : undefined;
            if ((conflictWhere || body.ignoreDuplicates === true) && body.upsert !== true) {
                throw ApiError.badRequest(
                    "`where` and `ignoreDuplicates` say what an upsert does to a stored row, but `upsert` is not set. " +
                    "Send `upsert: true`, or drop them.",
                    "INVALID_BULK_BODY"
                );
            }
            if (!driver.saveMany) {
                throw ApiError.badRequest(
                    "This table's data source does not support bulk writes.",
                    "BULK_UNSUPPORTED"
                );
            }

            // On the auth collection, each row is a user creation, as on
            // `POST /users`: the adapter's step, not a plain insert. (An
            // upsert there was refused above: it may update a user instead.)
            const userAdapter = body.upsert !== true && createsUsers(this.authAdapter, table)
                ? this.authAdapter
                : undefined;

            // Checked before the transaction opens, and named by row index: a
            // batch is all-or-nothing, so one bad field in ten thousand rows
            // should not be found by rolling the other 9,999 back.
            const bulkScopes = narrowedScopes(c);
            rows.forEach((row, rowIndex) => {
                assertRelationWriteScopes(bulkScopes, row, table, this.lookup);
                if (userAdapter) {
                    // What a user creation consumes, `password` included.
                    assertUserCreationBodyValid(userAdapter, served, row, requestViewer(c), rowIndex, this.lookup);
                } else {
                    assertKnownWriteFields(row, table, { rowIndex, viewer: requestViewer(c), relatedTables: this.lookup });
                    assertWriteValuesValid(row, table, { rowIndex, status: "new" });
                }
                // This route inserts (or upserts), and an operation over a
                // value that is not there yet has nothing to mean. Refused here
                // rather than in the driver so the message names the row.
                assertNoFieldOpsOnCreate(row, `Row ${rowIndex} of a bulk create`, table);
            });

            if (userAdapter) {
                return c.json(await this.createUsers(driver, userAdapter, path, served, rows, requestViewer(c)));
            }

            // A client that never sees the response cannot know whether the
            // batch committed, so it retries — and without a key the server
            // cannot tell that retry from a second genuine import. On a single
            // create that duplicates one row; here it duplicates the batch.
            return this.runIdempotent(c, body, async () => {
                const written = await driver.saveMany!({
                    path,
                    rows,
                    upsert: body.upsert === true,
                    onConflict,
                    ...(conflictWhere ? { conflictWhere } : {}),
                    ...(body.ignoreDuplicates === true ? { ignoreDuplicates: true } : {})
                });
                return {
                    data: written.map((row) => this.formatResponse(row)),
                    meta: { written: written.length }
                };
            }, (result) => this.respondBulk(c, result, table));
        });

        // PATCH /collection/bulk — update many rows as one transaction.
        //
        // Entries are `{ id, data }` rather than flat rows carrying their own
        // key: on a table keyed on a `sku` or a composite key, a flat row cannot
        // say whether a column is the address or a value to write. This mirrors
        // single-row `update(id, data)` and leaves nothing to infer.
        this.router.patch(`${basePath}/bulk`, async (c) => {
            this.enforceApiKeyPermission(c, table.slug);
            const driver = this.getScopedDriver(c);
            const path = table.slug;

            const body = await parseJsonBody(c) as { updates?: unknown; where?: unknown; logical?: unknown; data?: unknown };

            // `{ where, logical, data }`: every row the filter matches, in one
            // statement — `updateWhere`.
            if (body?.updates === undefined && (body?.where !== undefined || body?.logical !== undefined)) {
                this.assertNoFilteredUserWrite(table);
                const { filter, logical } = this.parseScopedWriteFilter(c, body, table);
                if (typeof body.data !== "object" || body.data === null || Array.isArray(body.data)) {
                    throw ApiError.badRequest("A filtered update needs `data`: an object of the fields to set.", "INVALID_BULK_BODY");
                }
                const data = body.data as Record<string, unknown>;
                assertRelationWriteScopes(narrowedScopes(c), data, table, this.lookup);
                assertKnownWriteFields(data, table, { viewer: requestViewer(c), relatedTables: this.lookup });
                assertWriteValuesValid(data, table, {});
                assertFieldOpsValid(data, table, {});
                if (!driver.updateWhere) {
                    throw ApiError.badRequest("This table's data source does not support filtered updates.", "BULK_UNSUPPORTED");
                }
                return this.runIdempotent(c, body, async () => {
                    const written = await driver.updateWhere!({ path, filter, logical, values: data });
                    return {
                        data: written.map((row) => this.formatResponse(row)),
                        meta: { written: written.length }
                    };
                }, (result) => this.respondBulk(c, result, table));
            }

            assertBulkShape(body?.updates, "updates", true);
            const updates = body.updates as { id?: unknown; data?: unknown }[];
            if (updates.length === 0) {
                return c.json({ data: [], meta: { written: 0 } });
            }
            if (!driver.updateMany) {
                throw ApiError.badRequest(
                    "This table's data source does not support bulk updates.",
                    "BULK_UNSUPPORTED"
                );
            }

            updates.forEach((entry, rowIndex) => {
                if (entry.id === undefined || entry.id === null || entry.id === "") {
                    throw ApiError.badRequest(
                        `Entry ${rowIndex} of \`updates\` is missing \`id\`. ` +
                        "Each entry must be { id, data }.",
                        "INVALID_BULK_BODY"
                    );
                }
                if (typeof entry.data !== "object" || entry.data === null || Array.isArray(entry.data)) {
                    throw ApiError.badRequest(
                        `Entry ${rowIndex} of \`updates\` is missing \`data\`, or it is not an object.`,
                        "INVALID_BULK_BODY"
                    );
                }
                assertRelationWriteScopes(narrowedScopes(c), entry.data as Record<string, unknown>, table, this.lookup);
                assertKnownWriteFields(entry.data as Record<string, unknown>, table, { rowIndex, viewer: requestViewer(c), relatedTables: this.lookup });
                assertWriteValuesValid(entry.data as Record<string, unknown>, table, { rowIndex });
                assertFieldOpsValid(entry.data as Record<string, unknown>, table, { rowIndex });
            });

            return this.runIdempotent(c, body, async () => {
                const values = await this.prepareUserUpdates(table, updates.map((entry) => ({
                    uid: String(entry.id),
                    values: entry.data as Record<string, unknown>
                })));
                const written = await driver.updateMany!({
                    path,
                    updates: updates.map((entry, index) => ({
                        id: entry.id as string | number,
                        values: values[index]
                    })),
                });
                return {
                    data: written.map((row) => this.formatResponse(row)),
                    meta: { written: written.length }
                };
            }, (result) => this.respondBulk(c, result, table));
        });

        // POST /collection/bulk/delete — delete many rows as one transaction.
        //
        // A POST rather than `DELETE /bulk` with the ids in the body. That would
        // be the honest verb, and it is the one request shape the HTTP ecosystem
        // handles unreliably: bodies on DELETE are permitted but widely dropped
        // by proxies and CDNs, and several OpenAPI generators ignore
        // `requestBody` on a DELETE operation — so a generated client would send
        // the request with no ids at all, and "delete nothing" is the *good*
        // outcome of that bet. Registered before `/bulk` cannot shadow it because
        // the path is longer and more specific.
        this.router.post(`${basePath}/bulk/delete`, async (c) => {
            this.enforceApiKeyPermission(c, table.slug, "delete");
            const driver = this.getScopedDriver(c);
            const path = table.slug;

            const body = await parseJsonBody(c) as { ids?: unknown; where?: unknown; logical?: unknown };

            // `{ where, logical }`: every row the filter matches, in one
            // statement — `deleteWhere`.
            if (body?.ids === undefined && (body?.where !== undefined || body?.logical !== undefined)) {
                this.assertNoFilteredUserWrite(table);
                const { filter, logical } = this.parseScopedWriteFilter(c, body, table);
                if (!driver.deleteWhere) {
                    throw ApiError.badRequest("This table's data source does not support filtered deletes.", "BULK_UNSUPPORTED");
                }
                return this.runIdempotent(c, body, async () => {
                    const deleted = await driver.deleteWhere!({
                        hard: parseHardDelete(c.req.query(HARD_DELETE_QUERY_PARAM)),
                        path,
                        filter,
                        logical,
                    });
                    return { meta: { deleted } };
                }, (result) => this.respondBulk(c, result, table));
            }

            assertBulkShape(body?.ids, "ids", false);
            const ids = body.ids as unknown[];
            if (ids.length === 0) {
                return c.json({ meta: { deleted: 0 } });
            }
            if (ids.some((id) => typeof id !== "string" && typeof id !== "number")) {
                throw ApiError.badRequest(
                    "Every entry in `ids` must be a string or a number.",
                    "INVALID_BULK_BODY"
                );
            }
            if (!driver.deleteMany) {
                throw ApiError.badRequest(
                    "This table's data source does not support bulk deletes.",
                    "BULK_UNSUPPORTED"
                );
            }

            return this.runIdempotent(c, body, async () => {
                await this.deletingUsers(table, ids.map(String), () => driver.deleteMany!({
                    hard: parseHardDelete(c.req.query(HARD_DELETE_QUERY_PARAM)),
                    path,
                    ids: ids as (string | number)[],
                }));
                return { meta: { deleted: ids.length } };
            }, (result) => c.json(result));
        });

        // POST /collection - Create entity
        this.router.post(basePath, async (c) => {
            this.enforceApiKeyPermission(c, table.slug);
            const driver = this.getScopedDriver(c);
            const body = await parseJsonBody(c);
            return this.createRow(c, driver, ownRow(table.slug), body);
        });

        // PATCH /collection/:id — partial update. PUT is mounted on the same
        // handler for compatibility; see the note on `updateEntity` below.
        const updateEntity = async (c: Context<HonoEnv>) => {
            this.enforceApiKeyPermission(c, table.slug);
            const driver = this.getScopedDriver(c);
            const body = await parseJsonBody(c);
            assertKeyAddress(table, String(c.req.param("id")));
            return this.updateRow(c, driver, ownRow(table.slug), String(c.req.param("id")), body);
        };

        /**
         * The verb that matches what this actually does.
         *
         * The handler merges: it writes the columns in the body and leaves the
         * rest alone, which is what the SDK's `update(id, data: Partial<M>)`
         * sends. PUT was the only route, and PUT means replace — so the
         * generated OpenAPI spec described a full replacement while the server
         * performed a merge, and it reused the *create* input schema for it,
         * `required` fields and all. A client generated from that spec was
         * given a contract the server does not implement, and a spec-validating
         * gateway in front of this API would reject partial updates the server
         * would have accepted.
         *
         * PUT is mounted on the same handler, and is **not** in the generated
         * spec: the contract is PATCH, and a client generated from the spec can
         * only ever send it. The alias exists because dropping it was shipped
         * ahead of the clients that needed it — every published SDK up to and
         * including 0.16.0 sends PUT from `collection.update()`, so a control
         * plane that had already dropped the alias answered `rebase cloud
         * stop | start | restart` with a 404 naming the caller's own collection.
         * A verb removal is only safe once the oldest client in the field speaks
         * the new one.
         *
         * Delete it when no released SDK sends PUT any more — i.e. one release
         * after the first published client whose `update()` sends PATCH, giving
         * the field a version to move to.
         *
         * `Deprecation: true` is RFC 8594's signal, and how a caller finds out
         * before that happens. No `Sunset` date: the removal is gated on which
         * SDKs are in the field rather than on a calendar, and inventing a date
         * we would not honour is worse than saying only what is true. Set inline
         * rather than through a wrapper — a wrapper has to name the handler's
         * return type, and Hono's is worth neither widening nor casting for one
         * header at two call sites.
         */
        this.router.patch(`${basePath}/:id`, updateEntity);
        this.router.put(`${basePath}/:id`, (c) => {
            c.header("Deprecation", "true");
            return updateEntity(c);
        });

        // DELETE /collection/:id - Delete entity
        this.router.delete(`${basePath}/:id`, async (c) => {
            this.enforceApiKeyPermission(c, table.slug);
            const driver = this.getScopedDriver(c);
            assertKeyAddress(table, String(c.req.param("id")));
            return this.deleteRow(c, driver, ownRow(table.slug), String(c.req.param("id")));
        });
    }

    /**
     * Catch-all routes for subcollection paths.
     *
     * Matches URL patterns like:
     *   GET    /authors/111094/posts          → list child collection
     *   GET    /authors/111094/posts/43       → get child entity
     *   POST   /authors/111094/posts          → create child entity
     *   PUT    /authors/111094/posts/43       → update child entity
     *   DELETE /authors/111094/posts/43       → delete child entity
     *
     * The `:rest{.+}` regex param captures the full remainder of the URL
     * path (Hono v4 `*` wildcard does not populate `c.req.param("*")`).
     * We split it into segments and reconstruct the `collectionPath`
     * (e.g. "authors/111094/posts") and optional `id` (e.g. "43").
     *
     * The DataDriver.save / fetchCollection / etc. already know how to
     * resolve multi-segment relation paths, so we just forward to them.
     */
    private createSubcollectionRoutes(): void {
        // Reserved path segments that should NOT be treated as relation names.
        // These are handled by dedicated route handlers (e.g., history routes)
        // mounted on the same data router.
        const RESERVED_SEGMENTS = new Set(["history"]);

        // Helper: parse a path like "authors/111094/posts/43" into
        // { collectionPath: "authors/111094/posts", id: "43" }
        // or "authors/111094/posts" into
        // { collectionPath: "authors/111094/posts", id: undefined }
        const parseSubPath = (rawPath: string): { collectionPath: string; id?: string } | null => {
            const segments = rawPath.split("/").filter(Boolean);
            // A literal "undefined" segment is a client that interpolated a
            // variable it did not have. The whole-`rest` case is already refused
            // by the route guards above; this used to *drop* the segment, so
            // `/authors/123/undefined/posts` was quietly answered with the
            // contents of `/authors/123/posts`. Serving a path nobody asked for
            // is worse than refusing the one they did: the caller gets rows,
            // concludes the address it built was right, and the bug ships.
            if (segments.some(s => s === "undefined")) return null;
            // Need at least 3 segments for a subcollection path (parent/id/child)
            if (segments.length < 3) return null;

            // If any segment is a reserved path (e.g. "history"), this is not a
            // subcollection route — let it fall through to other handlers.
            if (segments.some(s => RESERVED_SEGMENTS.has(s))) return null;

            // Odd segment count → collection path (parent/id/child or parent/id/child/id2/grandchild)
            // Even segment count → entity path   (parent/id/child/id)
            if (segments.length % 2 === 1) {
                return { collectionPath: segments.join("/") };
            } else {
                const id = segments.pop()!;
                return { collectionPath: segments.join("/"),
id };
            }
        };

        // The row a nested path addresses, written through the same methods as
        // the root routes. The driver resolves the table from the path, which is
        // also what scopes the row to its parent.
        const nestedRow = (nested: NestedPath): RowAddress => ({
            served: nested.chain[nested.chain.length - 1],
            path: nested.path,
            name: nested.path
        });

        // GET /<subcollection-path> — list or get single entity
        // Use :rest{.+} instead of * because Hono v4's wildcard doesn't
        // capture into c.req.param("*") — it always returns undefined.
        this.router.get("/:parent/:parentId/:rest{.+}", async (c, next) => {
            const rest = c.req.param("rest");
            if (!rest || rest === "undefined") return next();
            const rawPath = `${c.req.param("parent")}/${c.req.param("parentId")}/${rest}`;
            const parsed = parseSubPath(rawPath);
            if (!parsed) return next();

            const driver = this.getScopedDriver(c);

            // Resolved before the query is parsed, not after: the field-access
            // refusal is part of parsing, and the branch below already needed
            // this collection to narrow its response.
            const nested = this.resolveNestedPath(parsed.collectionPath);
            const nestedTable = nested.chain[nested.chain.length - 1];
            const nestedAccess = { table: nestedTable.table, c };

            this.enforceSubcollectionApiKeyPermission(c, nested);

            if (parsed.id === "count") {
                // GET /parent/:parentId/child/count — count child entities.
                //
                // The count the root route and both listings take, not a copy
                // of its option list. This one kept its own, and each option
                // added to the others was missed here in turn — the logical
                // group first, then `?deleted=`, so a trash view's count
                // reported the live rows.
                return this.countRows(c, nestedTable, c.req.queries(), nested.path);
            } else if (parsed.id) {
                // GET /parent/:parentId/child/:id — single entity
                const queryOptions = this.parseQuery(c.req.queries(), nestedAccess);
                const read = await RestApiGenerator.readRow(driver, nestedRow(nested), parsed.id, queryOptions);
                if (!read) throw this.entityNotFound(nested.path, parsed.id, true);

                // The same tag the row's own address hands out, so a nested
                // write — which compares `If-Match` like the root one — has
                // one to compare.
                if (read.etag) c.header(ETAG_HEADER, read.etag);

                // `?fields=` is advertised on this endpoint too. It reached
                // `queryOptions` and was read by nothing here, so a
                // subcollection read returned every column while the root read
                // narrowed — the same defect `projectResponseFields` exists to
                // fix, surviving on the route family it was never wired into.
                return c.json(projectResponseFields(
                    [read.row],
                    queryOptions.fields,
                    nestedTable.table,
                    { include: queryOptions.include }
                )[0]);
            } else {
                // GET /parent/:parentId/child — list entities.
                //
                // Literally the same call the root list route makes, through
                // the same `readPage`. A child listing used to be served by a
                // second, thinner pipeline that accepted these options and
                // applied only `limit` — so `offset`, `orderBy` and `include`
                // were dropped without a word, and `total` counted rows the
                // filter would have excluded. Rewriting it to match was not
                // enough: every parameter added afterwards had to be remembered
                // in two places, and this is the copy that kept being missed.
                //
                // The collection hoisted above, not a second lookup of the
                // same path: one resolve, so the access check and the read
                // are answered about the same collection.
                return this.listRows(c, nestedTable, c.req.queries(), nested.path);
            }
        });

        // POST /<subcollection-path> — create entity
        this.router.post("/:parent/:parentId/:rest{.+}", async (c, next) => {
            const rest = c.req.param("rest");
            if (!rest || rest === "undefined") return next();
            const rawPath = `${c.req.param("parent")}/${c.req.param("parentId")}/${rest}`;
            const parsed = parseSubPath(rawPath);
            if (!parsed) return next();

            // POST /parent/:parentId/child/query — the nested listing, its
            // parameters in the body, as `POST /<collection>/query` is the
            // root one. A POST to a row's address is otherwise no route, so
            // `query` in the id position names nothing else.
            if (parsed.id === "query") {
                const nested = this.resolveNestedPath(parsed.collectionPath);
                this.enforceSubcollectionApiKeyPermission({ get: c.get, req: { method: "GET" } }, nested);
                return this.listRows(c, nested.chain[nested.chain.length - 1], await this.queryDictFromRequest(c), nested.path);
            }
            // POST /parent/:parentId/child/count — the nested count, its
            // parameters in the body, as `POST /<collection>/count` is the
            // root one. `count` in the id position already names the count on
            // the GET, so it names nothing else here either.
            if (parsed.id === "count") {
                const nested = this.resolveNestedPath(parsed.collectionPath);
                this.enforceSubcollectionApiKeyPermission({ get: c.get, req: { method: "GET" } }, nested);
                return this.countRows(c, nested.chain[nested.chain.length - 1], await this.queryDictFromRequest(c), nested.path);
            }
            if (parsed.id) return next();

            const driver = this.getScopedDriver(c);

            const nested = this.resolveNestedPath(parsed.collectionPath);

            this.enforceSubcollectionApiKeyPermission(c, nested);
            const row = nestedRow(nested);
            const body = await parseJsonBody(c);

            // Refused rather than ignored. An upsert through a parent would
            // match a row wherever it lives and write this parent's key onto
            // it — the reparenting an update through a parent refuses to do.
            if (c.req.query("on_conflict") !== undefined) {
                throw ApiError.badRequest(
                    "`on_conflict` is not accepted on a nested path: a row it matched would be moved " +
                    `under this parent. Send the upsert to '${row.served.table.slug}' directly.`,
                    "INVALID_CONFLICT_TARGET"
                );
            }

            this.assertNestedRelationWritable(c, nested, "create");

            return this.createRow(c, driver, row, body);
        });

        // PATCH /<subcollection-path>/:id — update entity. PUT is mounted on the
        // same handler for compatibility; see `updateEntity` above for why both.
        const updateNested = async (c: Context<HonoEnv>, next: () => Promise<void>) => {
            const rest = c.req.param("rest");
            if (!rest || rest === "undefined") return next();
            const rawPath = `${c.req.param("parent")}/${c.req.param("parentId")}/${rest}`;
            const parsed = parseSubPath(rawPath);
            if (!parsed || !parsed.id) return next();

            const driver = this.getScopedDriver(c);

            const nested = this.resolveNestedPath(parsed.collectionPath);

            this.enforceSubcollectionApiKeyPermission(c, nested);

            const body = await parseJsonBody(c);

            // ── The link's own columns ───────────────────────────────────────
            // `PATCH <c>/<id>/<relation>/<targetId>` with a `_pivot` body edits
            // the many-to-many *link*, not the row on the far side. The same URL
            // with the target's own columns still edits the target: the two are
            // told apart by the key, which is why `_pivot` is reserved and why
            // no property may be called that.
            //
            // They are also mutually exclusive. A body carrying both is a
            // request to do two different writes at one address, and guessing an
            // order for them is how one of the two silently does not happen.
            if (JUNCTION_PIVOT_KEY in body) {
                this.assertNestedRelationWritable(c, nested, "pivot");
                return this.updateRelationPivotFromBody(c, driver, nested, parsed.id, body);
            }

            this.assertNestedRelationWritable(c, nested, "update");

            return this.updateRow(c, driver, nestedRow(nested), parsed.id, body);
        };

        this.router.patch("/:parent/:parentId/:rest{.+}", updateNested);
        // The same alias, for the same reason — see the note on `updateEntity`.
        this.router.put("/:parent/:parentId/:rest{.+}", (c, next) => {
            c.header("Deprecation", "true");
            return updateNested(c, next);
        });

        // DELETE /<subcollection-path>/:id — delete entity
        this.router.delete("/:parent/:parentId/:rest{.+}", async (c, next) => {
            const rest = c.req.param("rest");
            if (!rest || rest === "undefined") return next();
            const rawPath = `${c.req.param("parent")}/${c.req.param("parentId")}/${rest}`;
            const parsed = parseSubPath(rawPath);
            if (!parsed || !parsed.id) return next();

            const driver = this.getScopedDriver(c);

            const nested = this.resolveNestedPath(parsed.collectionPath);

            this.enforceSubcollectionApiKeyPermission(c, nested);

            // Through a many-to-many path this drops the link — a write of the
            // parent's relation.
            this.assertNestedRelationWritable(c, nested, "unlink");

            return this.deleteRow(c, driver, nestedRow(nested), parsed.id, nested.relation.kind === "manyToMany" || nested.relation.kind === "via");
        });
    }

    /**
     * Format successful API response
     */
    private formatResponse<T>(data: T, meta?: Record<string, unknown>): unknown {
        if (meta) {
            return {
                data,
                meta
            };
        }
        return data;
    }



    /**
     * One page of a listing: the rows, and the `meta` that describes them.
     *
     * Written once because it was written twice — the root listing and the
     * nested one each built their own `meta`, from their own idea of what
     * `hasMore` meant, over reads assembled from slightly different option
     * lists. Anything added to one (a cursor, a distinct read, an `include`
     * that now nests) had to be remembered in the other, and the nested route
     * is the one that kept being forgotten.
     *
     * @param collectionPath the path to read — a nested listing passes its own
     *   `parent/:id/child` path, which the driver resolves.
     */
    static async readPage(
        driver: DataDriver,
        served: ServedTable,
        queryOptions: QueryOptions,
        searchString?: string,
        searchExplain?: boolean,
        collectionPath?: string
    ): Promise<{ rows: Record<string, unknown>[]; meta: Record<string, unknown> }> {
        const path = collectionPath ?? served.table.slug;
        const orderBy = orderByEntriesToTuples(queryOptions.orderBy);
        const startAfter = queryOptions.cursor ? cursorToStartAfter(queryOptions.cursor) : undefined;
        const seeking = startAfter !== undefined;

        // A distinct read collapses rows, and `count` counts them — so a
        // `total` would describe a different set from the one served, which is
        // the trap `countRawEntities` documents for `vectorSearch` and soft
        // delete. It cannot be answered without a `COUNT(DISTINCT …)` the
        // driver does not have, so it is not answered — and not counted:
        // the count used to run anyway and be thrown away. `?count=none` asks
        // for the same thing on any listing.
        //
        // A vector search with a threshold is not counted either. Its count is
        // a distance computed for every row of the table — no index serves
        // `distance < t` — beside a page the index serves in a millisecond:
        // 7.2 ms against 1.2 on 20,000 rows × 256 dimensions, and it grows with
        // both (est. ~2 s at 1M × 1,536). Without a threshold the count is the
        // ordinary filtered one, and stays.
        const distinctRead = queryOptions.distinct === true;
        const thresholdedVectorRead = queryOptions.vectorSearch?.threshold !== undefined;
        const counting = !distinctRead && !thresholdedVectorRead && queryOptions.count !== "none";

        // One row past the page wherever `hasMore` cannot come from a count.
        // Under a cursor `offset + rows.length < total` is simply false: every
        // seeked page runs at offset 0, so it compares one page against the
        // whole collection and says "more" forever. Without a count there is
        // nothing to compare against at all. Either way the probe row answers.
        const limit = queryOptions.limit;
        const probing = (seeking || !counting) && limit !== undefined;
        const probeLimit = probing ? limit + 1 : limit;

        // The page and its count, in one transaction where the driver can run
        // them so: one checkout, one identity setup, one snapshot — so `total`
        // counts the rows the page was taken from.
        const read = async (reader: DataDriver) => {
            const fetchService = reader.restFetchService;
            const fetched = fetchService
                ? await fetchService.fetchCollectionForRest(
                    path,
                    {
                        filter: queryOptions.where,
                        // `?or=`/`?and=` were parsed and then dropped right here,
                        // so a filtered read returned every row RLS allowed.
                        logical: queryOptions.logical,
                        limit: probeLimit,
                        // A cursor and an offset describe the same window two
                        // incompatible ways. The parser refuses both together, so
                        // reaching here with a cursor means there is no offset.
                        offset: seeking ? undefined : queryOptions.offset,
                        startAfter,
                        orderBy,
                        searchString,
                        searchExplain,
                        vectorSearch: queryOptions.vectorSearch,
                        fields: queryOptions.fields,
                        distinct: queryOptions.distinct,
                        // `?deleted=include|only`. Unset hides soft-deleted rows.
                        // The root list route used to pass this itself; every
                        // listing goes through here now, the nested one included,
                        // and `countRawEntities` below reads the same flag — a
                        // listing that hides four rows beside a total that counts
                        // them is a page saying "1 of 5".
                        withDeleted: queryOptions.withDeleted
                    },
                    queryOptions.include
                )
                : await RestApiGenerator.fetchRawCollection(
                    reader, served, { ...queryOptions, limit: probeLimit }, searchString, searchExplain, path, startAfter
                );
            const total = counting
                ? await RestApiGenerator.countRawEntities(reader, served, queryOptions, searchString, path)
                : undefined;
            return { fetched, total };
        };
        // One read without a count: nothing to keep on one snapshot with it.
        const { fetched, total } = counting && driver.readTogether
            ? await driver.readTogether(read)
            : await read(driver);
        const fetchService = driver.restFetchService;

        // The probe row is evidence, not data — it is never served.
        const entities = probing ? fetched.slice(0, limit) : fetched;

        const rows = projectResponseFields(
            entities,
            queryOptions.fields,
            served.table,
            { include: queryOptions.include }
        );

        const offset = queryOptions.offset ?? 0;
        // From the probe row wherever one was asked for; from the count
        // otherwise. A read with neither — no count and no limit — returned
        // every row there is.
        const hasMore = probing
            ? fetched.length > (limit ?? 0)
            : total !== undefined && offset + entities.length < total;

        // The cursor for the *next* page, from the last row served. Issued by
        // the driver, which is the only layer that knows which columns address
        // a row; absent where none can describe the page — an ordering with no
        // stored value to seek on, such as relevance — and the caller then
        // pages by offset, exactly as it did before cursors existed.
        const last = entities[entities.length - 1];
        const nextCursor = (hasMore && last && fetchService?.cursorFor)
            ? fetchService.cursorFor(path, last, orderBy)
            : undefined;

        return {
            rows,
            meta: {
                ...(total !== undefined && { total }),
                limit: queryOptions.limit,
                // Always a number, as `PaginationMeta` types it and the
                // in-process door sends it: left off when the request named
                // none, `meta.offset + meta.limit` was NaN on the first page.
                offset: queryOptions.offset ?? 0,
                hasMore,
                ...(nextCursor && { nextCursor })
            }
        };
    }

    /**
     * Fetch raw rows through the driver's `fetchCollection` (the fallback for a
     * driver without a REST read). Takes only what the driver is handed.
     */
    static async fetchRawCollection(
        driver: DataDriver,
        served: ServedTable,
        queryOptions: QueryOptions,
        searchString?: string,
        searchExplain?: boolean,
        collectionPath?: string,
        startAfter?: Record<string, unknown>
    ) {
        const entities = await driver.fetchCollection({
            path: collectionPath ?? served.table.slug,
            filter: queryOptions.where,
            include: queryOptions.include,
            fields: queryOptions.fields,
            distinct: queryOptions.distinct,
            startAfter,
            // The fallback every driver without a `restFetchService` uses —
            // anything a developer registers. It dropped the
            // group exactly as the Postgres path did.
            logical: queryOptions.logical,
            limit: queryOptions.limit,
            // The whole sort, not just its first key: forwarding
            // `orderBy[0].field` alone silently dropped every tie-breaker on
            // the driver-agnostic path, so a two-key sort asked for over HTTP
            // came back ordered by one of them.
            orderBy: orderByEntriesToTuples(queryOptions.orderBy),
            // `?offset=` is a row count. It used to be stringified into
            // `startAfter`, which is a cursor *row* — so the driver was handed
            // "20" where it expected a keyset value and the offset it does
            // understand never arrived. Every page served page one, while the
            // `meta` block this route returns reported the offset that was
            // asked for and computed `hasMore` from it. The same mistake was
            // fixed on the client; this is the server half.
            offset: queryOptions.offset,
            searchString,
            searchExplain,
            vectorSearch: queryOptions.vectorSearch,
            // `?deleted=include|only`, on the driver-agnostic path too. A
            // driver that does not soft-delete ignores it.
            withDeleted: queryOptions.withDeleted
        });

        return entities;
    }

    /**
     * Count the rows of a served table a query matches.
     */
    static async countRawEntities(
        driver: DataDriver,
        served: ServedTable,
        queryOptions: QueryOptions,
        searchString?: string,
        collectionPath?: string
    ): Promise<number> {
        return driver.count ? await driver.count({
            path: collectionPath ?? served.table.slug,
            filter: queryOptions.where,
            // Counted as well as fetched, or `total` describes a different set
            // of rows from the one that was served. `vectorSearch` was the
            // parameter still missing from that list: its `threshold` drops
            // rows on the fetch path, so a similarity-filtered listing reported
            // the size of the plain-filtered set and `hasMore` stayed true
            // across pages that came back empty.
            logical: queryOptions.logical,
            searchString,
            vectorSearch: queryOptions.vectorSearch,
            // Same reasoning again, for soft delete: a listing that hides four
            // rows and a total that counts them is a page saying "1 of 5".
            withDeleted: queryOptions.withDeleted
        }) : 0;
    }

    /**
     * `GET /:collection/aggregate`: `count`/`sum`/`avg`/`min`/`max`, optionally
     * grouped, with the `meta` of a grouped page. The route and the MCP
     * `aggregate_documents` tool both answer through here, so a check made
     * once is made on both.
     *
     * @param select `?select=` as it arrived — `"count(),sum(total)"`.
     * @param groupBy `?groupBy=` as it arrived — `"status,country"`.
     * @param viewer the caller every field rule is judged against.
     * @param lookup any table's descriptor by slug, for an aggregate filter
     *   that reads through a relation.
     */
    static async aggregate(
        driver: DataDriver,
        served: ServedTable,
        queryOptions: QueryOptions,
        select: unknown,
        groupBy: unknown,
        viewer: FieldViewer,
        lookup: TableLookup,
        searchString?: string,
        /** A narrowed credential's scopes, held against every table an aggregate's filter reaches; `undefined` when not narrowed. */
        scopes?: readonly string[]
    ): Promise<{ rows: Record<string, unknown>[]; meta?: { limit: number; offset: number; hasMore: boolean } }> {
        const aggregates = parseAggregateSelect(select);
        if (!aggregates) {
            throw ApiError.badRequest(
                "`select` is required, e.g. `?select=count()` or `?select=sum(total)&groupBy=status`.",
                "MISSING_AGGREGATE_SELECT"
            );
        }

        const fetchService = driver.restFetchService;
        if (!fetchService?.aggregate) {
            // Every non-Postgres driver. A 501 naming the capability rather
            // than a 500 — and emphatically not an empty result set, which
            // reads as "nothing matched" and is the wrong thing to believe
            // about a dashboard.
            throw new ApiError(501, "AGGREGATE_NOT_SUPPORTED",
                "Aggregates are not implemented for this backend's data driver.");
        }

        // `sum(salary)` and `groupBy=salary` read the column as surely as
        // selecting it does — an aggregate is the classic way to read a
        // value you cannot select, one bucket at a time. The query parser
        // has already judged `where`/`orderBy`; these two are parsed here,
        // so they are judged here.
        const groups = parseGroupBy(groupBy);
        // A JSON path reads the column it starts in.
        const columnOf = (field: string): string => field.split("->")[0].trim();
        const groupFields = (groups ?? []).map(group => columnOf(typeof group === "string" ? group : group.field));
        const selected = aggregates.map(a => ({ fn: a.fn, field: a.field === undefined ? undefined : columnOf(a.field) }));
        const table = served.table;
        assertReadableFields(selected.map(a => a.field), table, viewer, "select");
        assertReadableFields(groupFields, table, viewer, "groupBy");
        assertNoHiddenAggregateNames(selected, groupFields, table);
        // An aggregate's own filter reads what it filters on, as `where` does.
        for (const aggregate of aggregates) {
            if (aggregate.filter) {
                assertQueryFieldsReadable({ where: aggregate.filter }, table, viewer, lookup);
                assertRelationReadScopes(scopes, { where: aggregate.filter }, table, lookup);
            }
        }

        // The groups are paged like a listing's rows: `limit` bounds them,
        // `offset` (or `page`) moves past them, `orderBy` sorts them by a
        // group key or an aggregate. Without `groupBy` there is one row,
        // and nothing to sort or skip — so a window there is refused rather
        // than read as nothing, which is also what a cursor is: it names a
        // row to continue after, and a group is not a row.
        const grouped = groups !== undefined && groups.length > 0;
        const orderBy = orderByEntriesToTuples(queryOptions.orderBy);
        if (queryOptions.cursor || (!grouped && (queryOptions.offset || orderBy))) {
            throw ApiError.badRequest(
                queryOptions.cursor
                    ? "An aggregate is not paged by cursor: `after` continues after a row, and a group is not one. " +
                      "Page the groups with `offset` or `page`."
                    : "`offset`, `page` and `orderBy` page through the groups of an aggregate, and without " +
                      "`groupBy` it has one row. Add `groupBy`, or drop them.",
                "INVALID_AGGREGATE_WINDOW"
            );
        }

        // One group past the page, so `hasMore` is known rather than
        // guessed from a page that happened to come back full.
        const limit = queryOptions.limit;
        const rows = await fetchService.aggregate(table.slug, {
            aggregates,
            groupBy: groups,
            filter: queryOptions.where,
            logical: queryOptions.logical,
            searchString,
            limit: grouped && limit !== undefined ? limit + 1 : limit,
            offset: queryOptions.offset,
            orderBy,
            // Same reasoning as the listing and its count: an aggregate
            // that counts stamped rows disagrees with the page beside it.
            withDeleted: queryOptions.withDeleted
        });

        if (!grouped || limit === undefined) return { rows };
        return {
            rows: rows.slice(0, limit),
            meta: { limit, offset: queryOptions.offset ?? 0, hasMore: rows.length > limit }
        };
    }



}
