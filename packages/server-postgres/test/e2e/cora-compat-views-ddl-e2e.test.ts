/**
 * E2E: schema changes on a database moved from `rebase` to `cora` (0.40), and
 * its tables on to `corabase`.
 *
 * The moves leave `rebase.<table>` and `cora.<table>`, each `SELECT * FROM
 * corabase.<table>`, over every table that moved, and a view of `SELECT *`
 * pins every column it shows: `ALTER COLUMN … TYPE`, `DROP COLUMN` and a plain
 * `DROP TABLE` are refused while it exists. `withCompatViewsLifted` takes them
 * out of the way of the framework's own DDL and puts them back. Asserted here:
 *
 * - a retype of `corabase.users`, a dropped column and a dropped table through the
 *   driver's `aroundSchemaChange` (live schema editing's apply), the views
 *   back afterwards, over the new shape, and put back when the change fails;
 * - `cora db push` widening a vector column of an app table declared
 *   `schema: "rebase"`;
 * - a database that never moved: one catalogue read, no lock;
 * - the function wrappers of `cora.enqueue_job` and `cora.record_history` on
 *   the first boot of a fresh database;
 * - a compatibility wrapper whose `cora` function is gone, or is an
 *   extension's, removed by the sync.
 *
 * Every assertion reads the catalogue. Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import pg from "pg";
import { Hono } from "hono";
import { drizzle } from "drizzle-orm/node-postgres";
import { PGVECTOR_IMAGE, startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { moveLegacySchema, moveTablesToCorabase, syncCompatSchema, withCompatViewsLifted } from "../../src/schema/legacy-schema.js";
import type { RawSqlRunner } from "../../src/security/rls-enforcement.js";
import { PostgresBackendDriver } from "../../src/PostgresBackendDriver.js";
import { RealtimeService } from "../../src/services/realtimeService.js";
import { createPostgresAdapter, createPostgresDatabaseConnection } from "../../src/index.js";
import { FixtureTableRegistry } from "../helpers/tables";
// Relative, not by package name: inside a git worktree `@corabase/server`
// resolves into the primary checkout.
import { initializeCorabaseBackend, _resetCorabaseMock } from "../../../server/src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "../..");
const monorepoRoot = path.resolve(pkgRoot, "../..");

/** The key the move, the sync and the lift lock on. */
const LOCK = "hashtext('corabase_schema_rename')";

/** A database 0.39 left: the stamp, a users table with a bounded column, its tokens, and an app table in `rebase`. */
const LEGACY = `
    CREATE SCHEMA rebase;
    CREATE TABLE rebase.schema_meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL);
    INSERT INTO rebase.schema_meta (key, value) VALUES ('auth_schema_version', '2');
    CREATE TABLE rebase.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, display_name varchar(100), nickname text);
    CREATE TABLE rebase.refresh_tokens (id text PRIMARY KEY, uid uuid REFERENCES rebase.users(id));
    CREATE TABLE rebase.notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title varchar(50));
    INSERT INTO rebase.users (email, display_name) VALUES ('ada@example.com', 'Ada');
    INSERT INTO rebase.notes (title) VALUES ('first');
    GRANT SELECT ON rebase.users TO PUBLIC;
`;

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return (await client.query(text)).rows;
    } finally {
        await client.end();
    }
}

/** `work` on one connection to `url`, as a runner. */
async function onSession<T>(url: string, work: (run: RawSqlRunner) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return await work(async (text) => (await client.query(text)).rows);
    } finally {
        await client.end();
    }
}

/** What `promise` was rejected with, its cause's message included (drizzle wraps the Postgres error). */
async function failureOf(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
    } catch (err) {
        const cause = err instanceof Error && err.cause instanceof Error ? ` ${err.cause.message}` : "";
        return `${err instanceof Error ? err.message : String(err)}${cause}`;
    }
    return "resolved";
}

/** The views a compatibility schema holds (`rebase`, or `cora` for the table move's), by name. */
async function views(url: string, schema: "rebase" | "cora" = "rebase"): Promise<string[]> {
    return (await query(url, `SELECT relname FROM pg_class WHERE relnamespace = '${schema}'::regnamespace AND relkind = 'v' ORDER BY 1`))
        .map((row) => String(row.relname));
}

