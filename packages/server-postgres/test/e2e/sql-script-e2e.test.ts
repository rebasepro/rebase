/**
 * E2E: what a SQL console script returns, read off a real Postgres.
 *
 * The console wrote an edited cell back to a row it found by guessing, from
 * the query's text, which table the cell belonged to and which column held its
 * key. For `SELECT p.id, a.name FROM posts p JOIN authors a …` the guess was
 * `UPDATE authors SET name = … WHERE id = <the post's id>`, and for
 * `lower(email) AS name` it was `UPDATE users SET name = …`.
 *
 * Postgres says where each column came from — the table and attribute of every
 * field of a row description, or zero for a computed one — and
 * `runSqlScript` reads it. These cases pin what a real server reports, since
 * the console's edit rules (`studio/src/utils/sql_utils.ts`) are tested against
 * a restatement of it.
 *
 * Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { PostgresBackendDriver } from "../../src/PostgresBackendDriver.js";
import { PostgresTableRegistry } from "../../src/model/PostgresTableRegistry.js";
import { FixtureTableRegistry } from "../helpers/tables";
import { RealtimeService } from "../../src/services/realtimeService.js";
import { SqlResultTooLargeError } from "../../src/services/sql-script.js";

let container: PgContainer;
let pool: pg.Pool;
let driver: PostgresBackendDriver;

beforeAll(async () => {
    container = await startPgContainer();
    pool = new pg.Pool({ connectionString: container.connectionString, max: 3 });
    const db = drizzle(pool);
    const registry = new FixtureTableRegistry();
    driver = new PostgresBackendDriver(db, new RealtimeService(db, registry), registry);
    await pool.query(`
        CREATE TABLE authors (id int PRIMARY KEY, name text, mentor_id int);
        CREATE TABLE posts (id int PRIMARY KEY, author_id int, title text, tags text[], body bytea, meta jsonb, price numeric(10,2), published_at timestamp);
        CREATE TABLE settings (key text, value text);
        CREATE TABLE events (id int PRIMARY KEY, kind text);
        CREATE TABLE login_events () INHERITS (events);
        CREATE VIEW post_titles AS SELECT id, title FROM posts;
        CREATE SCHEMA archive;
        CREATE TABLE archive.orders (order_no int PRIMARY KEY, status text);
        CREATE TABLE order_items (order_id int, item_id int, quantity int, PRIMARY KEY (order_id, item_id));
        CREATE TABLE accounts (id int PRIMARY KEY, balance int);
        INSERT INTO accounts VALUES (1, 100);
        CREATE ROLE console_reader NOLOGIN;
        GRANT SELECT ON ALL TABLES IN SCHEMA public TO console_reader;
        INSERT INTO authors VALUES (1, 'Ada', NULL), (2, 'Grace', 1);
        INSERT INTO posts VALUES
            (1, 2, 'First', '{red,"two words"}', '\\x0102', '{"a": [1, 2]}', 12.30, '2026-01-02 03:04:05.123456'),
            (2, 1, '', NULL, NULL, NULL, NULL, NULL);
    `);
}, 180_000);

afterAll(async () => {
    await pool?.end();
    if (container) await stopPgContainer(container.containerName);
});

describe("where each column of a result was read from", () => {
    it("names each side of a join by its own table — the post's id is the post's", async () => {
        const result = await driver.runSqlScript("SELECT p.id, a.name FROM posts p JOIN authors a ON a.id = p.author_id ORDER BY p.id");

        expect(result.columns).toEqual([
            { name: "id", type: "integer", source: { schema: "public", table: "posts", column: "id" } },
            { name: "name", type: "text", source: { schema: "public", table: "authors", column: "name" } }
        ]);
        expect(result.tables).toEqual(expect.arrayContaining([
            { schema: "public", table: "posts", kind: "table", primaryKey: ["id"], hasInheritors: false },
            { schema: "public", table: "authors", kind: "table", primaryKey: ["id"], hasInheritors: false }
        ]));
        expect(result.rows).toEqual([{ id: "1", name: "Grace" }, { id: "2", name: "Ada" }]);
    });

    it("gives an expression, a literal and an aggregate no source", async () => {
        const result = await driver.runSqlScript(
            "SELECT id, lower(title) AS title, 'archived' AS status, count(*) OVER () AS total FROM posts"
        );

        expect(result.columns.map(column => [column.name, column.source])).toEqual([
            ["id", { schema: "public", table: "posts", column: "id" }],
            ["title", undefined],
            ["status", undefined],
            ["total", undefined]
        ]);
    });

    it("reads through an alias, a subquery and a WITH query to the stored column", async () => {
        const result = await driver.runSqlScript(
            "WITH x AS (SELECT id, title FROM posts) SELECT s.id AS post_key, s.title AS headline FROM (SELECT * FROM x) s"
        );

        expect(result.columns.map(column => column.source)).toEqual([
            { schema: "public", table: "posts", column: "id" },
            { schema: "public", table: "posts", column: "title" }
        ]);
    });

    it("gives a UNION's columns no source, whichever table each row came from", async () => {
        const result = await driver.runSqlScript("SELECT id, name FROM authors UNION ALL SELECT order_no, status FROM archive.orders");

        expect(result.columns.every(column => column.source === undefined)).toBe(true);
    });

    it("says what each table is: a view, a keyless table, one others inherit, a composite key, another schema", async () => {
        const result = await driver.runSqlScript(`
            SELECT v.id, s.key, e.kind, oi.quantity, o.status
              FROM post_titles v, settings s, events e, order_items oi, archive.orders o`);

        const byName = Object.fromEntries(result.tables.map(t => [`${t.schema}.${t.table}`, t]));
        expect(byName["public.post_titles"]).toMatchObject({ kind: "view", primaryKey: [] });
        expect(byName["public.settings"]).toMatchObject({ kind: "table", primaryKey: [], hasInheritors: false });
        expect(byName["public.events"]).toMatchObject({ kind: "table", primaryKey: ["id"], hasInheritors: true });
        expect(byName["public.order_items"]).toMatchObject({ primaryKey: ["order_id", "item_id"] });
        expect(byName["archive.orders"]).toMatchObject({ kind: "table", primaryKey: ["order_no"] });
    });
});

describe("what a script returns", () => {
    it("returns the rows of its last statement", async () => {
        const result = await driver.runSqlScript("SELECT 1 AS a; SELECT 2 AS b");

        expect(result.rows).toEqual([{ b: "2" }]);
        expect(result.columns.map(column => column.name)).toEqual(["b"]);
        expect(result.command).toBe("SELECT");
        expect(result.rowCount).toBe(1);
    });

    it("says what a last statement with no rows did, and to how many", async () => {
        const result = await driver.runSqlScript("SELECT 1; UPDATE posts SET title = title WHERE id IN (1, 2)");

        expect(result.rows).toEqual([]);
        expect(result.command).toBe("UPDATE");
        expect(result.rowCount).toBe(2);
    });

    it("returns every value as the text Postgres writes for it, and NULL apart from an empty string", async () => {
        const result = await driver.runSqlScript("SELECT id, title, tags, body, meta, price, published_at FROM posts ORDER BY id");

        expect(result.rows).toEqual([
            {
                id: "1",
                title: "First",
                tags: "{red,\"two words\"}",
                body: "\\x0102",
                meta: "{\"a\": [1, 2]}",
                price: "12.30",
                published_at: "2026-01-02 03:04:05.123456"
            },
            { id: "2", title: "", tags: null, body: null, meta: null, price: null, published_at: null }
        ]);
        expect(result.columns.map(column => column.type)).toEqual([
            "integer", "text", "text[]", "bytea", "jsonb", "numeric", "timestamp without time zone"
        ]);
    });

    it("returns every statement, each with its own columns, provenance and command", async () => {
        const result = await driver.runSqlScript(
            "SELECT id, name FROM authors ORDER BY id; CREATE TABLE scratch_statements (n int); UPDATE posts SET title = title WHERE id = 1; SELECT 2 AS b"
        );

        expect(result.statements?.map(statement => statement.command)).toEqual(["SELECT", "CREATE TABLE", "UPDATE", "SELECT"]);
        const [authors, created, updated, last] = result.statements ?? [];
        expect(authors.rows).toEqual([{ id: "1", name: "Ada" }, { id: "2", name: "Grace" }]);
        expect(authors.rowCount).toBe(2);
        expect(authors.columns[0]).toEqual({ name: "id", type: "integer", source: { schema: "public", table: "authors", column: "id" } });
        expect(authors.tables).toEqual([{ schema: "public", table: "authors", kind: "table", primaryKey: ["id"], hasInheritors: false }]);
        expect(created).toEqual({ rows: [], columns: [], tables: [], command: "CREATE TABLE" });
        expect(updated).toMatchObject({ rows: [], columns: [], command: "UPDATE", rowCount: 1 });
        expect(last).toEqual({ rows: [{ b: "2" }], columns: [{ name: "b", type: "integer" }], tables: [], command: "SELECT", rowCount: 1 });
        // The top level is the last statement.
        expect(result.rows).toEqual(last.rows);
        expect(result.tables).toEqual([]);
    });

    it("explains with ANALYZE inside a transaction it rolls back: the plan comes back, the write does not stay", async () => {
        const result = await driver.runSqlScript(
            "BEGIN; EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) UPDATE accounts SET balance = balance + 1 WHERE id = 1; ROLLBACK;"
        );

        expect(result.statements?.map(statement => statement.command)).toEqual(["BEGIN", "EXPLAIN", "ROLLBACK"]);
        const plan: unknown = JSON.parse(result.statements?.[1].rows[0]["QUERY PLAN"] ?? "null");
        expect(plan).toEqual([expect.objectContaining({ Plan: expect.objectContaining({ "Node Type": "ModifyTable", "Actual Loops": 1 }) })]);
        expect((await pool.query("SELECT balance FROM accounts WHERE id = 1")).rows[0].balance).toBe(100);
    });

    it("writes back what it read: every value round-trips through its text", async () => {
        const read = await driver.runSqlScript("SELECT tags, body, meta, price, published_at FROM posts WHERE id = 1");
        const row = read.rows[0];
        const literal = (value: string | null) => value === null ? "NULL" : `'${value.replace(/'/g, "''")}'`;

        await driver.runSqlScript(
            `UPDATE posts SET tags = ${literal(row.tags)}, body = ${literal(row.body)}, meta = ${literal(row.meta)}, ` +
            `price = ${literal(row.price)}, published_at = ${literal(row.published_at)} WHERE id = 1`
        );

        const again = await driver.runSqlScript("SELECT tags, body, meta, price, published_at FROM posts WHERE id = 1");
        expect(again.rows).toEqual(read.rows);
    });
});

/**
 * A transaction split across runs was silently not one. Each run gets a
 * session of its own, so `BEGIN`, then `UPDATE accounts SET balance = 0`, then
 * `ROLLBACK` — three runs — committed the update, and all three said success:
 * the `BEGIN` session was destroyed with its transaction, the UPDATE committed
 * on its own, and the ROLLBACK's "there is no transaction in progress" was a
 * warning nobody showed.
 */
