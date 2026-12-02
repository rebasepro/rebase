/**
 * @jest-environment node
 *
 * The review function's own rules, against an in-memory store and a fake
 * driver: what a proposal may write, who may decide it, and when an approval
 * may still land. The e2e suite runs the same routes over a real backend.
 */
import { beforeEach, describe, expect, it } from "@jest/globals";
import { Hono } from "hono";
import { col, defineAuthTable, defineTable, type BatchWriteProps, type DataDriver, type TableDescriptor } from "@corabase/types";
import { compileTables } from "@corabase/common";
import { reviewFunction, type ReviewConfig, type SqlExecutor, type StagedChange } from "../src/server";
import { readStagedChange } from "../src/hooks/useReviewApi";

const [orders, users] = compileTables([
    defineTable("orders", {
        columns: {
            id: col.uuid().primaryKey().defaultRandom(),
            total: col.integer().validate({ min: 0 }),
            secret: col.text().private(),
            locked: col.text().readOnly(),
            discount: col.integer().access({ write: ["ops"] }),
            updated_at: col.timestamp({ withTimezone: true })
        },
        rls: "admin-only"
    }),
    defineAuthTable("users", {
        columns: {
            id: col.uuid().primaryKey().defaultRandom(),
            email: col.text()
        },
        rls: "admin-only"
    })
]);

const ROW = "11111111-1111-4111-8111-111111111111";
const MISSING = "99999999-9999-4999-8999-999999999999";

/** `corabase.staged_changes`, as the store's statements use it, in memory. */
function memoryStore(): { sql: SqlExecutor; rows: Map<string, Record<string, unknown>> } {
    const rows = new Map<string, Record<string, unknown>>();
    let next = 0;
    const sql: SqlExecutor = async (query, params = []) => {
        const text = query.replace(/\s+/g, " ").trim();
        if (text.startsWith("INSERT INTO corabase.staged_changes")) {
            next += 1;
            const id = `00000000-0000-4000-8000-${String(next).padStart(12, "0")}`;
            const row: Record<string, unknown> = {
                id,
                collection_slug: params[0],
                operation: params[1],
                target_record_id: params[2],
                before_data: params[3],
                proposed_data: params[4],
                status: "pending",
                actor_type: params[5],
                actor_id: params[6],
                actor_label: params[7],
                reason: params[8],
                reviewed_by: null,
                reviewed_at: null,
                review_note: null,
                created_at: new Date().toISOString()
            };
            rows.set(id, row);
            return [{ ...row }];
        }
        if (text.startsWith("SELECT") && text.includes("WHERE id = ANY")) {
            const ids = params[0];
            return Array.isArray(ids) ? ids.flatMap(id => rows.has(String(id)) ? [{ ...rows.get(String(id)) }] : []) : [];
        }
        if (text.startsWith("UPDATE") && text.includes("AND status = 'pending'")) {
            const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
            return ids.flatMap(id => {
                const row = rows.get(id);
                if (!row || row.status !== "pending") return [];
                Object.assign(row, { status: params[1],
reviewed_by: params[2],
reviewed_at: new Date().toISOString(),
review_note: params[3] });
                return [{ ...row }];
            });
        }
        if (text.startsWith("UPDATE") && text.includes("SET status = 'pending'")) {
            const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
            for (const id of ids) {
                const row = rows.get(id);
                if (row) Object.assign(row, { status: "pending",
reviewed_by: null,
reviewed_at: null,
review_note: null });
            }
            return [];
        }
        return [];
    };
    return { sql,
rows };
}

/**
 * A driver over one table's rows, recording what `batchWrite` was handed. It
 * honours row preconditions as the Postgres driver does: each operation's
 * check sees the row as it is inside the batch, and a refusal comes out
 * wrapped, naming the operation, with the cause, status and code kept.
 * `duringBatch` is a write that lands after the pre-check and before the batch.
 */
function fakeDriver(table: Map<string, Record<string, unknown>>, writes: BatchWriteProps[], duringBatch?: () => void): DataDriver {
    const driver: DataDriver = {
        key: "fake",
        checksRowPreconditions: true,
        fetchCollection: async () => [],
        fetchOne: async ({ id }) => {
            const row = table.get(String(id));
            return row ? { ...row } : undefined;
        },
        save: async ({ values }) => ({ ...values }),
        delete: async () => undefined,
        checkUniqueField: async () => true,
        batchWrite: async (props) => {
            duringBatch?.();
            for (const [index, operation] of props.operations.entries()) {
                if (!operation.precondition) continue;
                const stored = table.get(String(operation.id));
                try {
                    await operation.precondition.check(stored ? { ...stored } : undefined);
                } catch (error) {
                    const failure = error instanceof Error ? error : new Error(String(error));
                    throw Object.assign(new Error(`Operation ${index} failed: ${failure.message}`, { cause: failure }), {
                        statusCode: "statusCode" in failure ? failure.statusCode : undefined,
                        code: "code" in failure ? failure.code : undefined
                    });
                }
            }
            writes.push({ operations: props.operations });
            return props.operations.map(() => null);
        }
    };
    return driver;
}

