/**
 * `diffDatabaseBranch` and `mergeDatabaseBranch` against a real server: a
 * branch made with `CREATE DATABASE … TEMPLATE`, changed on both sides, then
 * compared and merged.
 *
 * What it pins, beyond "the diff is right":
 *
 * - **Who changed a row.** The target keeps taking writes while the branch is
 *   worked on. A row it inserted is not a row the branch deleted, and a merge
 *   must not delete it. `xmin` against the branch database's creation tells
 *   them apart.
 * - **A merge writes all or nothing.** A conflict, a table that cannot be
 *   merged, or a fingerprint from before the last change writes nothing.
 * - **What wins.** `onConflict` decides, and the target's own changes stay.
 *
 * Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import type { DatabaseAdmin } from "@corabase/types";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { DatabasePoolManager } from "../../src/databasePoolManager.js";
import { BranchService } from "../../src/services/BranchService.js";
import { ApiError } from "@corabase/server";
import { diffDatabaseBranch, mergeDatabaseBranch } from "../../src/branching/branch-diff.js";

const MAIN = "rebase";

describe("database branch diff and merge", () => {
    let container: PgContainer;
    let maintenance: Pool;
    let poolManager: DatabasePoolManager;
    let branches: BranchService;
    let admin: DatabaseAdmin;

    const on = async (database: string, text: string, params?: unknown[]) =>
        (await poolManager.getPool(database).query(text, params)).rows;
    const main = (text: string, params?: unknown[]) => on(MAIN, text, params);
    const branch = (name: string, text: string, params?: unknown[]) => on(`rb_${name}`, text, params);

    async function refusal(promise: Promise<unknown>): Promise<ApiError> {
        try {
            await promise;
        } catch (error) {
            if (error instanceof ApiError) return error;
            throw error;
        }
        throw new Error("expected a refusal");
    }

    beforeAll(async () => {
        container = await startPgContainer();
        const url = new URL(container.connectionString);
        url.pathname = "/postgres";
        maintenance = new Pool({ connectionString: url.toString(), max: 2 });
        poolManager = new DatabasePoolManager(container.connectionString);
        branches = new BranchService(drizzle(maintenance), poolManager);
        await branches.ensureBranchMetadataTable();
        admin = {
            executeSql: async (text, options) => on(options?.database ?? MAIN, text, options?.params),
            createBranch: (name, options) => branches.createBranch(name, options),
            deleteBranch: (name) => branches.deleteBranch(name),
            listBranches: () => branches.listBranches(),
            getBranchInfo: (name) => branches.getBranchInfo(name)
        };

        await main(`
            CREATE TABLE authors (id serial PRIMARY KEY, name text NOT NULL);
            CREATE TABLE posts (
                id serial PRIMARY KEY,
                author_id int REFERENCES authors(id),
                title text NOT NULL,
                views bigint NOT NULL DEFAULT 0
            );
            CREATE TABLE tags (id int PRIMARY KEY, label text);
            CREATE TABLE audit_log (at timestamptz DEFAULT now(), line text);
            ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
            CREATE POLICY posts_read ON posts FOR SELECT USING (true);
            CREATE POLICY posts_write ON posts FOR INSERT WITH CHECK (author_id IS NOT NULL);
            INSERT INTO authors (name) VALUES ('ada'), ('grace');
            INSERT INTO posts (author_id, title, views) VALUES
                (1, 'one', 1), (1, 'two', 2), (2, 'three', 3), (2, 'four', 4);
            INSERT INTO tags VALUES (1, 'a'), (2, 'b');
        `);
        await branches.createBranch("agent");
    }, 180_000);

    afterAll(async () => {
        await poolManager?.shutdown().catch(() => {});
        await maintenance?.end().catch(() => {});
        if (container) await stopPgContainer(container.containerName);
    }, 30_000);

    it("reports nothing for a branch nobody has touched", async () => {
        const diff = await diffDatabaseBranch(admin, "agent");
        expect(diff.targetDatabase).toBe(MAIN);
        expect(diff.branchDatabase).toBe("rb_agent");
        expect(diff.forkPointKnown).toBe(true);
        expect(diff.schema).toEqual([]);
        expect(diff.data).toEqual([]);
        expect(diff.schemas).toContain("public");
    });

    describe("once both sides have changed", () => {
        beforeAll(async () => {
            // The agent, on its branch.
            await branch("agent", `
                CREATE TABLE notes (id int PRIMARY KEY, body text);
                INSERT INTO notes VALUES (1, 'new table');
                ALTER TABLE tags ADD COLUMN color text;
                DROP POLICY posts_write ON posts;
                CREATE POLICY posts_write ON posts FOR INSERT WITH CHECK (author_id IS NOT NULL AND title <> '');
                CREATE POLICY posts_delete ON posts FOR DELETE USING (false);
                ALTER TABLE authors ENABLE ROW LEVEL SECURITY;
                INSERT INTO authors (id, name) VALUES (200, 'agent author');
                INSERT INTO posts (id, author_id, title) VALUES (50, 200, 'agent post');
                UPDATE posts SET title = 'one, edited' WHERE id = 1;
                DELETE FROM posts WHERE id = 2;
                UPDATE posts SET views = 400 WHERE id = 4;
                UPDATE tags SET label = 'changed' WHERE id = 1;
                INSERT INTO audit_log (line) VALUES ('branch');
            `);
            // Production, meanwhile.
            await main(`
                UPDATE posts SET views = 30 WHERE id = 3;
                INSERT INTO posts (id, author_id, title) VALUES (60, 1, 'written on main');
                UPDATE posts SET views = 41 WHERE id = 4;
            `);
        });

        it("lists the schema and policy changes as SQL", async () => {
            const diff = await diffDatabaseBranch(admin, "agent");
            const summary = diff.schema.map((change) => `${change.change} ${change.object} ${change.table}${change.name ? `.${change.name}` : ""}`);
            expect(summary).toEqual(expect.arrayContaining([
                "added table notes",
                "added column tags.color",
                "altered policy posts.posts_write",
                "added policy posts.posts_delete",
                "altered rls authors"
            ]));
            expect(summary).toHaveLength(5);
            const notes = diff.schema.find((change) => change.table === "notes");
            expect(notes?.after).toContain("CREATE TABLE \"public\".\"notes\"");
            const policy = diff.schema.find((change) => change.name === "posts_write");
            expect(policy?.before).toContain("WITH CHECK ((author_id IS NOT NULL))");
            expect(policy?.after).toContain("title <> ''");
        });

        it("counts the rows the branch changed, apart from the ones the target changed", async () => {
            const diff = await diffDatabaseBranch(admin, "agent");
            const posts = diff.data.find((entry) => entry.table === "posts");
            expect(posts).toMatchObject({
                primaryKey: ["id"],
                inserted: 1,     // 50
                updated: 1,      // 1
                deleted: 1,      // 2
                conflicts: 1,    // 4: both changed its views
                targetChanges: 2 // 3 and 60, main's own
            });
            expect(posts?.blocked).toBeUndefined();

            const byKey = new Map(posts?.samples.map((sample) => [sample.key, sample]));
            expect(byKey.get("[50]")).toMatchObject({ change: "inserted", after: { title: "agent post", views: "0" } });
            expect(byKey.get("[1]")).toMatchObject({ change: "updated", changedColumns: ["title"], before: { title: "one" }, after: { title: "one, edited" } });
            expect(byKey.get("[2]")).toMatchObject({ change: "deleted", before: { title: "two" } });
            expect(byKey.get("[4]")).toMatchObject({ change: "conflict", changedColumns: ["views"], before: { views: "41" }, after: { views: "400" } });
            // Never offered as the branch's: main wrote them.
            expect(byKey.has("[3]")).toBe(false);
            expect(byKey.has("[60]")).toBe(false);

            expect(diff.data.find((entry) => entry.table === "authors")).toMatchObject({ inserted: 1, updated: 0, deleted: 0 });
            expect(diff.data.find((entry) => entry.table === "notes")).toMatchObject({ inserted: 1, blocked: { code: "TABLE_ADDED" } });
            expect(diff.data.find((entry) => entry.table === "tags")).toMatchObject({ updated: 1, blocked: { code: "COLUMNS_DIFFER" } });
            expect(diff.data.find((entry) => entry.table === "audit_log")).toMatchObject({
                blocked: { code: "NO_PRIMARY_KEY" },
                rowCounts: { target: 0, branch: 1 }
            });
        });

        it("caps the sample rows per table, and shows none at zero", async () => {
            const one = await diffDatabaseBranch(admin, "agent", { sampleLimit: 1 });
            expect(one.data.find((entry) => entry.table === "posts")?.samples).toHaveLength(1);
            const none = await diffDatabaseBranch(admin, "agent", { sampleLimit: 0 });
            expect(none.data.every((entry) => entry.samples.length === 0)).toBe(true);
            expect(none.fingerprint).toBe(one.fingerprint);
        });

        it("writes nothing when a table cannot be merged, when rows conflict, or when the diff is stale", async () => {
            const before = await main("SELECT id, title, views FROM posts ORDER BY id");
            const diff = await diffDatabaseBranch(admin, "agent");

            const blocked = await refusal(mergeDatabaseBranch(admin, "agent", { expectedFingerprint: diff.fingerprint }));
            expect(blocked.code).toBe("BRANCH_MERGE_BLOCKED");
            expect(blocked.statusCode).toBe(409);
            expect(blocked.details).toMatchObject({ tables: expect.arrayContaining([
                expect.objectContaining({ table: "notes", code: "TABLE_ADDED" }),
                expect.objectContaining({ table: "tags", code: "COLUMNS_DIFFER" })
            ]) });

            const conflict = await refusal(mergeDatabaseBranch(admin, "agent", { expectedFingerprint: diff.fingerprint, skipBlocked: true }));
            expect(conflict.code).toBe("BRANCH_MERGE_CONFLICT");

            await branch("agent", "UPDATE posts SET views = 7 WHERE id = 1");
            const stale = await refusal(mergeDatabaseBranch(admin, "agent", {
                expectedFingerprint: diff.fingerprint, skipBlocked: true, onConflict: "branch"
            }));
            expect(stale.code).toBe("BRANCH_DIFF_STALE");

            expect(await main("SELECT id, title, views FROM posts ORDER BY id")).toEqual(before);
        });

        it("merges the branch's rows, keeps the target's, and lets the branch win a conflict when told to", async () => {
            const diff = await diffDatabaseBranch(admin, "agent");
            const result = await mergeDatabaseBranch(admin, "agent", {
                expectedFingerprint: diff.fingerprint,
                skipBlocked: true,
                onConflict: "branch"
            });
            expect(result.tables).toEqual(expect.arrayContaining([
                { schema: "public", table: "authors", inserted: 1, updated: 0, deleted: 0 },
                { schema: "public", table: "posts", inserted: 1, updated: 2, deleted: 1 }
            ]));
            expect(result.skipped.map((entry) => entry.table).sort()).toEqual(["audit_log", "notes", "tags"]);
            expect(result.schemaChangesNotMerged).toBe(5);
            expect(result.warnings).toEqual([]);

            expect(await main("SELECT id, title, views::int AS views FROM posts ORDER BY id")).toEqual([
                { id: 1, title: "one, edited", views: 7 },
                { id: 3, title: "three", views: 30 },          // main's update, kept
                { id: 4, title: "four", views: 400 },          // the conflict, the branch's
                { id: 50, title: "agent post", views: 0 },     // its author arrived in the same statement
                { id: 60, title: "written on main", views: 0 } // main's insert, kept
            ]);
            // A skipped table is untouched.
            expect(await main("SELECT label FROM tags WHERE id = 1")).toEqual([{ label: "a" }]);
            // The sequences are past the ids the merge wrote.
            expect(await main("SELECT nextval('authors_id_seq')::int AS id")).toEqual([{ id: 201 }]);
            expect(await main("SELECT nextval('posts_id_seq')::int AS id")).toEqual([{ id: 61 }]);

            // And nothing the branch changed in a mergeable table is left.
            const after = await diffDatabaseBranch(admin, "agent");
            const posts = after.data.find((entry) => entry.table === "posts");
            expect(posts).toMatchObject({ inserted: 0, updated: 0, deleted: 0, conflicts: 0 });
            expect(after.data.find((entry) => entry.table === "authors")).toBeUndefined();
        });
    });

    it("keeps the target's row in a conflict with onConflict: target", async () => {
        await branches.createBranch("second");
        await branch("second", "UPDATE tags SET label = 'branch' WHERE id = 2");
        await main("UPDATE tags SET label = 'main' WHERE id = 2");
        const diff = await diffDatabaseBranch(admin, "second");
        expect(diff.data.find((entry) => entry.table === "tags")).toMatchObject({ conflicts: 1 });

        const result = await mergeDatabaseBranch(admin, "second", { expectedFingerprint: diff.fingerprint, onConflict: "target" });
        expect(result.conflictsKept).toBe(1);
        expect(result.tables).toEqual([]);
        expect(await main("SELECT label FROM tags WHERE id = 2")).toEqual([{ label: "main" }]);
    });

    it("rolls every table back when the target refuses one row", async () => {
        await branches.createBranch("third");
        await branch("third", `
            INSERT INTO authors (id, name) VALUES (300, 'fine'), (301, 'refused');
            UPDATE tags SET label = 'third' WHERE id = 1;
        `);
        // A constraint main gained after the branch was made, which the
        // branch's rows were never checked against.
        await main("ALTER TABLE authors ADD CONSTRAINT no_refused CHECK (name <> 'refused')");
        const diff = await diffDatabaseBranch(admin, "third");
        const refused = await refusal(mergeDatabaseBranch(admin, "third", { expectedFingerprint: diff.fingerprint }));
        // A conflict between the databases, named — not a request error about
        // a filter nobody sent.
        expect(refused.statusCode).toBe(409);
        expect(refused.code).toBe("BRANCH_MERGE_FAILED");
        expect(refused.message).toMatch(/no_refused/);
        expect(refused.message).toMatch(/authors/);
        expect(refused.details).toMatchObject({ table: "authors", constraint: "no_refused", sqlState: "23514" });
        expect(await main("SELECT id FROM authors WHERE id >= 300")).toEqual([]);
        expect(await main("SELECT label FROM tags WHERE id = 1")).toEqual([{ label: "a" }]);
    });

    it("refuses a branch that does not exist", async () => {
        const missing = await refusal(diffDatabaseBranch(admin, "nope"));
        expect(missing.code).toBe("BRANCH_NOT_FOUND");
        expect(missing.statusCode).toBe(404);
    });

    /**
     * A database of its own, set up with `setup`, and a branch made from it —
     * so a case's tables never show up in another case's diff.
     */
    const freshDatabases: string[] = [];
    async function freshBranch(source: string, setup: string): Promise<void> {
        // Each database keeps a pool of its own; let the earlier cases' go, or
        // the server runs out of connections.
        for (const database of freshDatabases.splice(0)) await poolManager.disconnectDatabase(database);
        freshDatabases.push(source, `rb_${source}`);
        await maintenance.query(`CREATE DATABASE "${source}"`);
        await on(source, setup);
        await branches.createBranch(source, { source });
    }

    it("never shows a password hash or a token in a sample, and caps how many rows it samples", async () => {
        await freshBranch("secrets", `
            CREATE SCHEMA cora; CREATE SCHEMA IF NOT EXISTS corabase;
            CREATE TABLE corabase.users (id int PRIMARY KEY, email text, password_hash text, email_verification_token text);
            INSERT INTO corabase.users VALUES (1, 'a@x', 'scrypt$old', 'tok-old'), (2, 'b@x', 'scrypt$b', NULL);
        `);
        await branch("secrets", `
            UPDATE corabase.users SET email = 'a2@x', password_hash = 'scrypt$new' WHERE id = 1;
            INSERT INTO corabase.users VALUES (3, 'c@x', 'scrypt$c', 'tok-c');
            DELETE FROM corabase.users WHERE id = 2;
        `);
        const diff = await diffDatabaseBranch(admin, "secrets", { sampleLimit: 1_000_000 });
        expect(diff.sampleLimit).toBe(1000);
        const users = diff.data.find((entry) => entry.schema === "corabase" && entry.table === "users");
        expect(users).toMatchObject({ inserted: 1, updated: 1, deleted: 1 });
        const text = JSON.stringify(users?.samples);
        expect(text).not.toMatch(/scrypt|tok-/);
        const updated = users?.samples.find((sample) => sample.change === "updated");
        expect(updated).toMatchObject({ before: { email: "a@x", password_hash: "[redacted]" }, after: { email: "a2@x", password_hash: "[redacted]" } });
        // Still said to have changed: the value is hidden, not the change.
        expect(updated?.changedColumns?.sort()).toEqual(["email", "password_hash"]);
    });

    it("finds no differences in rows nobody touched when the parent has its own timezone or date style", async () => {
        await freshBranch("tz", `
            CREATE TABLE ev (id int PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), day date, local timestamp);
            INSERT INTO ev (id, day, local) SELECT g, DATE '2026-01-01' + g, TIMESTAMP '2026-01-01 10:00' + g * INTERVAL '1 hour'
              FROM generate_series(1, 5) g;
            ALTER DATABASE tz SET timezone = 'Asia/Tokyo';
            ALTER DATABASE tz SET datestyle = 'SQL, DMY';
        `);
        // The settings apply to sessions opened from now on.
        await poolManager.disconnectDatabase("tz");
        expect(await on("tz", "SHOW timezone")).toEqual([{ TimeZone: "Asia/Tokyo" }]);
        const diff = await diffDatabaseBranch(admin, "tz");
        expect(diff.data).toEqual([]);

        // And a real change still shows.
        await branch("tz", "UPDATE ev SET at = at + INTERVAL '1 second' WHERE id = 1");
        const changed = await diffDatabaseBranch(admin, "tz");
        expect(changed.data.find((entry) => entry.table === "ev")).toMatchObject({ updated: 1, conflicts: 0 });
    });

    it("keeps the target's rows when the branch database's catalog row is rewritten after they were written", async () => {
        await freshBranch("forkmove", `
            CREATE TABLE t (id int PRIMARY KEY, v text);
            INSERT INTO t VALUES (1, 'before the fork');
        `);
        await on("forkmove", "INSERT INTO t VALUES (2, 'written on the target after the fork')");
        // Each of these rewrites rb_forkmove's pg_database row, so its xmin is
        // younger than the target's insert. Read as the fork point, the insert
        // would be older than the branch, absent from it, and so "the branch
        // deleted it".
        await maintenance.query(`GRANT CONNECT ON DATABASE "rb_forkmove" TO PUBLIC`);
        await maintenance.query(`ALTER DATABASE "rb_forkmove" CONNECTION LIMIT 50`);

        const diff = await diffDatabaseBranch(admin, "forkmove");
        expect(diff.forkPointKnown).toBe(true);
        expect(diff.data.find((entry) => entry.table === "t")).toMatchObject({ deleted: 0, targetChanges: 1 });

        await mergeDatabaseBranch(admin, "forkmove", { expectedFingerprint: diff.fingerprint });
        expect(await on("forkmove", "SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }]);
    });

    describe("a table rewritten since the branch was made", () => {
        const SETUP = `
            CREATE TABLE items (id int PRIMARY KEY, qty int, label text);
            INSERT INTO items SELECT g, g, 'l' || g FROM generate_series(1, 5) g;
        `;

        it("is blocked after the target applies the branch's type change, not read as the target's changes", async () => {
            await freshBranch("rewrite", SETUP);
            await branch("rewrite", `
                ALTER TABLE items ALTER COLUMN qty TYPE bigint;
                DELETE FROM items WHERE id = 1;
                UPDATE items SET label = 'edited on branch' WHERE id = 2;
            `);
            const before = await diffDatabaseBranch(admin, "rewrite");
            const blocked = before.data.find((entry) => entry.table === "items")?.blocked;
            expect(blocked?.code).toBe("COLUMNS_DIFFER");
            // The remedy no longer prescribes the step that rewrites the table.
            expect(blocked?.message).toMatch(/rewrite/);

            // The type change, applied to the target: every row rewritten.
            await on("rewrite", "ALTER TABLE items ALTER COLUMN qty TYPE bigint");
            const after = await diffDatabaseBranch(admin, "rewrite");
            const items = after.data.find((entry) => entry.table === "items");
            expect(items?.blocked?.code).toBe("TABLE_REWRITTEN");
            expect(items).toMatchObject({ deleted: 0, conflicts: 0, targetChanges: 0 });

            const refused = await refusal(mergeDatabaseBranch(admin, "rewrite", { expectedFingerprint: after.fingerprint, onConflict: "branch" }));
            expect(refused.code).toBe("BRANCH_MERGE_BLOCKED");
            expect(await on("rewrite", "SELECT id FROM items ORDER BY id")).toHaveLength(5);
        });

        it("is blocked when only the target rewrote it", async () => {
            await freshBranch("rewritetarget", SETUP);
            await branch("rewritetarget", "DELETE FROM items WHERE id = 1");
            await on("rewritetarget", "ALTER TABLE items ALTER COLUMN qty TYPE bigint; ALTER TABLE items ALTER COLUMN qty TYPE int");
            const diff = await diffDatabaseBranch(admin, "rewritetarget");
            expect(diff.data.find((entry) => entry.table === "items")?.blocked?.code).toBe("TABLE_REWRITTEN");
        });
    });

    describe("a table whose rows cannot be matched one by one", () => {
        const SETUP = `
            CREATE TABLE big (id int PRIMARY KEY, price int);
            CREATE TABLE nopk (code text, price int);
            CREATE TABLE small (id int PRIMARY KEY, label text);
            CREATE TABLE log (at int, line text);
            INSERT INTO big SELECT g, 10 FROM generate_series(1, 10) g;
            INSERT INTO nopk VALUES ('a', 1), ('b', 2);
            INSERT INTO small VALUES (1, 'x');
            INSERT INTO log VALUES (1, 'before the branch');
        `;

        it("refuses the merge even when its row count did not move, and says the counts are unknown", async () => {
            await freshBranch("blocked", SETUP);
            // Updates only: the counts stay where they were.
            await branch("blocked", `
                UPDATE big SET price = 99 WHERE id <= 5;
                UPDATE nopk SET price = 99;
                INSERT INTO small VALUES (2, 'y');
            `);
            const diff = await diffDatabaseBranch(admin, "blocked", { maxRowsPerTable: 5 });
            const big = diff.data.find((entry) => entry.table === "big");
            expect(big).toMatchObject({ blocked: { code: "TOO_LARGE" }, rowCounts: { target: 10, branch: 10 }, inserted: 0, updated: 0, deleted: 0 });
            expect(diff.data.find((entry) => entry.table === "nopk")).toMatchObject({ blocked: { code: "NO_PRIMARY_KEY" } });

            const refused = await refusal(mergeDatabaseBranch(admin, "blocked", { expectedFingerprint: diff.fingerprint, maxRowsPerTable: 5 }));
            expect(refused.code).toBe("BRANCH_MERGE_BLOCKED");
            expect(refused.details).toMatchObject({ tables: expect.arrayContaining([
                expect.objectContaining({ table: "big", code: "TOO_LARGE" }),
                expect.objectContaining({ table: "nopk", code: "NO_PRIMARY_KEY" })
            ]) });
            expect(await on("blocked", "SELECT id FROM small ORDER BY id")).toEqual([{ id: 1 }]);

            const result = await mergeDatabaseBranch(admin, "blocked", { expectedFingerprint: diff.fingerprint, maxRowsPerTable: 5, skipBlocked: true });
            expect(result.skipped.map((entry) => entry.table).sort()).toEqual(["big", "nopk"]);
            expect(result.tables).toEqual([{ schema: "public", table: "small", inserted: 1, updated: 0, deleted: 0 }]);
        });

        it("does not block a table only the target changed, and does not call the target's rows the branch's deletes", async () => {
            await freshBranch("targetonly", SETUP);
            await branch("targetonly", "INSERT INTO small VALUES (2, 'y')");
            // Main appends to its log, and grows the big table.
            await on("targetonly", "INSERT INTO log VALUES (2, 'main'); INSERT INTO big VALUES (11, 10)");
            const diff = await diffDatabaseBranch(admin, "targetonly", { maxRowsPerTable: 5 });
            expect(diff.data.find((entry) => entry.table === "log")).toMatchObject({ deleted: 0, targetChanges: 1 });
            expect(diff.data.find((entry) => entry.table === "log")?.blocked).toBeUndefined();
            expect(diff.data.find((entry) => entry.table === "big")).toMatchObject({ deleted: 0, targetChanges: 1 });
            expect(diff.data.find((entry) => entry.table === "big")?.blocked).toBeUndefined();

            const result = await mergeDatabaseBranch(admin, "targetonly", { expectedFingerprint: diff.fingerprint, maxRowsPerTable: 5 });
            expect(result.skipped).toEqual([]);
            expect(result.tables).toEqual([{ schema: "public", table: "small", inserted: 1, updated: 0, deleted: 0 }]);
            expect(await on("targetonly", "SELECT count(*)::int AS n FROM log")).toEqual([{ n: 2 }]);
        });
    });

    it("lists indexes, constraints, enum labels, views, functions and triggers the branch changed", async () => {
        await freshBranch("catalog", `
            CREATE TYPE mood AS ENUM ('happy', 'sad');
            CREATE TABLE a (id int PRIMARY KEY, email text, m mood, ref int);
            CREATE TABLE b (id int PRIMARY KEY);
            CREATE INDEX a_ref_idx ON a (ref);
            INSERT INTO a VALUES (1, 'x@y', 'happy', NULL);
        `);
        await branch("catalog", `
            CREATE INDEX a_email_idx ON a (email);
            DROP INDEX a_ref_idx;
            ALTER TABLE a ADD CONSTRAINT a_email_key UNIQUE (email);
            ALTER TABLE a ADD CONSTRAINT a_ref_fk FOREIGN KEY (ref) REFERENCES b(id);
            ALTER TABLE a ADD CONSTRAINT a_email_check CHECK (email LIKE '%@%');
            ALTER TYPE mood ADD VALUE 'angry';
            CREATE VIEW a_view AS SELECT id, email FROM a;
            CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
            CREATE TRIGGER a_touch BEFORE UPDATE ON a FOR EACH ROW EXECUTE FUNCTION touch();
        `);
        const diff = await diffDatabaseBranch(admin, "catalog");
        const summary = diff.schema.map((change) => `${change.change} ${change.object} ${change.table}${change.name ? `.${change.name}` : ""}`);
        expect(summary.sort()).toEqual([
            "added constraint a.a_email_check",
            "added constraint a.a_email_key",
            "added constraint a.a_ref_fk",
            "added function touch()",
            "added index a.a_email_idx",
            "added trigger a.a_touch",
            "added view a_view",
            "altered enum mood",
            "dropped index a.a_ref_idx"
        ]);
        const fk = diff.schema.find((change) => change.name === "a_ref_fk");
        expect(fk?.after).toContain("FOREIGN KEY (ref) REFERENCES b(id)");
        const mood = diff.schema.find((change) => change.object === "enum");
        expect(mood?.before).toContain("('happy', 'sad')");
        expect(mood?.after).toContain("('happy', 'sad', 'angry')");
    });

    describe("a row the branch deleted that rows the target wrote since still reference", () => {
        // `rb_<name>` is the branch's database; the parent is `<name>`.
        const SETUP = `
            CREATE TABLE authors (id int PRIMARY KEY, name text NOT NULL);
            CREATE TABLE posts (id int PRIMARY KEY, author_id int REFERENCES authors(id) ON DELETE CASCADE, title text);
            CREATE TABLE notes (id int PRIMARY KEY, author_id int REFERENCES authors(id) ON DELETE SET NULL, body text);
            INSERT INTO authors VALUES (1, 'ada'), (2, 'grace'), (3, 'hedy');
            INSERT INTO posts VALUES (1, 3, 'by hedy, before the branch');
        `;
        const name = "fkcascade";

        beforeAll(async () => {
            await freshBranch(name, SETUP);
            // The branch deletes grace, and hedy with her old post.
            await branch(name, "DELETE FROM authors WHERE id IN (2, 3)");
            // Main, meanwhile, writes a post and a note by grace.
            await on(name, "INSERT INTO posts VALUES (10, 2, 'written on main after the branch')");
            await on(name, "INSERT INTO notes VALUES (20, 2, 'note on main')");
        });

        it("is a conflict, not a delete, and the diff names the rows that reference it", async () => {
            const diff = await diffDatabaseBranch(admin, name);
            const authors = diff.data.find((entry) => entry.table === "authors");
            expect(authors).toMatchObject({ deleted: 1, conflicts: 1 }); // hedy deleted; grace in conflict
            expect(authors?.referencedBy).toEqual(expect.arrayContaining([
                expect.objectContaining({ schema: "public", table: "posts", onDelete: "cascade", rows: 1 }),
                expect.objectContaining({ schema: "public", table: "notes", onDelete: "set null", rows: 1 })
            ]));
            expect(authors?.referencedBy).toHaveLength(2);
            const grace = authors?.samples.find((sample) => sample.key === "[2]");
            expect(grace).toMatchObject({ change: "conflict", before: { name: "grace" } });
            expect(grace?.after).toBeUndefined();
        });

        it("refuses by default, naming the table, the rows and the remedy, and writes nothing", async () => {
            const diff = await diffDatabaseBranch(admin, name);
            const refused = await refusal(mergeDatabaseBranch(admin, name, { expectedFingerprint: diff.fingerprint }));
            expect(refused.code).toBe("BRANCH_MERGE_CONFLICT");
            expect(refused.message).toMatch(/authors/);
            expect(refused.message).toMatch(/onConflict/);
            expect(refused.details).toMatchObject({ tables: [expect.objectContaining({ table: "authors", reason: expect.stringContaining("[2]") })] });
            expect(await on(name, "SELECT id FROM authors ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
        });

        it("keeps the referenced row, and so the target's rows, with onConflict: target", async () => {
            const diff = await diffDatabaseBranch(admin, name);
            const result = await mergeDatabaseBranch(admin, name, { expectedFingerprint: diff.fingerprint, onConflict: "target" });
            expect(result.conflictsKept).toBe(1);
            // hedy, and her post from before the branch, which the branch deleted with her.
            expect(result.tables).toEqual(expect.arrayContaining([
                { schema: "public", table: "authors", inserted: 0, updated: 0, deleted: 1 },
                { schema: "public", table: "posts", inserted: 0, updated: 0, deleted: 1 }
            ]));
            expect(result.tables).toHaveLength(2);
            expect(result.warnings).toEqual([]);
            expect(await on(name, "SELECT id FROM authors ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }]);
            // Main's own rows, untouched.
            expect(await on(name, "SELECT id, author_id FROM posts ORDER BY id")).toEqual([{ id: 10, author_id: 2 }]);
            expect(await on(name, "SELECT id, author_id FROM notes ORDER BY id")).toEqual([{ id: 20, author_id: 2 }]);
        });

        it("deletes it with onConflict: branch, and says what the foreign keys reached", async () => {
            await freshBranch("fkbranch", SETUP);
            await branch("fkbranch", "DELETE FROM authors WHERE id = 2");
            await on("fkbranch", "INSERT INTO posts VALUES (10, 2, 'written on main after the branch')");
            await on("fkbranch", "INSERT INTO notes VALUES (20, 2, 'note on main')");
            const diff = await diffDatabaseBranch(admin, "fkbranch");
            const result = await mergeDatabaseBranch(admin, "fkbranch", { expectedFingerprint: diff.fingerprint, onConflict: "branch" });
            expect(result.tables).toEqual([{ schema: "public", table: "authors", inserted: 0, updated: 0, deleted: 1 }]);
            expect(result.warnings).toEqual([expect.stringMatching(/public\.posts.*cascade.*public\.notes.*set null|public\.notes.*set null.*public\.posts.*cascade/i)]);
            expect(await on("fkbranch", "SELECT id FROM posts")).toEqual([{ id: 1 }]);
            expect(await on("fkbranch", "SELECT id, author_id FROM notes")).toEqual([{ id: 20, author_id: null }]);
        });

        it("refuses a merge when the target writes a referencing row after the diff was read", async () => {
            await freshBranch("fklate", SETUP);
            await branch("fklate", "DELETE FROM authors WHERE id = 2");
            const diff = await diffDatabaseBranch(admin, "fklate");
            expect(diff.data.find((entry) => entry.table === "authors")).toMatchObject({ deleted: 1, conflicts: 0 });
            await on("fklate", "INSERT INTO posts VALUES (11, 2, 'raced the merge')");
            const refused = await refusal(mergeDatabaseBranch(admin, "fklate", { expectedFingerprint: diff.fingerprint }));
            expect(refused.statusCode).toBe(409);
            expect(await on("fklate", "SELECT id FROM posts ORDER BY id")).toEqual([{ id: 1 }, { id: 11 }]);
        });

        it("refuses inside the merge statement when a referencing row lands after the merge re-read the diff", async () => {
            await freshBranch("fkrace", SETUP);
            await branch("fkrace", "DELETE FROM authors WHERE id = 2");
            const diff = await diffDatabaseBranch(admin, "fkrace");
            // The target writes a post by grace in the moment between the
            // merge's own re-read and its statement.
            const racing: DatabaseAdmin = {
                ...admin,
                executeSql: async (text, options) => {
                    if (text.startsWith("WITH guard")) await on("fkrace", "INSERT INTO posts VALUES (12, 2, 'raced the statement')");
                    return on(options?.database ?? MAIN, text, options?.params);
                }
            };
            const refused = await refusal(mergeDatabaseBranch(racing, "fkrace", { expectedFingerprint: diff.fingerprint }));
            expect(refused.code).toBe("BRANCH_MERGE_CONFLICT");
            expect(await on("fkrace", "SELECT id FROM authors ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
            expect(await on("fkrace", "SELECT id FROM posts ORDER BY id")).toEqual([{ id: 1 }, { id: 12 }]);
        });
    });
});