describe("how much of a result a run keeps", () => {
    // A run kept every row of every statement and sent them in one frame: a
    // million-row `TABLE events` took a 1 GiB server down. See
    // `SQL_CONSOLE_RESULT_LIMITS`.
    it("keeps the first 10,000 rows of 50,000, and says how many there were", async () => {
        const result = await driver.runSqlScript("SELECT g FROM generate_series(1, 50000) g");

        expect(result.rows).toHaveLength(10_000);
        expect(result.rows[0]).toEqual({ g: "1" });
        expect(result.rows[9_999]).toEqual({ g: "10000" });
        expect(result.truncated).toBe(true);
        expect(result.command).toBe("SELECT");
        expect(result.rowCount).toBe(50_000);
    });

    it("shows the last statement whole after a large one before it", async () => {
        const result = await driver.runSqlScript("SELECT g FROM generate_series(1, 50000) g; SELECT 1 AS one");

        expect(result.rows).toEqual([{ one: "1" }]);
        expect(result.truncated).toBeUndefined();
        expect(result.rowCount).toBe(1);
        // One budget for the script: the first statement keeps what fits beside it.
        const [first] = result.statements ?? [];
        expect(first.rows).toHaveLength(9_999);
        expect(first.truncated).toBe(true);
        expect(first.rowCount).toBe(50_000);
    });
});

