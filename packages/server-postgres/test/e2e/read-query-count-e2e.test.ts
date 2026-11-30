/**
 * E2E: what one REST read costs the database — statements per request, and
 * rows sent back by them — on a booted schema, through the routes and the
 * request-scoped driver the auth middleware builds.
 *
 * ## Why this is pinned
 *
 * A read path gets slow one statement at a time, and every one of those
 * statements is correct on its own: a second transaction for the count, a
 * query to re-read foreign keys the rows already carry, a related table read
 * whole and cut down in JavaScript. None of that fails a behaviour test. So
 * this file counts what node-postgres actually sends, at two page sizes:
 *
 * - the count of statements does not grow with the page (no per-row N+1), for
 *   every relation kind and for a nested include;
 * - the count itself stays at the number written here, so an extra round trip
 *   is a red test rather than a slower request nobody profiles;
 * - a per-relation `limit` is applied by Postgres, so the rows that leave the
 *   database are the rows served, not every related row of every parent.
 *
 * The figures in the tables below are the budget. Lowering one is welcome;
 * raising one needs a reason in the commit that does it.
 *
 * Requires Docker.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer } from "node:http";
import pg from "pg";
import { Hono } from "hono";
import type { DataDriver, User } from "@corabase/types";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";

import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { createPostgresAdapter } from "../../src/PostgresAdapter.js";
import { createPostgresDatabaseConnection } from "../../src/connection.js";
import { initializeCorabaseBackend, _resetCorabaseMock } from "../../../server/src/index.js";
import { RestApiGenerator } from "../../../server/src/api/rest/api-generator.js";
import { errorHandler } from "../../../server/src/api/errors.js";
import type { HonoEnv } from "../../../server/src/api/types.js";
import { testUser } from "./test-user.js";
import { tablesFrom, tablesFromCollections } from "../helpers/tables.js";

// ── statement capture ───────────────────────────────────────────────────────

interface Statement {
    text: string;
    /** Rows the statement returned to Node. */
    rows: number;
}

let capturing = false;
let statements: Statement[] = [];
/** Messages sent and answered: a pipelined batch of statements is one. */
let roundTrips = 0;

type QueryResultLike = { rowCount?: number | null; rows?: unknown[] } | undefined;
type QueryCallback = (error: unknown, result: QueryResultLike) => void;

const rowsOf = (result: QueryResultLike): number =>
    Array.isArray(result?.rows) ? result.rows.length : (result?.rowCount ?? 0);

const originalQuery = pg.Client.prototype.query;
// Every statement drizzle sends goes through `Client#query`, whether it came
// in through the pool (callback form) or a checked-out transaction client
// (promise form). Both are counted, with the rows each one returned.
pg.Client.prototype.query = function capture(this: pg.Client, ...args: unknown[]) {
    const call: (this: pg.Client, ...a: unknown[]) => unknown = originalQuery;
    if (!capturing) return call.apply(this, args);
    const first = args[0];
    roundTrips += 1;
    // A pipelined batch (`PipelinedQuery`) is one round trip carrying several
    // statements: each is counted, and the rows are the last one's.
    const batch = (first as { statements?: { text: string }[] } | undefined)?.statements;
    const texts = Array.isArray(batch)
        ? batch.map(statement => statement.text)
        : [typeof first === "string" ? first : String((first as { text?: unknown })?.text ?? first)];
    const entries: Statement[] = texts.map(text => ({ text: text.replace(/\s+/g, " ").trim(), rows: 0 }));
    statements.push(...entries);
    const entry = entries[entries.length - 1];
    const submitted = first as { callback?: QueryCallback } | undefined;
    if (Array.isArray(batch) && typeof submitted?.callback === "function") {
        const callback = submitted.callback;
        submitted.callback = (error: unknown, result: QueryResultLike) => {
            entry.rows = rowsOf(result);
            callback(error, result);
        };
        return call.apply(this, args);
    }
    const last = args[args.length - 1];
    if (typeof last === "function") {
        const callback = last as QueryCallback;
        args[args.length - 1] = (error: unknown, result: QueryResultLike) => {
            entry.rows = rowsOf(result);
            callback(error, result);
        };
        return call.apply(this, args);
    }
    const out = call.apply(this, args);
    if (out && typeof (out as Promise<unknown>).then === "function") {
        return (out as Promise<QueryResultLike>).then((result) => {
            entry.rows = rowsOf(result);
            return result;
        });
    }
    return out;
} as typeof pg.Client.prototype.query;