/** What the functions router puts on a request, as much of it as the review function reads. */
interface TestEnv {
    Variables: {
        user: { uid: string; roles: string[] };
        scopes: string[];
        apiKey: { id: string; name: string; key_prefix: string };
        services: { tables: () => readonly TableDescriptor[] };
        driver: DataDriver;
    };
}

interface Caller {
    uid: string;
    roles: string[];
    scopes?: string[];
    apiKey?: { id: string; name: string; key_prefix: string };
}

describe("reviewFunction", () => {
    let store: ReturnType<typeof memoryStore>;
    let table: Map<string, Record<string, unknown>>;
    let writes: BatchWriteProps[];
    /** A write that lands between the approval's pre-check and its batch, when a test sets one. */
    let duringBatch: (() => void) | undefined;

    const config: ReviewConfig = {
        collections: {
            orders: { mode: "staged-table",
agentRoles: ["agent"],
reviewerRoles: ["ops"] }
        }
    };

    const agent: Caller = { uid: "agent-user",
roles: ["agent"] };
    const agentKey: Caller = {
        uid: "api-key:key-1",
        roles: ["agent"],
        scopes: ["functions:invoke:review", "data:read:orders"],
        apiKey: { id: "key-1",
name: "outreach",
key_prefix: "rk_live_abc" }
    };
    const blindKey: Caller = { ...agentKey,
scopes: ["functions:invoke:review"] };
    const ops: Caller = { uid: "ops-user",
roles: ["ops"] };

    function appFor(review: ReviewConfig = config, tables: TableDescriptor[] = [orders, users]) {
        const app = new Hono<TestEnv>();
        let caller: Caller = agent;
        app.onError((error) => {
            const status = "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : 500;
            const code = "code" in error && typeof error.code === "string" ? error.code : "INTERNAL";
            return new Response(JSON.stringify({ error: { code,
message: error.message } }), {
                status,
                headers: { "Content-Type": "application/json" }
            });
        });
        app.use("*", async (c, next) => {
            c.set("user", { uid: caller.uid,
roles: caller.roles });
            if (caller.scopes) c.set("scopes", caller.scopes);
            if (caller.apiKey) c.set("apiKey", caller.apiKey);
            c.set("services", { tables: () => tables });
            c.set("driver", fakeDriver(table, writes, duringBatch));
            await next();
        });
        app.route("/", reviewFunction(review, { sql: store.sql }));
        return {
            as(next: Caller) {
                caller = next;
                return this;
            },
            async call(path: string, body?: unknown): Promise<{ status: number; code?: string; data?: StagedChange }> {
                const response = await app.request(path, {
                    method: body === undefined ? "GET" : "POST",
                    headers: { "Content-Type": "application/json" },
                    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
                });
                const json: unknown = await response.json();
                const record = typeof json === "object" && json !== null ? Object.fromEntries(Object.entries(json)) : {};
                const error = typeof record.error === "object" && record.error !== null ? Object.fromEntries(Object.entries(record.error)) : {};
                return {
                    status: response.status,
                    code: typeof error.code === "string" ? error.code : undefined,
                    data: typeof record.data === "object" && record.data !== null && !Array.isArray(record.data) ? readStagedChange(record.data) : undefined
                };
            }
        };
    }

    beforeEach(() => {
        store = memoryStore();
        writes = [];
        duringBatch = undefined;
        table = new Map([[ROW, { id: ROW,
total: 10,
secret: "s",
locked: "l",
discount: 0,
updated_at: new Date("2026-11-01T10:00:00.000Z") }]]);
    });

    async function propose(app: ReturnType<typeof appFor>, who: Caller, body: Record<string, unknown>) {
        return app.as(who).call("/changes", { collection: "orders",
...body });
    }

    describe("F-02: a proposal is held to the API boundary's write rules", () => {
        it.each([
            ["a private column", { secret: "x" }, "VALIDATION_EXCLUDED_FIELDS"],
            ["a read-only column", { locked: "x" }, "VALIDATION_EXCLUDED_FIELDS"],
            ["an invalid field operation", { total: { $inc: "lots" } }, "INVALID_FIELD_OPERATION"],
            ["a value its column refuses", { total: -5 }, "VALIDATION_CONSTRAINT"]
        ])("refuses %s", async (_what, data, code) => {
            const app = appFor();
            const answer = await propose(app, agent, { operation: "update",
recordId: ROW,
data });
            expect(answer).toMatchObject({ status: 400,
code });
            expect(store.rows.size).toBe(0);
        });

        it("refuses a field operation on an insert", async () => {
            const answer = await propose(appFor(), agent, { operation: "insert",
data: { total: { $inc: 1 } } });
            expect(answer).toMatchObject({ status: 400,
code: "INVALID_FIELD_OPERATION" });
        });

        it("checks a stored proposal again when it is applied", async () => {
            const app = appFor();
            const staged = await propose(app, agent, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            expect(staged.status).toBe(201);
            // A proposal stored before the rules held, or edited in the table.
            const row = store.rows.get(staged.data!.id)!;
            row.proposed_data = JSON.stringify({ total: 12,
secret: "leaked" });
            const approved = await app.as(ops).call(`/changes/${staged.data!.id}/approve`, {});
            expect(approved).toMatchObject({ status: 400,
code: "VALIDATION_EXCLUDED_FIELDS" });
            expect(writes).toHaveLength(0);
            expect(store.rows.get(staged.data!.id)!.status).toBe("pending");
        });

        it("refuses staging the auth table, in the configuration and at runtime", async () => {
            const review: ReviewConfig = { collections: { users: { mode: "staged-table" } } };
            const app = appFor(review);
            const answer = await app.as({ uid: "a",
roles: ["admin"] }).call("/changes", { collection: "users",
operation: "insert",
data: { email: "x@y.z" } });
            expect(answer).toMatchObject({ status: 500,
code: "REVIEW_CONFIG_INVALID" });
        });

        it("refuses a table the backend does not describe rather than apply it unchecked", async () => {
            const app = appFor(config, []);
            // The configuration check needs the table; without services it is
            // skipped, and the runtime check still refuses.
            const answer = await propose(app, agent, { operation: "insert",
data: { total: 1 } });
            expect(answer.status).toBe(500);
            expect(writes).toHaveLength(0);
        });
    });

    describe("F-09: who proposes, and the row an approval lands on", () => {
        it("refuses a column the proposer's roles may not write, and takes it from a role that may", async () => {
            const app = appFor();
            expect(await propose(app, agent, { operation: "update",
recordId: ROW,
data: { discount: 50 } }))
                .toMatchObject({ status: 400,
code: "FIELD_NOT_WRITABLE" });
            expect((await propose(app, ops, { operation: "update",
recordId: ROW,
data: { discount: 50 } })).status).toBe(201);
        });

        it("answers 409 and leaves the change pending when the row moved on", async () => {
            const app = appFor();
            const staged = await propose(app, agent, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            table.set(ROW, { ...table.get(ROW)!,
total: 99,
updated_at: new Date("2026-11-02T10:00:00.000Z") });
            const approved = await app.as(ops).call(`/changes/${staged.data!.id}/approve`, {});
            expect(approved).toMatchObject({ status: 409,
code: "STALE_CHANGE" });
            expect(writes).toHaveLength(0);
            expect(store.rows.get(staged.data!.id)!.status).toBe("pending");
        });

        it("answers 409 when the row moves between the check and the write, and writes nothing", async () => {
            const app = appFor();
            const staged = await propose(app, agent, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            duringBatch = () => table.set(ROW, { ...table.get(ROW)!,
total: 99 });
            const approved = await app.as(ops).call(`/changes/${staged.data!.id}/approve`, {});
            duringBatch = undefined;
            expect(approved).toMatchObject({ status: 409,
code: "STALE_CHANGE" });
            expect(writes).toHaveLength(0);
            expect(store.rows.get(staged.data!.id)!.status).toBe("pending");
        });

        it("hands the batch a locking precondition for an update", async () => {
            const app = appFor();
            const update = await propose(app, agent, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            expect((await app.as(ops).call(`/changes/${update.data!.id}/approve`, {})).status).toBe(200);
            expect(writes[0].operations[0].precondition?.lock).toBe(true);
        });

        it("answers 409 for a delete whose row is gone", async () => {
            const app = appFor();
            const staged = await propose(app, agent, { operation: "delete",
recordId: ROW });
            table.delete(ROW);
            expect(await app.as(ops).call(`/changes/${staged.data!.id}/approve`, {})).toMatchObject({ status: 409,
code: "STALE_CHANGE" });
            expect(writes).toHaveLength(0);
        });

        it("applies a change whose row is as it was proposed (dates compared by content)", async () => {
            const app = appFor();
            const staged = await propose(app, agent, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            const approved = await app.as(ops).call(`/changes/${staged.data!.id}/approve`, {});
            expect(approved).toMatchObject({ status: 200,
data: { status: "approved" } });
            expect(writes).toEqual([{ operations: [expect.objectContaining({ path: "orders",
op: "update",
id: ROW,
values: { total: 12 } })] }]);
        });
    });

    describe("F-05: a person decides, and not their own proposal", () => {
        it("refuses an API key's approval and rejection unless the configuration allows it", async () => {
            const app = appFor();
            const staged = await propose(app, agent, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            const opsKey: Caller = { uid: "api-key:key-2",
roles: ["ops"],
scopes: ["functions:invoke:review", "data:write:orders"],
apiKey: { id: "key-2",
name: "ops-bot",
key_prefix: "rk_live_ops" } };
            expect(await app.as(opsKey).call(`/changes/${staged.data!.id}/approve`, {})).toMatchObject({ status: 403,
code: "HUMAN_REVIEW_REQUIRED" });
            expect(await app.as(opsKey).call(`/changes/${staged.data!.id}/reject`, {})).toMatchObject({ status: 403,
code: "HUMAN_REVIEW_REQUIRED" });
            expect(await app.as(opsKey).call("/changes/batch", { action: "approve",
ids: [staged.data!.id] })).toMatchObject({ status: 403,
code: "HUMAN_REVIEW_REQUIRED" });

            const allowing = appFor({ ...config,
allowApiKeyDecisions: true });
            const again = await propose(allowing, agent, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            expect((await allowing.as(opsKey).call(`/changes/${again.data!.id}/approve`, {})).status).toBe(200);
        });

        it("refuses approving your own proposal, by user id or by key, unless allowSelfApproval", async () => {
            const app = appFor();
            const own = await propose(app, ops, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            expect(await app.as(ops).call(`/changes/${own.data!.id}/approve`, {})).toMatchObject({ status: 403,
code: "SELF_APPROVAL" });
            // Withdrawing your own proposal is fine.
            expect((await app.as(ops).call(`/changes/${own.data!.id}/reject`, {})).status).toBe(200);

            const keyed = appFor({ ...config,
allowApiKeyDecisions: true });
            const reviewerKey: Caller = { uid: "api-key:key-3",
roles: ["ops"],
scopes: ["functions:invoke:review", "data:read:orders", "data:write:orders"],
apiKey: { id: "key-3",
name: "ops-bot",
key_prefix: "rk_live_ops" } };
            const byKey = await propose(keyed, reviewerKey, { operation: "update",
recordId: ROW,
data: { total: 13 } });
            expect(await keyed.as(reviewerKey).call(`/changes/${byKey.data!.id}/approve`, {})).toMatchObject({ status: 403,
code: "SELF_APPROVAL" });

            const allowing = appFor({ ...config,
allowSelfApproval: true });
            const mine = await propose(allowing, ops, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            expect((await allowing.as(ops).call(`/changes/${mine.data!.id}/approve`, {})).status).toBe(200);
        });

        it("requires the data scope for a rejection as for an approval", async () => {
            const app = appFor({ ...config,
allowApiKeyDecisions: true });
            const staged = await propose(app, agent, { operation: "delete",
recordId: ROW });
            const narrowKey: Caller = { uid: "api-key:key-4",
roles: ["ops"],
scopes: ["functions:invoke:review", "data:read:orders"],
apiKey: { id: "key-4",
name: "ops-bot",
key_prefix: "rk_live_ops" } };
            expect(await app.as(narrowKey).call(`/changes/${staged.data!.id}/reject`, {})).toMatchObject({ status: 403,
code: "SCOPE_MISSING" });
        });
    });

    describe("F-12: proposing is no existence oracle", () => {
        it("answers a key without data:read the same for a missing row as for an existing one", async () => {
            const app = appFor();
            const existing = await propose(app, blindKey, { operation: "update",
recordId: ROW,
data: { total: 12 } });
            const missing = await propose(app, blindKey, { operation: "update",
recordId: MISSING,
data: { total: 12 } });
            expect(existing.status).toBe(201);
            expect(missing.status).toBe(201);
            expect(existing.data!.before_data).toBeNull();
            expect(missing.data!.before_data).toBeNull();
            // The approval of the change to a row nobody could read is stale.
            expect(await app.as(ops).call(`/changes/${missing.data!.id}/approve`, {})).toMatchObject({ status: 409,
code: "STALE_CHANGE" });
            // The one whose row exists kept its snapshot, and applies.
            expect((await app.as(ops).call(`/changes/${existing.data!.id}/approve`, {})).status).toBe(200);
        });

        it("still answers 404 to a caller that may read the table", async () => {
            expect(await propose(appFor(), agentKey, { operation: "update",
recordId: MISSING,
data: { total: 12 } }))
                .toMatchObject({ status: 404,
code: "NOT_FOUND" });
        });
    });
});