describe("a transaction and the run it began in", () => {
    const balance = async () => (await pool.query("SELECT balance FROM accounts WHERE id = 1")).rows[0].balance;

    it("refuses a run that leaves a transaction open, and keeps nothing it did", async () => {
        await expect(driver.runSqlScript("BEGIN; UPDATE accounts SET balance = 0 WHERE id = 1"))
            .rejects.toThrow(/began a transaction and did not end it[\s\S]*rolled back/);
        expect(await balance()).toBe(100);

        await expect(driver.runSqlScript("BEGIN")).rejects.toThrow(/did not end it/);
    });

    it("says a ROLLBACK or COMMIT with nothing to end did nothing", async () => {
        const rollback = await driver.runSqlScript("ROLLBACK");
        expect(rollback.notices).toEqual([{ severity: "WARNING", message: "there is no transaction in progress" }]);

        const commit = await driver.runSqlScript("COMMIT");
        expect(commit.notices).toEqual([{ severity: "WARNING", message: "there is no transaction in progress" }]);
    });

    it("keeps a transaction that begins and ends in one run", async () => {
        await driver.runSqlScript("BEGIN; UPDATE accounts SET balance = 50 WHERE id = 1; COMMIT");
        expect(await balance()).toBe(50);
        await driver.runSqlScript("BEGIN; UPDATE accounts SET balance = 0 WHERE id = 1; ROLLBACK");
        expect(await balance()).toBe(50);
        await pool.query("UPDATE accounts SET balance = 100 WHERE id = 1");
    });

    it("rolls back the transaction a failed run began, and says so", async () => {
        await expect(driver.runSqlScript("BEGIN; UPDATE accounts SET balance = 0 WHERE id = 1; SELECT 1/0"))
            .rejects.toThrow(/division by zero[\s\S]*rolled back/);
        expect(await balance()).toBe(100);
    });

    it("runs every statement as the role picked, a COMMIT in the middle included", async () => {
        const result = await driver.runSqlScript(
            "SELECT current_user AS before_commit; COMMIT; SELECT current_user AS after_commit",
            { role: "console_reader" }
        );
        expect(result.rows).toEqual([{ after_commit: "console_reader" }]);

        await expect(driver.runSqlScript("SELECT 1; COMMIT; CREATE TABLE made_by_reader (id int)", { role: "console_reader" }))
            .rejects.toThrow(/permission denied/);
    });

    it("leaves the next run on that pool its own session: no role, no setting, no transaction", async () => {
        await driver.runSqlScript("SET ROLE console_reader; SELECT set_config('app.leak', 'yes', false)");
        const after = await pool.query("SELECT current_user AS who, current_setting('app.leak', true) AS leak, now() = statement_timestamp() AS fresh");
        expect(after.rows[0].who).not.toBe("console_reader");
        expect(after.rows[0].leak).not.toBe("yes");
    });
});