// ── collections ─────────────────────────────────────────────────────────────

const companies: LegacyCollectionConfig = {
    name: "Companies", slug: "companies", table: "companies",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        name: { name: "Name", type: "string" }
    }
};

const authors: LegacyCollectionConfig = {
    name: "Authors", slug: "authors", table: "authors",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        name: { name: "Name", type: "string" },
        company: { name: "Company", type: "relation", relation: { kind: "belongsTo", target: () => companies, localKey: "company_id" } },
        // A one-step `via` whose last `to` is a foreign key, not the target's key.
        writings: {
            name: "Writings", type: "relation",
            relation: {
                kind: "via", target: () => posts, cardinality: "many",
                joinPath: [{ table: "posts", on: { from: "id", to: "author_id" } }]
            }
        }
    }
};

const tags: LegacyCollectionConfig = {
    name: "Tags", slug: "tags", table: "tags",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        name: { name: "Name", type: "string" }
    }
};

const comments: LegacyCollectionConfig = {
    name: "Comments", slug: "comments", table: "comments",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        body: { name: "Body", type: "string" },
        createdAt: { name: "Created", type: "date", columnName: "created_at" },
        post: { name: "Post", type: "relation", relation: { kind: "belongsTo", target: () => posts, localKey: "post_id" } }
    }
};

const postDetails: LegacyCollectionConfig = {
    name: "Post details", slug: "post_details", table: "post_details",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        summary: { name: "Summary", type: "string" },
        post: { name: "Post", type: "relation", relation: { kind: "belongsTo", target: () => posts, localKey: "post_id" } }
    }
};

const posts: LegacyCollectionConfig = {
    name: "Posts", slug: "posts", table: "posts",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        title: { name: "Title", type: "string" },
        views: { name: "Views", type: "number" },
        author: { name: "Author", type: "relation", relation: { kind: "belongsTo", target: () => authors, localKey: "author_id" } },
        comments: { name: "Comments", type: "relation", relation: { kind: "hasMany", target: () => comments, foreignKeyOnTarget: "post_id" } },
        tags: {
            name: "Tags", type: "relation",
            relation: { kind: "manyToMany", target: () => tags, through: { table: "posts_tags", sourceColumn: "post_id", targetColumn: "tag_id" } }
        },
        detail: { name: "Detail", type: "relation", relation: { kind: "hasOne", target: () => postDetails, foreignKeyOnTarget: "post_id" } },
        // Written in column terms, as the `JoinStep` docs say to.
        company: {
            name: "Company", type: "relation",
            relation: {
                kind: "via", target: () => companies, cardinality: "one",
                joinPath: [
                    { table: "authors", on: { from: "author_id", to: "id" } },
                    { table: "companies", on: { from: "company_id", to: "id" } }
                ]
            }
        }
    }
};

// A wide to-many pair for the per-relation `limit`: 2,000 messages and 300
// labels under every thread.
const labels: LegacyCollectionConfig = {
    name: "Labels", slug: "labels", table: "labels",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        name: { name: "Name", type: "string" }
    }
};

const messages: LegacyCollectionConfig = {
    name: "Messages", slug: "messages", table: "messages",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        body: { name: "Body", type: "string" },
        rank: { name: "Rank", type: "number" },
        thread: { name: "Thread", type: "relation", relation: { kind: "belongsTo", target: () => threads, localKey: "thread_id" } }
    }
};