/** Whether another connection could take the lock the move and the sync take, right now. */
async function lockIsFree(url: string): Promise<boolean> {
    return onSession(url, async (run) => {
        const [row] = await run(`SELECT pg_try_advisory_lock(${LOCK}) AS taken`);
        if (row?.taken === true) await run(`SELECT pg_advisory_unlock(${LOCK})`);
        return row?.taken === true;
    });
}

describe("schema changes under the compatibility views (E2E)", () => {
    let container: PgContainer;
    const quiet: Array<{ mockRestore(): void }> = [];

    beforeAll(async () => {
        // pgvector, for the push that widens a vector column.
        container = await startPgContainer({ image: PGVECTOR_IMAGE });
        quiet.push(
            vi.spyOn(console, "log").mockImplementation(() => undefined),
            vi.spyOn(console, "info").mockImplementation(() => undefined),
            vi.spyOn(console, "debug").mockImplementation(() => undefined)
        );
    }, 180_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    function urlFor(database: string): string {
        const url = new URL(container.connectionString);
        url.pathname = `/${database}`;
        return url.toString();
    }

    async function movedDatabase(name: string): Promise<string> {
        await query(container.connectionString, `CREATE DATABASE ${name}`);
        const url = urlFor(name);
        await query(url, LEGACY);
        await onSession(url, async (run) => {
            await moveLegacySchema(run);
            await moveTablesToCorabase(run);
        });
        return url;
    }

    describe("through the driver's aroundSchemaChange", () => {
        let url: string;
        let pool: pg.Pool;
        let driver: PostgresBackendDriver;

        beforeAll(async () => {
            url = await movedDatabase("around_change");
            pool = new pg.Pool({ connectionString: url });
            const registry = new FixtureTableRegistry();
            const db = drizzle(pool);
            const realtime = new RealtimeService(db, registry);
            driver = new PostgresBackendDriver(db, realtime, registry);
            realtime.setDataDriver(driver);
        }, 60_000);

        afterAll(async () => {
            if (pool) await pool.end().catch(() => undefined);
        });

        const exec = (text: string) => driver.admin.executeSql!(text);

        it("a retype is refused while the views stand: the hazard this covers", async () => {
            expect(await views(url)).toEqual(["notes", "refresh_tokens", "schema_meta", "users"]);
            expect(await views(url, "cora")).toEqual(["notes", "refresh_tokens", "schema_meta", "users"]);
            expect(await failureOf(exec("ALTER TABLE corabase.users ALTER COLUMN display_name TYPE varchar(200)")))
                .toMatch(/cannot alter type of a column used by a view or rule/);
            expect(await failureOf(exec("ALTER TABLE corabase.users DROP COLUMN nickname"))).toMatch(/other objects depend on it/);
        });

        it("retypes corabase.users, holding the lock, and rebase.users is a view over the new type afterwards", async () => {
            let lockedDuring: boolean | undefined;
            await driver.admin.aroundSchemaChange!(async () => {
                lockedDuring = !(await lockIsFree(url));
                await exec("ALTER TABLE corabase.users ALTER COLUMN display_name TYPE varchar(200)");
            });
            expect(lockedDuring).toBe(true);
            expect(await lockIsFree(url)).toBe(true);
            for (const schema of ["rebase", "cora"] as const) {
                expect(await views(url, schema), schema).toEqual(["notes", "refresh_tokens", "schema_meta", "users"]);
                const [column] = await query(url, `SELECT character_maximum_length AS width FROM information_schema.columns
                    WHERE table_schema = '${schema}' AND table_name = 'users' AND column_name = 'display_name'`);
                expect(column.width, schema).toBe(200);
                const [user] = await query(url, `SELECT display_name FROM ${schema}.users`);
                expect(user.display_name, schema).toBe("Ada");
                // With the table's grants, as the sync gives them.
                const [granted] = await query(url, `SELECT has_table_privilege('public', '${schema}.users', 'SELECT') AS ok`);
                expect(granted.ok, schema).toBe(true);
            }
        });

        it("drops a column and a table, and brings back no view for the table that is gone", async () => {
            await driver.admin.aroundSchemaChange!(async () => {
                await exec("ALTER TABLE corabase.users DROP COLUMN nickname");
                await exec("DROP TABLE corabase.refresh_tokens");
            });
            for (const schema of ["rebase", "cora"] as const) {
                expect(await views(url, schema), schema).toEqual(["notes", "schema_meta", "users"]);
                const columns = await query(url, `SELECT column_name FROM information_schema.columns
                    WHERE table_schema = '${schema}' AND table_name = 'users' ORDER BY ordinal_position`);
                expect(columns.map((row) => row.column_name), schema).toEqual(["id", "email", "display_name"]);
            }
        });

        it("puts the views back when the change fails, and the failure is the change's", async () => {
            expect(await failureOf(driver.admin.aroundSchemaChange!(async () => {
                await exec("ALTER TABLE corabase.users ALTER COLUMN email TYPE integer");
            }))).toMatch(/cannot be cast automatically/);
            expect(await views(url)).toEqual(["notes", "schema_meta", "users"]);
            expect(await views(url, "cora")).toEqual(["notes", "schema_meta", "users"]);
            expect(await lockIsFree(url)).toBe(true);
        });

        it("syncs without a change afterwards", async () => {
            await onSession(url, syncCompatSchema);
            expect(await views(url)).toEqual(["notes", "schema_meta", "users"]);
            expect(await views(url, "cora")).toEqual(["notes", "schema_meta", "users"]);
        });
    });

    it("cora db push widens a vector column of an app table declared schema: \"rebase\" on a moved database", async () => {
        // Atlas never sees a `vector` column (`getVectorExcludes`); the push
        // retypes one whose `dimensions` changed while it holds no values
        // (`vectorDimensionGuard`, in vector.sql). Atlas's own changes to an
        // app table in `corabase`: `push-framework-schema-tables-e2e.test.ts`.
        await query(container.connectionString, "CREATE DATABASE push_moved");
        const url = urlFor("push_moved");
        await query(url, `CREATE EXTENSION vector; ${LEGACY}
            CREATE TABLE rebase.docs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text, embedding vector(3));
            INSERT INTO rebase.docs (title) VALUES ('first');`);
        await onSession(url, async (run) => {
            await moveLegacySchema(run);
            await moveTablesToCorabase(run);
        });
        expect(await views(url)).toContain("docs");
        expect(await views(url, "cora")).toContain("docs");

        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cora-compat-push-"));
        const backendDir = path.join(workDir, "backend");
        const schemaDir = path.join(backendDir, "schema");
        fs.mkdirSync(schemaDir, { recursive: true });
        fs.writeFileSync(path.join(backendDir, "package.json"), JSON.stringify({ name: "e2e-compat-push", type: "module" }));
        fs.writeFileSync(path.join(schemaDir, "docs.ts"), `import { col, defineTable } from "@corabase/types";

export const docs = defineTable("docs", {
    schema: "rebase",
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        title: col.text(),
        embedding: col.vector({ dimensions: 4, vectorIndex: false })
    },
    rls: "admin-only"
});
`);
        fs.writeFileSync(path.join(schemaDir, "index.ts"), `export { docs } from "./docs";\n`);
        const env = { ...process.env } as Record<string, string>;
        for (const key of Object.keys(env)) if (/^(npm_|PNPM_|pnpm_|NPM_)/i.test(key)) delete env[key];
        env.DATABASE_URL = url;
        env.TSX_TSCONFIG_PATH = path.join(monorepoRoot, "tsconfig.typecheck.json");
        try {
            const pushed = await execa(
                path.join(monorepoRoot, "node_modules", ".bin", "tsx"),
                [path.join(pkgRoot, "src", "cli.ts"), "db", "push", "--schema-dir", schemaDir, "--yes"],
                { cwd: backendDir, env, reject: false, stdin: "ignore", all: true }
            );
            expect(pushed.exitCode, pushed.all).toBe(0);
        } finally {
            fs.rmSync(workDir, { recursive: true, force: true });
        }
        const [embedding] = await query(url, `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
            WHERE attrelid = 'corabase.docs'::regclass AND attname = 'embedding'`);
        expect(embedding.type).toBe("vector(4)");
        for (const schema of ["rebase", "cora"] as const) {
            expect(await views(url, schema), schema).toContain("docs");
            const [row] = await query(url, `SELECT title, format_type(atttypid, atttypmod) AS type FROM ${schema}.docs, pg_attribute WHERE attrelid = '${schema}.docs'::regclass AND attname = 'embedding'`);
            expect(row, schema).toEqual({ title: "first", type: "vector(4)" });
        }
    }, 240_000);

    it("on a database that never moved, runs the change as it is: one catalogue read, no lock", async () => {
        await query(container.connectionString, "CREATE DATABASE never_moved");
        const url = urlFor("never_moved");
        // The shape a fresh 0.40 boot leaves: `cora`, and the compatibility
        // schema holding only the `schema_meta` view.
        await query(url, `CREATE SCHEMA cora; CREATE SCHEMA IF NOT EXISTS corabase;
            CREATE TABLE corabase.schema_meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL);
            CREATE TABLE corabase.users (id uuid PRIMARY KEY, display_name varchar(100));`);
        await onSession(url, syncCompatSchema);
        expect(await views(url)).toEqual(["schema_meta"]);
        for (const shape of ["with the compatibility schema", "without it"]) {
            if (shape === "without it") await query(url, "DROP SCHEMA rebase CASCADE");
            const issued: string[] = [];
            let lockedDuring: boolean | undefined;
            await onSession(url, (run) => withCompatViewsLifted(async (text) => {
                issued.push(text);
                return run(text);
            }, async () => {
                lockedDuring = !(await lockIsFree(url));
                await query(url, "ALTER TABLE corabase.users ALTER COLUMN display_name TYPE varchar(200)");
            }));
            expect(issued, shape).toHaveLength(1);
            expect(lockedDuring, shape).toBe(false);
        }
    }, 60_000);

    it("gives cora.enqueue_job and cora.record_history their rebase wrappers on the first boot", async () => {
        await query(container.connectionString, "CREATE DATABASE first_boot");
        const url = urlFor("first_boot");
        _resetCorabaseMock?.();
        const connection = createPostgresDatabaseConnection(url);
        try {
            const backend = await initializeCorabaseBackend({
                app: new Hono(),
                server: createServer(),
                tables: [],
                history: true,
                jobs: { enabled: true },
                database: createPostgresAdapter({ connection: connection.db, connectionString: url }),
                auth: { jwtSecret: "compat-e2e-jwt-secret-compat-e2e-jwt-secret", serviceKey: "compat-e2e-service-key-compat-e2e-key" },
                cronPersistence: false
            });
            await backend.shutdown(1_000).catch(() => undefined);
        } finally {
            await connection.pool.end().catch(() => undefined);
        }
        const wrappers = await query(url, `SELECT p.proname AS name FROM pg_proc p
            WHERE p.pronamespace = 'rebase'::regnamespace AND p.proname IN ('enqueue_job', 'record_history') ORDER BY 1`);
        expect(wrappers.map((row) => row.name)).toEqual(["enqueue_job", "record_history"]);
    }, 120_000);

    it("removes compatibility wrappers that mirror nothing: a cora function gone, and an extension's", async () => {
        const url = await movedDatabase("pruned");
        await query(url, `
            CREATE FUNCTION cora.cora_cdc_notify() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
            CREATE FUNCTION cora.greet(who text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ''hi '' || who';
            CREATE EXTENSION pg_trgm SCHEMA cora;`);
        await onSession(url, syncCompatSchema);
        // What an earlier 0.40 build left: a wrapper over an extension's
        // function, stamped like every other.
        await query(url, `
            CREATE FUNCTION rebase.similarity(text, text) RETURNS real LANGUAGE sql IMMUTABLE AS 'SELECT cora.similarity($1, $2)';
            COMMENT ON FUNCTION rebase.similarity(text, text) IS 'corabase:compat 0123456789abcdef';`);
        const compat = async () => (await query(url, `SELECT proname FROM pg_proc
            WHERE pronamespace = 'rebase'::regnamespace AND proname IN ('cora_cdc_notify', 'greet', 'similarity', 'mine') ORDER BY 1`))
            .map((row) => String(row.proname));
        expect(await compat()).toEqual(["cora_cdc_notify", "greet", "similarity"]);

        // Trigger capture removed; a function of the user's own beside the
        // wrappers is never touched.
        await query(url, `DROP FUNCTION cora.cora_cdc_notify();
            CREATE FUNCTION rebase.mine() RETURNS int LANGUAGE sql AS 'SELECT 1';`);
        await onSession(url, syncCompatSchema);
        expect(await compat()).toEqual(["greet", "mine"]);

        // A cora function whose argument types changed: the old wrapper goes, the new one comes.
        await query(url, "DROP FUNCTION cora.greet(text); CREATE FUNCTION cora.greet(who varchar) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ''hello '' || who';");
        await onSession(url, syncCompatSchema);
        const [greet] = await query(url, `SELECT string_agg(pg_get_function_identity_arguments(oid), '; ') AS args
            FROM pg_proc WHERE pronamespace = 'rebase'::regnamespace AND proname = 'greet'`);
        expect(greet.args).toBe("who character varying");
    }, 60_000);
});