/**
 * The plain `executeSql` door, with `isolateSession` — what the socket runs for
 * a client that does not ask for a script: the same refusal, and the role held
 * for the whole session.
 */
describe("executeSql on a session of its own", () => {
    it("refuses a transaction left open, and runs as the role past a COMMIT", async () => {
        await expect(driver.executeSql("BEGIN; UPDATE accounts SET balance = 0 WHERE id = 1", { isolateSession: true }))
            .rejects.toThrow(/did not end it/);
        expect((await pool.query("SELECT balance FROM accounts WHERE id = 1")).rows[0].balance).toBe(100);

        // Drizzle wraps the database's error; the socket reports the cause.
        await expect(driver.executeSql("SELECT 1; COMMIT; CREATE TABLE made_by_reader (id int)", { role: "console_reader", isolateSession: true }))
            .rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringMatching(/permission denied/) }) });
        await expect(driver.executeSql("BEGIN; SELECT 1/0", { isolateSession: true }))
            .rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringMatching(/division by zero[\s\S]*rolled back/) }) });
    });
});

/**
 * The admin `executeSql` door's byte budget — what the socket sets for a frame
 * that is not a script. It refuses a result past the budget, and on a pool it
 * stops reading there: the rows read so far are the budget, not the result.
 */
describe("executeSql with a byte budget", () => {
    /** Data rows node-postgres received on this pool's connections, from now on. */
    function countReceivedRows(): () => number {
        let received = 0;
        const counted = new WeakSet<pg.PoolClient>();
        pool.on("acquire", (client) => {
            if (counted.has(client) || !(client instanceof pg.Client)) return;
            counted.add(client);
            client.connection.on("dataRow", () => { received++; });
        });
        return () => received;
    }

    it("stops reading a result past it, refuses it, and the pool goes on", async () => {
        const received = countReceivedRows();
        // 200,000 rows of about 220 bytes on the wire: 44 MB, against a 4 MiB budget.
        const run = driver.executeSql("SELECT g, repeat('x', 200) AS pad FROM generate_series(1, 200000) g", {
            isolateSession: true,
            maxResultBytes: 4 * 1024 * 1024
        });

        await expect(run).rejects.toBeInstanceOf(SqlResultTooLargeError);
        await expect(run).rejects.toMatchObject({ code: "RESULT_TOO_LARGE" });
        // About 19,000 rows fill the budget; the rest were never read.
        expect(received()).toBeGreaterThan(15_000);
        expect(received()).toBeLessThan(40_000);

        expect(await driver.executeSql("SELECT balance FROM accounts WHERE id = 1", { isolateSession: true })).toEqual([{ balance: 100 }]);
        expect(pool.totalCount).toBeLessThanOrEqual(3);
    });

    it("returns a result under it whole, values parsed as before", async () => {
        const rows = await driver.executeSql("SELECT g FROM generate_series(1, 5000) g", { isolateSession: true, maxResultBytes: 4 * 1024 * 1024 });

        expect(rows).toHaveLength(5000);
        expect(rows[4999]).toEqual({ g: 5000 });
    });
});