const threads: LegacyCollectionConfig = {
    name: "Threads", slug: "threads", table: "threads",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        title: { name: "Title", type: "string" },
        messages: { name: "Messages", type: "relation", relation: { kind: "hasMany", target: () => messages, foreignKeyOnTarget: "thread_id" } },
        labels: {
            name: "Labels", type: "relation",
            relation: { kind: "manyToMany", target: () => labels, through: { table: "threads_labels", sourceColumn: "thread_id", targetColumn: "label_id" } }
        }
    }
};

const ALL = [companies, authors, tags, comments, postDetails, posts, labels, messages, threads];
const USER: User = testUser("query-count-user", ["admin"]);

const THREADS = 100;
const MESSAGES_PER_THREAD = 2_000;
const LABELS_PER_THREAD = 300;

type Row = Record<string, unknown>;

describe("REST read cost: statements and rows per request (E2E)", () => {
    let container: PgContainer;
    let admin: pg.Client;
    let connection: ReturnType<typeof createPostgresDatabaseConnection>;
    let backend: Awaited<ReturnType<typeof initializeCorabaseBackend>>;
    const app = new Hono<HonoEnv>();
    const originalNodeEnv = process.env.NODE_ENV;

    /** One request, with every statement it sent. */
    async function measure(path: string): Promise<{ status: number; json: { data?: Row[]; meta?: Row } & Row; statements: Statement[]; roundTrips: number }> {
        statements = [];
        roundTrips = 0;
        capturing = true;
        let res: Response;
        let text: string;
        try {
            res = await app.request(`/api/data${path}`);
            text = await res.text();
        } finally {
            capturing = false;
        }
        const captured = statements;
        statements = [];
        if (res.status !== 200) throw new Error(`${path} answered ${res.status}: ${text.slice(0, 500)}`);
        return { status: res.status, json: JSON.parse(text), statements: captured, roundTrips };
    }

    /** The statements that read `table`, by its quoted name in a FROM or JOIN. */
    const reading = (captured: Statement[], table: string) =>
        captured.filter(s => new RegExp(`(from|join) "${table}"`, "i").test(s.text));

    /**
     * A request's cost, split the way it is budgeted: the transactions it
     * opened, and the statements that did its work. A transaction's own
     * ceremony — BEGIN, the identity GUCs and role switch, COMMIT — is the
     * request pipeline's to count, and is left out of `work` so a change there
     * moves one number, not every row of the table below.
     */
    const cost = (captured: Statement[]) => {
        const ceremony = (text: string) =>
            /^(begin|commit|rollback|savepoint|release)\b/i.test(text)
            || /^select set_config\(/i.test(text)
            || /^set local /i.test(text);
        return {
            transactions: captured.filter(s => /^begin\b/i.test(s.text)).length,
            work: captured.filter(s => !ceremony(s.text)).map(s => s.text)
        };
    };

    beforeAll(async () => {
        process.env.NODE_ENV = "test";
        container = await startPgContainer();
        for (let i = 0; ; i++) {
            try {
                admin = new pg.Client({ connectionString: container.connectionString });
                await admin.connect();
                break;
            } catch (e) {
                if (i >= 10) throw e;
                await new Promise(r => setTimeout(r, 1000));
            }
        }

        connection = createPostgresDatabaseConnection(container.connectionString);
        backend = await initializeCorabaseBackend({
            app: new Hono(),
            server: createServer(),
            ...tablesFrom(ALL),
            database: createPostgresAdapter({ connection: connection.db, connectionString: container.connectionString })
        });

        await admin.query(`
            INSERT INTO companies (name) SELECT 'Company ' || g FROM generate_series(1, 5) g;
            INSERT INTO authors (name, company_id) SELECT 'Author ' || g, (g % 5) + 1 FROM generate_series(1, 20) g;
            INSERT INTO tags (name) SELECT 'tag-' || g FROM generate_series(1, 10) g;
            INSERT INTO posts (title, views, author_id) SELECT 'Post ' || g, g % 7, (g % 20) + 1 FROM generate_series(1, 150) g;
            INSERT INTO comments (body, created_at, post_id) SELECT 'c' || c || ' on ' || p, now(), p FROM generate_series(1, 150) p, generate_series(1, 3) c;
            INSERT INTO post_details (summary, post_id) SELECT 'summary ' || g, g FROM generate_series(1, 150) g;
            INSERT INTO posts_tags (post_id, tag_id) SELECT p, ((p + k) % 10) + 1 FROM generate_series(1, 150) p, generate_series(1, 2) k;

            INSERT INTO labels (name) SELECT 'label-' || g FROM generate_series(1, ${LABELS_PER_THREAD}) g;
            INSERT INTO threads (title) SELECT 'Thread ' || g FROM generate_series(1, ${THREADS}) g;
            INSERT INTO messages (body, rank, thread_id)
                SELECT 'm' || m || ' in ' || t, (m * 7919) % 1000, t
                FROM generate_series(1, ${THREADS}) t, generate_series(1, ${MESSAGES_PER_THREAD}) m;
            INSERT INTO threads_labels (thread_id, label_id)
                SELECT t, l FROM generate_series(1, ${THREADS}) t, generate_series(1, ${LABELS_PER_THREAD}) l;
            ANALYZE;
        `);

        const driver = backend.driver as DataDriver & { withAuth(user: User): Promise<DataDriver> };
        app.onError(errorHandler);
        app.use("/api/data/*", async (c, next) => {
            c.set("user", USER);
            c.set("driver", await driver.withAuth(USER));
            await next();
        });
        app.route("/api/data", new RestApiGenerator(tablesFromCollections(ALL), driver).generateRoutes());
    }, 240_000);

    afterAll(async () => {
        pg.Client.prototype.query = originalQuery;
        await backend?.shutdown(1_000).catch(() => {});
        _resetCorabaseMock();
        process.env.NODE_ENV = originalNodeEnv;
        await connection?.pool.end().catch(() => {});
        await admin?.end().catch(() => {});
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    // ── statements per request ───────────────────────────────────────────────

    describe("statements per request", () => {
        /**
         * `include` → [work statements, transactions] for one list page.
         *
         * One SELECT for the page, one COUNT for `meta.total`, and one query
         * per relation per level — never one per row, so the same figures hold
         * at 25 rows and at 100.
         */
        const LIST: [string, string, number, number][] = [
            ["no include", "", 2, 1],
            ["belongsTo", "author", 3, 1],
            ["hasOne", "detail", 3, 1],
            ["hasMany", "comments", 3, 1],
            ["manyToMany", "tags", 3, 1],
            ["via", "company", 3, 1],
            ["all five", "author,detail,comments,tags,company", 7, 1],
            ["*", "*", 7, 1],
            ["nested author.company", "author.company", 4, 1]
        ];

        for (const limit of [25, 100]) {
            for (const [name, include, work, transactions] of LIST) {
                it(`GET /posts?limit=${limit} with ${name}: ${work} statements in ${transactions} transaction`, async () => {
                    const query = `/posts?limit=${limit}&orderBy=id:asc${include ? `&include=${encodeURIComponent(include)}` : ""}`;
                    const { json, statements: sent } = await measure(query);
                    expect(json.data).toHaveLength(limit);
                    const spent = cost(sent);
                    expect(spent.work.length, spent.work.join("\n")).toBeLessThanOrEqual(work);
                    expect(spent.transactions).toBeLessThanOrEqual(transactions);
                });
            }
        }

        it("costs the same at 25 rows as at 100, for every include (no per-row query)", async () => {
            for (const [, include] of LIST) {
                const at = async (limit: number) => cost((await measure(
                    `/posts?limit=${limit}&orderBy=id:asc${include ? `&include=${encodeURIComponent(include)}` : ""}`
                )).statements).work.length;
                expect(await at(100)).toBe(await at(25));
            }
        });

        it("with `count=none`, a list page is the page alone — and still says whether there is more", async () => {
            const { json, statements: sent } = await measure("/posts?limit=25&orderBy=id:asc&count=none");
            const spent = cost(sent);
            expect(spent.work.length, spent.work.join("\n")).toBeLessThanOrEqual(1);
            expect(spent.transactions).toBeLessThanOrEqual(1);
            expect(json.data).toHaveLength(25);
            expect(json.meta).not.toHaveProperty("total");
            expect(json.meta?.hasMore).toBe(true);

            const last = await measure("/posts?limit=25&offset=125&orderBy=id:asc&count=none");
            expect(last.json.data).toHaveLength(25);
            expect(last.json.meta?.hasMore).toBe(false);
        });

        it("GET /posts/:id is one statement in one transaction", async () => {
            const spent = cost((await measure("/posts/5")).statements);
            expect(spent.work.length, spent.work.join("\n")).toBeLessThanOrEqual(1);
            expect(spent.transactions).toBeLessThanOrEqual(1);
        });

        // The transaction's opening — the caller's identity and role — rides
        // in the same batch as the read, and a lone read at READ COMMITTED
        // needs no BEGIN or COMMIT of its own (`pipelined-transaction.ts`).
        it("GET /posts/:id is one round trip", async () => {
            const measured = await measure("/posts/5");
            expect(measured.roundTrips, measured.statements.map(s => s.text).join("\n")).toBe(1);
        });

        it("a list page with `count=none` is one round trip", async () => {
            const measured = await measure("/posts?limit=25&orderBy=id:asc&count=none");
            expect(measured.roundTrips, measured.statements.map(s => s.text).join("\n")).toBe(1);
        });

        // A narrowed read takes its `ETag` from the row read plain, so it reads
        // the row twice — once for the tag, once as asked — but in one
        // transaction, not two.
        it("GET /posts/:id?include=author is the tag's read and the narrowed read, in one transaction", async () => {
            const spent = cost((await measure("/posts/5?include=author")).statements);
            expect(spent.work.length, spent.work.join("\n")).toBeLessThanOrEqual(3);
            expect(spent.transactions).toBeLessThanOrEqual(1);
        });

        it("GET /posts/:id?fields=id,title is the tag's read and the projected read, in one transaction", async () => {
            const spent = cost((await measure("/posts/5?fields=id,title")).statements);
            expect(spent.work.length, spent.work.join("\n")).toBeLessThanOrEqual(2);
            expect(spent.transactions).toBeLessThanOrEqual(1);
        });

        it("tags a narrowed read with the plain read's ETag", async () => {
            const etagOf = async (path: string) => (await app.request(`/api/data${path}`)).headers.get("etag");
            const plain = await etagOf("/posts/5");
            expect(plain).toBeTruthy();
            expect(await etagOf("/posts/5?include=author")).toBe(plain);
            expect(await etagOf("/posts/5?fields=id,title")).toBe(plain);
        });

        it("a nested listing is its page and its count, in one transaction", async () => {
            const spent = cost((await measure("/posts/5/comments?limit=25")).statements);
            expect(spent.work.length, spent.work.join("\n")).toBeLessThanOrEqual(2);
            expect(spent.transactions).toBeLessThanOrEqual(1);
        });
    });

    // ── an included row is the target's REST row ─────────────────────────────

    describe("an included row", () => {
        /** Every `{ __type: … }` envelope anywhere under `value`, by path. */
        const envelopes = (value: unknown, path = "$"): string[] => {
            if (Array.isArray(value)) return value.flatMap((item, i) => envelopes(item, `${path}[${i}]`));
            if (value && typeof value === "object") {
                if ("__type" in value) return [path];
                return Object.entries(value).flatMap(([key, item]) => envelopes(item, `${path}.${key}`));
            }
            return [];
        };

        it("carries no admin `{ __type }` envelope, at any depth", async () => {
            const { json } = await measure("/posts?limit=10&orderBy=id:asc&include=author.company,comments,detail,tags,company");
            expect(envelopes(json.data)).toEqual([]);
            const one = await measure("/posts/3?include=comments.post,detail");
            expect(envelopes(one.json)).toEqual([]);
        });

        it("is the same row its own route serves", async () => {
            const { json } = await measure("/posts/4?include=comments,detail,author");
            const comments = json.comments as Row[];
            expect(comments.length).toBeGreaterThan(0);
            for (const comment of comments) {
                const own = await measure(`/comments/${comment.id}`);
                expect(comment).toEqual(own.json);
            }
            expect(json.detail).toEqual((await measure(`/post_details/${(json.detail as Row).id}`)).json);
            expect(json.author).toEqual((await measure(`/authors/${(json.author as Row).id}`)).json);
        });
    });

    // ── a belongsTo include reads no key twice ──────────────────────────────

    describe("a belongsTo include", () => {
        /** The reads of `table` that fetched rows, not a COUNT. */
        const rowReads = (sent: Statement[], table: string) =>
            reading(sent, table).filter(s => !/count\(/i.test(s.text));

        it("takes each foreign key off the rows it already read", async () => {
            const { json, statements: sent } = await measure("/posts?limit=25&orderBy=id:asc&include=author.company");
            for (const post of json.data ?? []) expect((post.author as Row).company).toMatchObject({ id: expect.anything() });
            // The page, and the authors: neither table is read again for its keys.
            expect(rowReads(sent, "posts")).toHaveLength(1);
            expect(rowReads(sent, "authors")).toHaveLength(1);
        });

        it("still loads it when a projection left the key out of the row", async () => {
            const { rows } = await admin.query<{ id: number; author_id: number }>("SELECT id, author_id FROM posts WHERE id <= 5 ORDER BY id");
            const { json } = await measure("/posts?limit=5&orderBy=id:asc&fields=id,title&include=author");
            expect((json.data ?? []).map(post => (post.author as Row).id)).toEqual(rows.map(r => r.author_id));
        });
    });

    // ── `via` on a booted schema ───────────────────────────────────────────

    describe("a `via` relation, written in column terms", () => {
        /** Each post's company, by the join the relation describes. */
        async function companyOfPost(): Promise<Map<number, number>> {
            const { rows } = await admin.query<{ post: number; company: number }>(`
                SELECT p.id AS post, c.id AS company
                FROM posts p JOIN authors a ON a.id = p.author_id JOIN companies c ON c.id = a.company_id
            `);
            return new Map(rows.map(r => [Number(r.post), Number(r.company)]));
        }

        it("loads the related row through `include`", async () => {
            const expected = await companyOfPost();
            const { json } = await measure("/posts?limit=25&orderBy=id:asc&include=company");
            const rows = json.data ?? [];
            expect(rows).toHaveLength(25);
            for (const post of rows) {
                expect(post.company).toMatchObject({ id: expected.get(Number(post.id)) });
            }
        });

        it("loads it on the get-by-id route", async () => {
            const expected = await companyOfPost();
            const { json } = await measure("/posts/7?include=company");
            expect(json.company).toMatchObject({ id: expected.get(7) });
        });

        it("loads a to-many `via`, and its per-parent limit, through `include`", async () => {
            const { json } = await measure(`/authors?limit=5&orderBy=id:asc&include=${encodeURIComponent(JSON.stringify({ writings: { limit: 2, orderBy: "id:desc" } }))}`);
            const { rows } = await admin.query<{ author: number; ids: number[] }>(`
                SELECT author_id AS author, (array_agg(id ORDER BY id DESC))[1:2] AS ids FROM posts GROUP BY author_id
            `);
            const expected = new Map(rows.map(r => [Number(r.author), r.ids.map(Number)]));
            for (const author of json.data ?? []) {
                expect((author.writings as Row[]).map(p => Number(p.id))).toEqual(expected.get(Number(author.id)));
            }
        });

        it("lists a to-many `via` under the parent's nested path", async () => {
            const { rows } = await admin.query<{ id: number }>("SELECT id FROM posts WHERE author_id = 3 ORDER BY id");
            const { json } = await measure("/authors/3/writings?limit=100&orderBy=id:asc");
            expect((json.data ?? []).map(row => Number(row.id))).toEqual(rows.map(r => Number(r.id)));
            expect(json.meta?.total).toBe(rows.length);
        });

        it("lists it under the parent's nested path, with a count that agrees", async () => {
            const expected = await companyOfPost();
            const { json } = await measure("/posts/7/company");
            expect((json.data ?? []).map(row => Number(row.id))).toEqual([expected.get(7)]);
            expect(json.meta?.total).toBe(1);
        });
    });

    // ── a per-relation `limit` is applied by Postgres ──────────────────────

    describe("a to-many include with a limit", () => {
        const limited = (spec: Record<string, unknown>) =>
            `/threads?limit=${THREADS}&orderBy=id:asc&include=${encodeURIComponent(JSON.stringify(spec))}`;

        it("reads at most `limit` messages per thread out of the database (hasMany)", async () => {
            const { json, statements: sent } = await measure(limited({ messages: { limit: 2 } }));

            const rows = json.data ?? [];
            expect(rows).toHaveLength(THREADS);
            for (const thread of rows) expect((thread.messages as Row[]).length).toBe(2);

            // 100 threads × 2,000 messages: the related read returns the 200
            // rows served, not the 200,000 a JavaScript slice would discard.
            const read = reading(sent, "messages");
            expect(read.length).toBeGreaterThan(0);
            expect(read.reduce((sum, s) => sum + s.rows, 0)).toBeLessThanOrEqual(THREADS * 2);
        });

        it("keeps the rows the include's `orderBy` puts first", async () => {
            const { json } = await measure(limited({ messages: { limit: 3, orderBy: "rank:desc" } }));
            const expected = await admin.query<{ thread_id: number; ids: number[] }>(`
                SELECT thread_id, array_agg(id ORDER BY rank DESC, id ASC) AS ids FROM (
                    SELECT id, rank, thread_id,
                           row_number() OVER (PARTITION BY thread_id ORDER BY rank DESC, id ASC) AS rn
                    FROM messages
                ) s WHERE rn <= 3 GROUP BY thread_id ORDER BY thread_id
            `);
            const served = (json.data ?? []).map(thread => (thread.messages as Row[]).map(m => Number(m.id)));
            expect(served).toEqual(expected.rows.map(r => r.ids.map(Number)));
        });

        it("reads at most `limit` labels per thread out of the database (manyToMany)", async () => {
            const { json, statements: sent } = await measure(limited({ labels: { limit: 2 } }));

            const rows = json.data ?? [];
            expect(rows).toHaveLength(THREADS);
            for (const thread of rows) expect((thread.labels as Row[]).length).toBe(2);

            const read = reading(sent, "threads_labels");
            expect(read.length).toBeGreaterThan(0);
            expect(read.reduce((sum, s) => sum + s.rows, 0)).toBeLessThanOrEqual(THREADS * 2);
        });

        it("still loads every related row when no limit is asked for", async () => {
            const { json } = await measure(`/threads?limit=3&orderBy=id:asc&include=labels`);
            for (const thread of json.data ?? []) expect((thread.labels as Row[]).length).toBe(LABELS_PER_THREAD);
        });
    });

    // ── `count`: the total beside the capped rows, from the same statement ──

    describe("a counted include", () => {
        const limited = (spec: Record<string, unknown>, query = `limit=${THREADS}&orderBy=id:asc`) =>
            `/threads?${query}&include=${encodeURIComponent(JSON.stringify(spec))}`;
        const relatedReads = (sent: Statement[], table: string) =>
            reading(sent, table).filter(s => !/^select count\(/i.test(s.text));

        it("serves each thread's total messages under `_count`, beside the capped rows (hasMany)", async () => {
            const { json, statements: sent } = await measure(limited({ messages: { limit: 2, count: true } }));

            const rows = json.data ?? [];
            expect(rows).toHaveLength(THREADS);
            for (const thread of rows) {
                expect((thread.messages as Row[]).length).toBe(2);
                expect(thread._count).toEqual({ messages: MESSAGES_PER_THREAD });
            }
            // Counted by the statement that reads the rows: still one read of
            // `messages`, still only the 200 rows served leave the database.
            const read = relatedReads(sent, "messages");
            expect(read).toHaveLength(1);
            expect(read[0].rows).toBeLessThanOrEqual(THREADS * 2);
        });

        it("costs the same statements as the limit alone", async () => {
            const plain = cost((await measure(limited({ messages: { limit: 2 }, labels: { limit: 2 } }))).statements);
            const counted = cost((await measure(limited({ messages: { limit: 2, count: true }, labels: { limit: 2, count: true } }))).statements);
            expect(counted.transactions).toBe(plain.transactions);
            expect(counted.work).toHaveLength(plain.work.length);
        });

        it("serves each thread's total labels (manyToMany)", async () => {
            const { json, statements: sent } = await measure(limited({ labels: { limit: 3, count: true } }));
            for (const thread of json.data ?? []) {
                expect((thread.labels as Row[]).length).toBe(3);
                expect((thread._count as Row).labels).toBe(LABELS_PER_THREAD);
            }
            const read = relatedReads(sent, "threads_labels");
            expect(read).toHaveLength(1);
            expect(read[0].rows).toBeLessThanOrEqual(THREADS * 3);
        });

        it("counts the rows the include's `where` keeps, and 0 where it keeps none", async () => {
            const { json } = await measure(limited({ messages: { limit: 2, count: true, where: { rank: ["<", 100] } } }));
            const expected = await admin.query<{ thread_id: number; n: number }>(
                "SELECT thread_id, count(*)::int AS n FROM messages WHERE rank < 100 GROUP BY thread_id ORDER BY thread_id"
            );
            const byThread = new Map(expected.rows.map(r => [Number(r.thread_id), Number(r.n)]));
            for (const thread of json.data ?? []) {
                expect((thread._count as Row).messages).toBe(byThread.get(Number(thread.id)) ?? 0);
            }

            const none = await measure(limited({ messages: { limit: 2, count: true, where: { rank: ["<", 0] } } }, "limit=3&orderBy=id:asc"));
            for (const thread of none.json.data ?? []) {
                expect(thread.messages).toEqual([]);
                expect(thread._count).toEqual({ messages: 0 });
            }
        });

        it("without a limit, counts what it serves", async () => {
            const { json } = await measure(limited({ labels: { count: true } }, "limit=2&orderBy=id:asc"));
            for (const thread of json.data ?? []) {
                expect((thread.labels as Row[]).length).toBe(LABELS_PER_THREAD);
                expect((thread._count as Row).labels).toBe(LABELS_PER_THREAD);
            }
        });

        it("counts each target once on a to-many `via`", async () => {
            const { json } = await measure(`/authors?limit=20&orderBy=id:asc&include=${encodeURIComponent(JSON.stringify({ writings: { limit: 1, count: true } }))}`);
            const expected = await admin.query<{ author_id: number; n: number }>(
                "SELECT author_id, count(*)::int AS n FROM posts GROUP BY author_id"
            );
            const byAuthor = new Map(expected.rows.map(r => [Number(r.author_id), Number(r.n)]));
            for (const author of json.data ?? []) {
                expect((author.writings as Row[]).length).toBeLessThanOrEqual(1);
                expect((author._count as Row).writings).toBe(byAuthor.get(Number(author.id)) ?? 0);
            }
        });

        it("survives a `fields` projection, on the list and on the get-by-id route", async () => {
            const include = encodeURIComponent(JSON.stringify({ labels: { limit: 1, count: true } }));
            const list = await measure(`/threads?limit=2&orderBy=id:asc&fields=id,title&include=${include}`);
            for (const thread of list.json.data ?? []) expect(thread._count).toEqual({ labels: LABELS_PER_THREAD });

            const res = await app.request(`/api/data/threads/1?fields=id,title&include=${include}`);
            expect(res.status).toBe(200);
            const one = await res.json() as Row;
            expect(Object.keys(one).sort()).toEqual(["_count", "id", "labels", "title"]);
            expect(one._count).toEqual({ labels: LABELS_PER_THREAD });
        });

        it("is a 400 on a to-one relation", async () => {
            const res = await app.request(`/api/data/posts?limit=2&include=${encodeURIComponent(JSON.stringify({ author: { count: true } }))}`);
            expect(res.status).toBe(400);
            expect((await res.json() as { error?: { code?: string } }).error?.code).toBe("INVALID_INCLUDE");
        });
    });
});
