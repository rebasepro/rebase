/**
 * The review function: propose, list, approve and reject staged changes.
 *
 * Registered as a custom function, so it sits behind the functions router's
 * own authentication: every request arrives with its caller resolved and a
 * driver scoped to that caller. A key reaches it only with
 * `functions:invoke` (or `functions:invoke:<name>`).
 *
 * @module
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { scopeGrants, type BatchWriteOperation, type DataDriver, type TableDescriptor } from "@corabase/types";
import { ApiError, getApiKey, getScopes, getUser, corabase, requireDriver, type HonoEnv } from "@corabase/server/functions";
// The API boundary's write rules, the ones REST, the socket and MCP apply to a
// body before it reaches the driver. `batchWrite` applies none of them.
import { assertFieldOpsValid, assertNoFieldOpsOnCreate, assertWriteRequestValid } from "@corabase/server";
import { isReviewer, mayPropose, scopeForOperation } from "../config/access";
import { findReviewConfigProblems } from "../config/validate";
import {
    STAGED_CHANGE_OPERATIONS,
    STAGED_CHANGE_STATUSES,
    type ReviewConfig,
    type StagedChange,
    type StagedChangeListResponse,
    type StagedChangeOperation,
    type StagedChangeStatus,
    type StagedTableReview
} from "../config/types";
import { createStagedChangeStore, isStagedChangeId, type SqlExecutor, type StagedChangeStore } from "./store";

/** The longest `reason` or `note` kept. */
const MAX_TEXT_LENGTH = 2000;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;
const MAX_BATCH = 100;

/** Options for {@link reviewFunction}. @group Review */
export interface ReviewFunctionOptions {
    /**
     * How statements reach the owner connection. Defaults to `corabase.sql` of
     * the backend serving the request; pass one to run the store elsewhere,
     * or in a test.
     */
    sql?: SqlExecutor;
}

type ReviewContext = Context<HonoEnv>;

/** The staged-table reviews of a configuration, by slug. */
function stagedReviews(config: ReviewConfig): Map<string, StagedTableReview> {
    const reviews = new Map<string, StagedTableReview>();
    for (const [slug, review] of Object.entries(config.collections)) {
        if (review.mode === "staged-table") reviews.set(slug, review);
    }
    return reviews;
}

/** A narrowed credential's grant, or the whole data plane for a person's own session. */
function grants(scopes: string[] | undefined, scope: string, slug: string): boolean {
    return scopes === undefined || scopeGrants(scopes, scope, slug);
}

/** A body as an object, or a 400. */
async function jsonBody(c: ReviewContext): Promise<Record<string, unknown>> {
    const raw = await c.req.text();
    if (!raw.trim()) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new ApiError(400, "BAD_REQUEST", "Invalid JSON body");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new ApiError(400, "BAD_REQUEST", "The request body must be a JSON object.");
    }
    return Object.fromEntries(Object.entries(parsed));
}

/**
 * A value as it reads after a trip through JSON: how a snapshot is stored
 * (`before_data` is JSONB), so a stored snapshot and a fresh read compare by
 * content — a `Date` as its ISO string, object keys in any order.
 */
function canonical(value: unknown): string {
    const plain: unknown = value === undefined
        ? null
        : JSON.parse(JSON.stringify(value, (_key, item: unknown) => typeof item === "bigint" ? item.toString() : item) ?? "null");
    const render = (item: unknown): string => {
        if (item === null || typeof item !== "object") return JSON.stringify(item);
        if (Array.isArray(item)) return `[${item.map(render).join(",")}]`;
        return `{${Object.entries(item)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, entry]) => `${JSON.stringify(key)}:${render(entry)}`)
            .join(",")}}`;
    };
    return render(plain);
}

/** A trimmed, capped string, or null. */
function optionalText(value: unknown): string | null {
    return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, MAX_TEXT_LENGTH) : null;
}