/**
 * The SQL console's "Download full result as CSV": one query's whole result,
 * through a server-side cursor in a read-only transaction, a batch at a time.
 */
describe("openSqlCursor", () => {
    async function readAll(cursor: { read(): Promise<(string | null)[][] | null>; close(): Promise<void> }) {
        const batches: number[] = [];
        let last: (string | null)[] | undefined;
        try {
            for (let rows = await cursor.read(); rows; rows = await cursor.read()) {
                batches.push(rows.length);
                last = rows[rows.length - 1];
            }
        } finally {
            await cursor.close();
        }
        return { batches, last };
    }

    it("reads 100,000 rows a batch of 1,000 at a time, every value as text, and gives the session back", async () => {
        const cursor = await driver.openSqlCursor("SELECT g AS n, g::text || 'x' AS n, NULL::int AS empty FROM generate_series(1, 100000) g");

        expect(cursor.columns).toEqual(["n", "n", "empty"]);
        const { batches, last } = await readAll(cursor);
        expect(batches).toHaveLength(100);
        expect(Math.max(...batches)).toBe(1000);
        expect(last).toEqual(["100000", "100000x", null]);

        const after = await pool.query("SELECT current_user AS who, current_setting('transaction_read_only') AS ro");
        expect(after.rows[0]).toEqual({ who: expect.not.stringMatching(/console_reader/), ro: "off" });
        expect(pool.idleCount).toBeGreaterThan(0);
    });

    it("refuses a write, and says what can be downloaded", async () => {
        await expect(driver.openSqlCursor("INSERT INTO accounts VALUES (9, 9) RETURNING *"))
            .rejects.toMatchObject({ code: "SQL_ERROR", message: expect.stringMatching(/returns rows/) });
        await expect(driver.openSqlCursor("WITH d AS (DELETE FROM accounts RETURNING *) SELECT * FROM d"))
            .rejects.toMatchObject({ code: "SQL_ERROR" });
        // A function that writes, called from a plain SELECT.
        await pool.query("CREATE SEQUENCE IF NOT EXISTS export_seq");
        await expect(driver.openSqlCursor("SELECT nextval('export_seq')"))
            .rejects.toMatchObject({ code: "SQL_ERROR", message: expect.stringMatching(/read-only/) });

        expect((await pool.query("SELECT count(*)::int AS n FROM accounts")).rows[0].n).toBe(1);
    });

    it("runs one statement: a second one riding along is refused, not run", async () => {
        await expect(driver.openSqlCursor("SELECT 1; DROP TABLE accounts"))
            .rejects.toMatchObject({ code: "SQL_ERROR", message: expect.stringMatching(/one query/) });

        expect((await pool.query("SELECT count(*)::int AS n FROM accounts")).rows[0].n).toBe(1);
    });

    it("takes a query ending in a semicolon", async () => {
        const { batches } = await readAll(await driver.openSqlCursor("SELECT 1 AS one;  "));
        expect(batches).toEqual([1]);
    });

    it("reads as the role picked, which the database then holds to its grants", async () => {
        await pool.query("CREATE TABLE IF NOT EXISTS secrets (v text); REVOKE ALL ON secrets FROM console_reader");
        const { last } = await readAll(await driver.openSqlCursor("SELECT current_user AS who", { role: "console_reader" }));
        expect(last).toEqual(["console_reader"]);

        await expect(driver.openSqlCursor("SELECT * FROM secrets", { role: "console_reader" }))
            .rejects.toMatchObject({ code: "SQL_ERROR", message: expect.stringMatching(/permission denied/) });
    });

    it("runs every read under the session's statement_timeout", async () => {
        const timed = new pg.Pool({ connectionString: container.connectionString, max: 1, statement_timeout: 300 });
        try {
            const timedDb = drizzle(timed);
            const registry = new FixtureTableRegistry();
            const timedDriver = new PostgresBackendDriver(timedDb, new RealtimeService(timedDb, registry), registry);

            await expect(timedDriver.openSqlCursor("SELECT pg_sleep(2)"))
                .rejects.toMatchObject({ code: "SQL_ERROR", message: expect.stringMatching(/statement timeout/) });
        } finally {
            await timed.end();
        }
    });
});