/** A bounded non-negative integer from a query parameter. */
function pageNumber(value: string | undefined, fallback: number, max: number): number {
    const parsed = value === undefined ? NaN : Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.min(parsed, max);
}

/**
 * The review function, ready to register.
 *
 * @example
 * ```ts
 * // functions/review.ts
 * import { reviewFunction } from "@corabase/plugin-review/server";
 * import { review } from "../review";
 *
 * export default reviewFunction(review);
 * ```
 *
 * Routes, under `/api/functions/review`:
 *
 * - `POST /changes` — propose a change (`StageChangeRequest`). Nothing in the
 *   table moves.
 * - `GET /changes?collection=&status=&limit=&offset=` — the changes the caller
 *   reviews, and the caller's own proposals.
 * - `GET /changes/count?collection=&status=` — how many of those there are.
 * - `POST /changes/:id/approve`, `POST /changes/:id/reject` — decide one,
 *   with an optional `{ note }`.
 * - `POST /changes/batch` — decide several (`StagedChangeBatchRequest`); an
 *   approval applies every change in one transaction or none of them.
 *
 * @group Review
 */
export function reviewFunction(config: ReviewConfig, options: ReviewFunctionOptions = {}): Hono<HonoEnv> {
    const reviews = stagedReviews(config);
    const sql: SqlExecutor = options.sql ?? ((query, params) => corabase.sql(query, params ? { params } : undefined));
    const store: StagedChangeStore = createStagedChangeStore(sql);
    let configChecked = false;

    /** The descriptor of the table a slug names on the backend serving the request, when it can say. */
    const tableOf = (c: ReviewContext, slug: string): TableDescriptor | undefined =>
        c.get("services")?.tables().find(table => table.slug === slug);

    /** Any table this backend serves, by slug or SQL name: what a relation in a write names. */
    const relatedTables = (c: ReviewContext) => (name: string): TableDescriptor | undefined => {
        const tables = c.get("services")?.tables() ?? [];
        return tables.find(table => table.slug === name) ?? tables.find(table => table.table === name);
    };

    /**
     * The table a staged change writes, as the backend serving the request
     * describes it. Without its descriptor no write rule can be checked, so
     * the change is refused rather than applied unchecked. The auth table is
     * refused too: its rows are users, and a staged change would write one
     * as a plain row, past the password hashing and the last-admin guard.
     */
    const servedTable = (c: ReviewContext, slug: string): TableDescriptor => {
        const table = tableOf(c, slug);
        if (!table) {
            throw new ApiError(500, "REVIEW_TABLE_UNKNOWN",
                `This backend describes no table "${slug}", so a change to it cannot be checked against the table's write rules.`);
        }
        if (table.auth !== undefined) {
            throw new ApiError(403, "AUTH_TABLE_NOT_REVIEWABLE",
                `"${slug}" is the auth table. Its rows are users, written through the auth adapter's rules, so its changes cannot be staged.`);
        }
        return table;
    };

    /**
     * Hold proposed values to the write rules REST holds a body to, judged
     * with `roles`: unknown, private, read-only and generated columns,
     * per-column `access.write`, values against their column's rules, and
     * field operations (refused on an insert, type-checked on an update).
     * Run with the proposer's roles when a change is proposed and with the
     * reviewer's when it is applied.
     */
    const assertWritable = (
        c: ReviewContext,
        table: TableDescriptor,
        operation: StagedChangeOperation,
        values: Record<string, unknown> | null,
        roles: readonly string[]
    ) => {
        if (operation === "delete") return;
        const data = values ?? {};
        const options = { viewer: { roles },
relatedTables: relatedTables(c) };
        if (operation === "insert") {
            assertWriteRequestValid(data, table, { ...options,
status: "new" });
            assertNoFieldOpsOnCreate(data, "A proposed insert", table);
        } else {
            assertWriteRequestValid(data, table, options);
            assertFieldOpsValid(data, table);
        }
    };

    /** The caller, or a 401; and the configuration checked once against the backend's tables. */
    const prepare = async (c: ReviewContext) => {
        const user = getUser(c);
        if (!user) throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
        const services = c.get("services");
        if (!configChecked && services) {
            const problems = findReviewConfigProblems(config, services.tables());
            if (problems.length > 0) {
                throw new ApiError(500, "REVIEW_CONFIG_INVALID",
                    "The review plugin's configuration does not match this backend's tables: " +
                    problems.map(problem => `${problem.path}: ${problem.message}`).join("; "),
                    { problems });
            }
            configChecked = true;
        }
        await store.ensureTable();
        return { user,
scopes: getScopes(c) };
    };

    /** The staged-table review of a slug, or a 404 naming the ones there are. */
    const reviewOf = (slug: unknown): { slug: string; review: StagedTableReview } => {
        const review = typeof slug === "string" ? reviews.get(slug) : undefined;
        if (typeof slug !== "string" || !review) {
            throw new ApiError(404, "NOT_REVIEWED",
                `"${String(slug)}" has no staged-table review. Reviewed tables: ${[...reviews.keys()].join(", ") || "none"}.`);
        }
        return { slug,
review };
    };

    /** A change as this caller may see it: no snapshot for a key that cannot read the table. */
    const visible = (scopes: string[] | undefined, change: StagedChange): StagedChange =>
        grants(scopes, "data:read", change.collection_slug) ? change : { ...change,
before_data: null };

    /**
     * Check that the caller may decide every change, and that each is still
     * pending — before anything is written.
     *
     * Deciding a change needs the data scope applying it needs, whichever
     * way it is decided. Approving a change the caller proposed is refused
     * unless `allowSelfApproval` is set; `ids` are every id the caller could
     * have proposed under (their user id, and the key they call with).
     */
    const decidable = (
        caller: { roles: string[]; ids: readonly string[] },
        scopes: string[] | undefined,
        changes: StagedChange[],
        action: "approve" | "reject"
    ) => {
        for (const change of changes) {
            const review = reviews.get(change.collection_slug);
            if (!review || !isReviewer(caller.roles, review)) {
                throw new ApiError(403, "NOT_A_REVIEWER", `You do not review "${change.collection_slug}".`);
            }
            if (!grants(scopes, scopeForOperation(change.operation), change.collection_slug)) {
                const wanted = `${scopeForOperation(change.operation)}:${change.collection_slug}`;
                const verb = action === "approve" ? "Approving" : "Rejecting";
                throw new ApiError(403, "SCOPE_MISSING", `${verb} decides a write to "${change.collection_slug}", and this credential does not hold "${wanted}".`,
                    { requiredScope: wanted });
            }
            if (action === "approve" && config.allowSelfApproval !== true &&
                change.actor_id !== null && caller.ids.includes(change.actor_id)) {
                throw new ApiError(403, "SELF_APPROVAL",
                    `You proposed change ${change.id}; another reviewer approves it.`);
            }
            if (change.status !== "pending") {
                throw new ApiError(409, "ALREADY_DECIDED", `Change ${change.id} was already ${change.status}.`);
            }
        }
    };

    /**
     * Refuse a change whose row has moved on since it was proposed: an update
     * or a delete is applied to the row its proposer saw, or not at all.
     *
     * The row is read as the reviewer reads it, and compared with the snapshot
     * on every column both reads hold. A change with no snapshot addresses a
     * row its proposer could not read when proposing, so it has nothing to be
     * compared with and is refused too.
     */
    /** Refuse a change whose row is not, column for column, the row its proposer saw. */
    const assertRowCurrent = (table: TableDescriptor, change: StagedChange, stored: Record<string, unknown> | null | undefined) => {
        const id = change.target_record_id;
        const before = change.before_data;
        if (!stored || !before) {
            throw new ApiError(409, "STALE_CHANGE",
                `Change ${change.id} addresses row "${id}" in "${change.collection_slug}", which ${stored ? "its proposer could not read when proposing it" : "is no longer there"}. Reject it, or ask for a new proposal.`,
                { changeId: change.id });
        }
        const moved = table.columns
            .map(column => column.key)
            .filter(key => key in before && key in stored && canonical(before[key]) !== canonical(stored[key]));
        if (moved.length > 0) {
            throw new ApiError(409, "STALE_CHANGE",
                `Row "${id}" in "${change.collection_slug}" has changed since change ${change.id} was proposed ` +
                `(${moved.map(key => `'${key}'`).join(", ")}). Reject it, or ask for a new proposal.`,
                { changeId: change.id,
fields: moved });
        }
    };

    /** The same check before the batch opens, so a stale batch fails before any write is attempted. */
    const assertCurrent = async (driver: DataDriver, table: TableDescriptor, change: StagedChange) => {
        if (change.operation === "insert") return;
        const id = change.target_record_id;
        assertRowCurrent(table, change, id === null ? null : await driver.fetchOne({ path: change.collection_slug,
id }));
    };

    /**
     * Apply approved changes in one transaction, under the reviewer's own
     * driver: each held to the write rules with the reviewer's roles, and to
     * its row being as it was proposed.
     */
    const apply = async (c: ReviewContext, driver: DataDriver, roles: readonly string[], changes: StagedChange[]) => {
        if (!driver.batchWrite) {
            throw new ApiError(501, "BATCH_UNSUPPORTED", "This backend's data driver cannot apply changes as one transaction.");
        }
        for (const change of changes) {
            const table = servedTable(c, change.collection_slug);
            assertWritable(c, table, change.operation, change.proposed_data, roles);
            await assertCurrent(driver, table, change);
        }
        // A table's data path is its slug; the driver resolves the table from it.
        // The check above reads before the batch opens; a driver that honours
        // row preconditions runs it again on the locked row inside the batch,
        // so no write can land between the check and the approved write.
        const atomic = driver.checksRowPreconditions === true;
        const operations = changes.map((change): BatchWriteOperation => {
            const values = change.proposed_data ?? undefined;
            const table = servedTable(c, change.collection_slug);
            const precondition = atomic && change.operation !== "insert"
                ? { lock: true, check: (stored: Record<string, unknown> | undefined) => assertRowCurrent(table, change, stored) }
                : undefined;
            const base = { path: change.collection_slug, ...(precondition ? { precondition } : {}) };
            if (change.operation === "insert") {
                return { ...base,
op: "create",
values,
...(change.target_record_id !== null ? { id: change.target_record_id } : {}) };
            }
            if (change.operation === "delete") return { ...base,
op: "delete",
id: change.target_record_id };
            return { ...base,
op: "update",
id: change.target_record_id,
values };
        });
        try {
            await driver.batchWrite({ operations });
        } catch (error) {
            // The batch names the failing operation in a wrapper; a stale row
            // is answered as the 409 the check threw, not as a batch failure.
            if (error instanceof Error && error.cause instanceof ApiError && error.cause.code === "STALE_CHANGE") throw error.cause;
            throw error;
        }
    };

    /**
     * Decide changes: claim them (so two reviewers cannot both apply one), then
     * for an approval apply them; an approval whose write fails is put back to
     * pending and the failure answered.
     */
    const decide = async (c: ReviewContext, ids: string[], action: "approve" | "reject", note: string | null) => {
        const { user, scopes } = await prepare(c);
        // A key is how an agent calls; the queue exists so a person decides.
        const apiKey = getApiKey(c);
        if (apiKey && config.allowApiKeyDecisions !== true) {
            throw new ApiError(403, "HUMAN_REVIEW_REQUIRED",
                "Staged changes are approved and rejected by a signed-in person, not with an API key. " +
                "Set `allowApiKeyDecisions` in the review configuration to let keys decide.");
        }
        const changes = await store.getMany(ids);
        if (changes.length !== ids.length) {
            const found = new Set(changes.map(change => change.id));
            throw new ApiError(404, "NOT_FOUND", `No staged change ${ids.find(id => !found.has(id.toLowerCase()))}.`);
        }
        decidable({ roles: user.roles,
ids: apiKey ? [user.uid, apiKey.id] : [user.uid] }, scopes, changes, action);
        const driver = requireDriver(c);
        const claimed = await store.decide(ids, {
            status: action === "approve" ? "approved" : "rejected",
            reviewedBy: user.uid,
            note
        });
        if (claimed.length !== changes.length) {
            await store.reopen(claimed.map(change => change.id));
            throw new ApiError(409, "ALREADY_DECIDED", "Another reviewer decided one of these changes first. Reload the queue.");
        }
        if (action === "approve") {
            try {
                await apply(c, driver, user.roles, changes);
            } catch (error) {
                await store.reopen(claimed.map(change => change.id));
                throw error;
            }
        }
        const order = new Map(ids.map((id, index) => [id.toLowerCase(), index]));
        return claimed.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)).map(change => visible(scopes, change));
    };

    const app = new Hono<HonoEnv>();

    // Propose.
    app.post("/changes", async (c) => {
        const { user, scopes } = await prepare(c);
        const body = await jsonBody(c);
        const { slug, review } = reviewOf(body.collection);
        const operation = body.operation;
        if (typeof operation !== "string" || !STAGED_CHANGE_OPERATIONS.some(op => op === operation)) {
            throw new ApiError(400, "INVALID_STAGED_CHANGE", "`operation` is \"insert\", \"update\" or \"delete\".");
        }
        const op: StagedChangeOperation = operation === "insert" ? "insert" : operation === "delete" ? "delete" : "update";
        if (!mayPropose(user.roles, review, op)) {
            throw new ApiError(403, "MAY_NOT_PROPOSE", `You may not propose a ${op} on "${slug}".`);
        }
        const recordId = typeof body.recordId === "string" || typeof body.recordId === "number"
            ? String(body.recordId)
            : undefined;
        if (op !== "insert" && !recordId) {
            throw new ApiError(400, "INVALID_STAGED_CHANGE", `A proposed ${op} names the row it changes: \`recordId\`.`);
        }
        let data: Record<string, unknown> | null = null;
        if (op !== "delete") {
            if (typeof body.data !== "object" || body.data === null || Array.isArray(body.data)) {
                throw new ApiError(400, "INVALID_STAGED_CHANGE", `A proposed ${op} carries the values it writes: \`data\`, an object.`);
            }
            data = Object.fromEntries(Object.entries(body.data));
        }
        const table = servedTable(c, slug);
        if (data) {
            // A write names a column by its key, or a relation by its name (a
            // belongsTo takes the target's id), as REST takes it.
            const known = new Set([...table.columns.map(column => column.key), ...table.relations.map(relation => relation.name)]);
            const unknown = Object.keys(data).filter(key => !known.has(key));
            if (unknown.length > 0) {
                throw new ApiError(400, "UNKNOWN_FIELD", `"${slug}" has no column ${unknown.map(key => `"${key}"`).join(", ")}.`, { fields: unknown });
            }
        }
        // What the proposer may write, by the rules REST would hold them to:
        // a proposal is not a way to set a column their own write could not.
        assertWritable(c, table, op, data, user.roles);

        // The row as the proposer can read it, through their own row-level
        // security: the snapshot an approval compares the row with.
        //
        // A credential without `data:read` on the table is answered the same
        // whether the row exists or not — its answer never carries the
        // snapshot — so proposing is no way to probe for rows. A change
        // whose row it could not read stays without a snapshot, and its
        // approval answers `STALE_CHANGE`.
        let before: Record<string, unknown> | null = null;
        if (op !== "insert" && recordId) {
            const row = await requireDriver(c).fetchOne({ path: slug,
id: recordId });
            if (row) before = row;
            else if (grants(scopes, "data:read", slug)) throw new ApiError(404, "NOT_FOUND", `No row "${recordId}" in "${slug}".`);
        }

        const apiKey = getApiKey(c);
        const change = await store.insert({
            collection_slug: slug,
            operation: op,
            target_record_id: recordId ?? null,
            before_data: before,
            proposed_data: data,
            actor_type: apiKey ? "api_key" : "user",
            actor_id: apiKey ? apiKey.id : user.uid,
            actor_label: apiKey ? `${apiKey.key_prefix}… · ${apiKey.name}` : user.email ?? user.uid,
            reason: optionalText(body.reason)
        });
        return c.json({ data: visible(scopes, change) }, 201);
    });

    const listFilter = (c: ReviewContext, roles: string[], scopes: string[] | undefined, uid: string, apiKeyId: string | undefined) => {
        const collection = c.req.query("collection");
        if (collection !== undefined) reviewOf(collection);
        const status = c.req.query("status");
        if (status !== undefined && !STAGED_CHANGE_STATUSES.some(known => known === status)) {
            throw new ApiError(400, "BAD_REQUEST", "`status` is \"pending\", \"approved\" or \"rejected\".");
        }
        const reviewable = [...reviews.entries()]
            .filter(([slug, review]) => isReviewer(roles, review) && grants(scopes, "data:read", slug))
            .map(([slug]) => slug);
        const statusFilter: StagedChangeStatus | undefined = status === "pending" || status === "approved" || status === "rejected" ? status : undefined;
        return {
            reviewable,
            actorId: apiKeyId ?? uid,
            ...(collection !== undefined ? { collection } : {}),
            ...(statusFilter ? { status: statusFilter } : {})
        };
    };

    app.get("/changes/count", async (c) => {
        const { user, scopes } = await prepare(c);
        const filter = listFilter(c, user.roles, scopes, user.uid, getApiKey(c)?.id);
        const { total } = await store.list({ ...filter,
limit: 0,
offset: 0 });
        return c.json({ count: total });
    });

    app.get("/changes", async (c) => {
        const { user, scopes } = await prepare(c);
        const filter = listFilter(c, user.roles, scopes, user.uid, getApiKey(c)?.id);
        const limit = pageNumber(c.req.query("limit"), DEFAULT_PAGE, MAX_PAGE);
        const offset = pageNumber(c.req.query("offset"), 0, Number.MAX_SAFE_INTEGER);
        const { changes, total } = await store.list({ ...filter,
limit,
offset });
        const response: StagedChangeListResponse = {
            data: changes.map(change => visible(scopes, change)),
            meta: { total,
limit,
offset,
hasMore: offset + changes.length < total }
        };
        return c.json(response);
    });

    app.post("/changes/batch", async (c) => {
        const body = await jsonBody(c);
        const action = body.action;
        if (action !== "approve" && action !== "reject") {
            throw new ApiError(400, "BAD_REQUEST", "`action` is \"approve\" or \"reject\".");
        }
        const ids = body.ids;
        if (!Array.isArray(ids) || ids.length === 0 || !ids.every(isStagedChangeId)) {
            throw new ApiError(400, "BAD_REQUEST", "`ids` is a non-empty array of staged change ids.");
        }
        if (ids.length > MAX_BATCH) {
            throw new ApiError(400, "BATCH_TOO_LARGE", `At most ${MAX_BATCH} changes in one batch; this one has ${ids.length}.`);
        }
        const unique = [...new Set(ids.map(id => id.toLowerCase()))];
        return c.json({ data: await decide(c, unique, action, optionalText(body.note)) });
    });

    for (const action of ["approve", "reject"] as const) {
        app.post(`/changes/:id/${action}`, async (c) => {
            const id = c.req.param("id");
            if (!isStagedChangeId(id)) throw new ApiError(404, "NOT_FOUND", `No staged change ${id}.`);
            const body = await jsonBody(c);
            const [change] = await decide(c, [id.toLowerCase()], action, optionalText(body.note));
            return c.json({ data: change });
        });
    }

    return app;
}