/**
 * Cancelling a console run. Nothing could stop one: the console's Run button
 * spun until the statement ended or `statement_timeout` (30 s) stopped it. An
 * aborted `signal` cancels the statement with `pg_cancel_backend`, from a
 * connection of its own — never the pool's, whose only connection, at
 * `CORABASE_DB_POOL_MAX=1`, is the busy one — and the connection goes back to
 * the pool only once the cancel has settled, so it cannot land on the next
 * request's query.
 */
describe("cancelling a run", () => {
    it("stops the statement, and the pool's connections stay usable", async () => {
        const controller = new AbortController();
        const started = Date.now();
        const run = driver.runSqlScript("SELECT pg_sleep(30)", { signal: controller.signal });
        setTimeout(() => controller.abort(), 300);
        await expect(run).rejects.toThrow(/canceling statement due to user request/);
        expect(Date.now() - started).toBeLessThan(10_000);

        // Every connection the pool holds still answers, and none is in the
        // session the cancelled run left.
        const answers = await Promise.all([1, 2, 3].map(() => pool.query("SELECT 1 AS one")));
        expect(answers.map(answer => answer.rows[0].one)).toEqual([1, 1, 1]);
        expect((await driver.runSqlScript("SELECT 2 AS two")).rows).toEqual([{ two: "2" }]);
    });

    it("cancels a run as the role picked, which the owner may signal", async () => {
        const controller = new AbortController();
        const run = driver.runSqlScript("SELECT pg_sleep(30)", { role: "console_reader", signal: controller.signal });
        setTimeout(() => controller.abort(), 300);
        await expect(run).rejects.toThrow(/canceling statement/);
    });

    it("does not run a script whose signal was aborted before it started", async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(driver.runSqlScript("UPDATE accounts SET balance = 0 WHERE id = 1", { signal: controller.signal }))
            .rejects.toThrow(/cancel/i);
        expect((await pool.query("SELECT balance FROM accounts WHERE id = 1")).rows[0].balance).toBe(100);
    });

    it("leaves a run that ends before the abort as it was", async () => {
        const controller = new AbortController();
        const result = await driver.runSqlScript("SELECT 3 AS three", { signal: controller.signal });
        controller.abort();
        expect(result.rows).toEqual([{ three: "3" }]);
        expect((await pool.query("SELECT 4 AS four")).rows[0].four).toBe(4);
    });
});
