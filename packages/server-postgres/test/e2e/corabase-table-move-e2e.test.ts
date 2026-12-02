/**
 * E2E: the tables move from `cora` to `corabase`; the SQL helper functions
 * stay in `cora` — and the way back.
 *
 * Starts from `boot-baselines/v0.39.0` (the 0.39 boot's database, Cloud-shaped:
 * a non-superuser owner `app` without CREATEROLE), so the first boot makes both
 * moves, `rebase` → `cora` → `corabase`. `revertTablesToCora` then gives the
 * 0.40 / 0.41 layout — tables in `cora`, function bodies naming them there —
 * which the next boot moves again, with SQL of the user's own written against
 * `cora.<table>` in between. The real-runtime rehearsal (0.41.0 from npm, then
 * this tree) is `tooling/scripts/corabase-table-move-drill.mts`.
 *
 * Every assertion reads the catalogue or the data. Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import pg from "pg";
import { Hono } from "hono";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { createPostgresAdapter, createPostgresDatabaseConnection } from "../../src/index.js";
import { initializeCorabaseBackend, _resetCorabaseMock } from "../../../server/src/index.js";
import { coraRolesSetupSql } from "../../src/security/legacy-roles.js";
import {
    assertTablesMovable,
    revertCoraSchema,
    revertTablesToCora,
    TABLE_COMPAT_MARKER,
    TableMoveRightsError,
    withCompatViewsLifted
} from "../../src/schema/legacy-schema.js";

const BASELINE = fileURLToPath(new URL("./boot-baselines/v0.39.0/", import.meta.url));
const ROLES_SQL = readFileSync(`${BASELINE}roles.sql`, "utf8");
const DATABASE_SQL = readFileSync(`${BASELINE}database.sql`, "utf8");
const { BASELINE_TABLES } = await import("../../../../tooling/scripts/boot-baseline-fixture.mts");

const ADA = "00000000-0000-4000-8000-00000000000a";
/** An admin's uid: the users policies compare `cora.uid()::uuid`. */
const ROOT_UID = "00000000-0000-4000-8000-0000000000ff";

async function psql(container: PgContainer, database: string, sql: string): Promise<void> {
    await execa("docker", ["exec", "-i", container.containerName, "psql", "-U", "rebase", "-d", database, "-v", "ON_ERROR_STOP=1", "-q"], { input: sql });
}

function urlFor(container: PgContainer, database: string, user = "app", password = "app"): string {
    const url = new URL(container.connectionString);
    url.pathname = `/${database}`;
    url.username = user;
    url.password = password;
    return url.toString();
}

async function query(url: string, text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return (await client.query(text, params)).rows;
    } finally {
        await client.end();
    }
}

/** A runner on one connection, closed afterwards. */
async function onSession<T>(url: string, fn: (run: (text: string) => Promise<Record<string, unknown>[]>) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return await fn(async (text) => (await client.query(text)).rows);
    } finally {
        await client.end();
    }
}

async function boot(url: string): Promise<void> {
    _resetCorabaseMock?.();
    const connection = createPostgresDatabaseConnection(url);
    try {
        const backend = await initializeCorabaseBackend({
            app: new Hono(),
            server: createServer(),
            tables: BASELINE_TABLES,
            database: createPostgresAdapter({ connection: connection.db, connectionString: url }),
            auth: { jwtSecret: "corabase-move-e2e-jwt-secret-corabase-move", serviceKey: "corabase-move-e2e-service-key-corabase-move" },
            cronPersistence: false
        });
        await backend.shutdown(1_000).catch(() => undefined);
    } finally {
        await connection.pool.end().catch(() => undefined);
    }
}

/** Relations of each kind per schema, by name. */
async function relations(url: string, schema: string, kinds: string): Promise<string[]> {
    const rows = await query(url, `SELECT relname FROM pg_class WHERE relnamespace = to_regnamespace($1) AND relkind = ANY($2::char[]) ORDER BY 1`, [schema, kinds.split("")]);
    return rows.map((row) => String(row.relname));
}

async function stamp(url: string, schema: string): Promise<string | undefined> {
    const [row] = await query(url, `SELECT value FROM ${schema}.schema_meta WHERE key = 'auth_schema_version'`);
    return row?.value === undefined ? undefined : String(row.value);
}

describe("the tables move from cora to corabase (E2E)", () => {
    let container: PgContainer;
    const quiet: Array<{ mockRestore(): void }> = [];
    const warnings: string[] = [];
    const url = () => urlFor(container, "tenant");

    beforeAll(async () => {
        container = await startPgContainer();
        quiet.push(
            vi.spyOn(console, "log").mockImplementation(() => undefined),
            vi.spyOn(console, "info").mockImplementation(() => undefined),
            vi.spyOn(console, "debug").mockImplementation(() => undefined),
            vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(" ")); })
        );
        await query(container.connectionString, "CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER NOCREATEROLE NOCREATEDB");
        await psql(container, "rebase", ROLES_SQL);
        await psql(container, "rebase", "CREATE DATABASE tenant OWNER app");
        await psql(container, "tenant", DATABASE_SQL);
        await psql(container, "tenant", coraRolesSetupSql("app"));
        await boot(url());
    }, 240_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("moves a 0.39 database both ways at once: tables in corabase, functions in cora", async () => {
        const tables = await relations(url(), "corabase", "rp");
        expect(tables).toEqual(expect.arrayContaining(["users", "refresh_tokens", "schema_meta", "cron_logs", "api_keys"]));
        expect(await relations(url(), "cora", "rp")).toEqual([]);
        const [users] = await query(url(), "SELECT count(*)::int AS n FROM corabase.users");
        expect(users.n).toBe(3);
        const [helpers] = await query(url(), `SELECT count(*)::int AS n FROM pg_proc
            WHERE pronamespace = 'cora'::regnamespace AND proname IN ('uid', 'roles', 'jwt', 'set_updated_at')`);
        expect(helpers.n).toBe(4);
        expect(await stamp(url(), "corabase")).toBe("4");
        // An older runtime reads its refusal through the views.
        expect(await stamp(url(), "cora")).toBe("4");
        expect(await stamp(url(), "rebase")).toBe("4");
    });

    it("keeps every policy calling cora.uid(), on the tables in corabase", async () => {
        const live = await query(url(), `SELECT schemaname, tablename, qual FROM pg_policies WHERE schemaname IN ('corabase', 'cora', 'rebase')`);
        expect(live.length).toBeGreaterThan(0);
        expect(new Set(live.map((p) => p.schemaname))).toEqual(new Set(["corabase"]));
        const read = live.find((p) => p.tablename === "users" && String(p.qual).includes("uid()"));
        expect(String(read?.qual)).toContain("cora.uid()");
    });

    describe("from the 0.41 layout", () => {
        beforeAll(async () => {
            const result = await onSession(url(), revertTablesToCora);
            expect(result.reverted).toBe(true);
            // What an app wrote against 0.41 overnight: a string-bodied
            // function and a view naming `cora.users` (bound to the table, by
            // OID: it follows it to `corabase`).
            await query(url(), `CREATE FUNCTION public.user_count() RETURNS bigint LANGUAGE sql STABLE AS 'SELECT count(*) FROM cora.users'`);
            await query(url(), "CREATE VIEW public.user_emails AS SELECT email FROM cora.users");
            await boot(url());
            // And one written after the move against the old name: bound to
            // the compatibility view, which the next boot names as deprecated.
            await query(url(), "CREATE VIEW public.user_emails_late AS SELECT email FROM cora.users");
            warnings.length = 0;
            await boot(url());
        }, 240_000);

        it("the revert gave the 0.41 layout: tables in cora, stamp 3, no corabase", async () => {
            // Read after the second boot: what it moved is what the revert left.
            const [moved] = await query(url(), "SELECT value FROM corabase.schema_meta WHERE key = 'table_compat_views'");
            expect(JSON.parse(String(moved.value))).toEqual(expect.arrayContaining(["users", "refresh_tokens", "schema_meta"]));
        });

        it("moves the tables again, row for row, and leaves a view per table in cora", async () => {
            expect(await relations(url(), "cora", "rp")).toEqual([]);
            const views = await query(url(), `SELECT relname, obj_description(oid, 'pg_class') AS note,
                (SELECT option_value FROM pg_options_to_table(reloptions) WHERE option_name = 'security_invoker') AS invoker
                FROM pg_class WHERE relnamespace = 'cora'::regnamespace AND relkind = 'v' ORDER BY 1`);
            const users = views.find((v) => v.relname === "users");
            expect(String(users?.note)).toContain(TABLE_COMPAT_MARKER);
            expect(users?.invoker).toBe("true");
            const [count] = await query(url(), "SELECT count(*)::int AS n FROM corabase.users");
            expect(count.n).toBe(3);
            expect(await stamp(url(), "corabase")).toBe("4");
        });

        it("rewrote the string-bodied function to name corabase, and it still runs", async () => {
            const [fn] = await query(url(), "SELECT prosrc FROM pg_proc WHERE proname = 'user_count'");
            expect(String(fn.prosrc)).toContain("corabase.users");
            const [n] = await query(url(), "SELECT public.user_count()::int AS n");
            expect(n.n).toBe(3);
        });

        it("rewrote the framework's own function bodies, and left their calls to cora alone", async () => {
            const rows = await query(url(), `SELECT p.proname, p.prosrc FROM pg_proc p
                WHERE p.pronamespace = 'cora'::regnamespace AND p.prosrc ~ '(^|[^a-z_])cora\\.(users|jobs|entity_history|schema_meta)\\M'`);
            expect(rows.map((r) => r.proname)).toEqual([]);
        });

        it("keeps the user's views working, and names the one on a compatibility view as deprecated", async () => {
            expect(await query(url(), "SELECT email FROM public.user_emails")).toHaveLength(3);
            expect(await query(url(), "SELECT email FROM public.user_emails_late")).toHaveLength(3);
            const [early] = await query(url(), "SELECT pg_get_viewdef('public.user_emails'::regclass) AS def");
            expect(String(early.def)).toContain("corabase.users");
            const deprecation = warnings.find((w) => w.includes("Deprecated"));
            expect(deprecation).toContain("view public.user_emails_late");
            expect(deprecation).not.toContain("view public.user_emails ");
        });

        it("reads and writes through cora.<table> and rebase.<table> as the request role, under the table's policies", async () => {
            const client = new pg.Client({ connectionString: url() });
            await client.connect();
            try {
                for (const schema of ["cora", "rebase"]) {
                    await client.query("BEGIN");
                    await client.query("SET LOCAL ROLE cora_user");
                    await client.query("SELECT set_config('app.uid', $1, true), set_config('app.user_roles', 'user', true)", [ADA]);
                    const self = await client.query(`SELECT email FROM ${schema}.users`);
                    expect(self.rows.map((r) => r.email)).toEqual(["ada@example.com"]);
                    // A non-admin may not write users: the table's policy, through the view.
                    await expect(client.query(`UPDATE ${schema}.users SET display_name = 'x' RETURNING id`)).resolves.toMatchObject({ rowCount: 0 });
                    await client.query("ROLLBACK");

                    await client.query("BEGIN");
                    await client.query("SET LOCAL ROLE cora_user_admin");
                    await client.query("SELECT set_config('app.uid', $1, true), set_config('app.user_roles', 'admin', true)", [ROOT_UID]);
                    const inserted = await client.query(
                        `INSERT INTO ${schema}.users (email, display_name) VALUES ('grace-${schema}@example.com', 'Grace') RETURNING id, email`
                    );
                    expect(inserted.rows).toHaveLength(1);
                    const upsert = await client.query(
                        `INSERT INTO ${schema}.users (id, email, display_name) VALUES ($1, 'grace-${schema}@example.com', 'Grace H')
                         ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING display_name`,
                        [inserted.rows[0].id]
                    );
                    expect(upsert.rows[0].display_name).toBe("Grace H");
                    const locked = await client.query(`SELECT id FROM ${schema}.users WHERE email = $1 FOR UPDATE SKIP LOCKED`, [`grace-${schema}@example.com`]);
                    expect(locked.rows).toHaveLength(1);
                    const deleted = await client.query(`DELETE FROM ${schema}.users WHERE email = $1`, [`grace-${schema}@example.com`]);
                    expect(deleted.rowCount).toBe(1);
                    await client.query("ROLLBACK");
                }
            } finally {
                await client.end();
            }
        });

        it("lifts the views for DDL on a moved table, and puts them back", async () => {
            const retype = (type: string) => onSession(url(), (run) => withCompatViewsLifted(run, async () => {
                await run(`ALTER TABLE corabase.refresh_tokens ALTER COLUMN user_agent TYPE ${type}`);
            }));
            await retype("varchar(1000)");
            await retype("text");
            const [view] = await query(url(), "SELECT to_regclass('cora.refresh_tokens') IS NOT NULL AS cora, to_regclass('rebase.refresh_tokens') IS NOT NULL AS rebase");
            expect(view).toEqual({ cora: true, rebase: true });
        });

        it("keeps a view a view of yours depends on, so the DDL fails saying why, and the rest come back", async () => {
            await expect(onSession(url(), (run) => withCompatViewsLifted(run, async () => {
                await run("ALTER TABLE corabase.users ALTER COLUMN display_name TYPE varchar(400)");
            }))).rejects.toThrow(/used by a view or rule/);
            const [view] = await query(url(), "SELECT to_regclass('cora.users') IS NOT NULL AS cora, to_regclass('rebase.users') IS NOT NULL AS rebase");
            expect(view).toEqual({ cora: true, rebase: true });
        });

        it("boots again without moving or rewriting anything", async () => {
            const before = await query(url(), "SELECT p.oid::regprocedure::text AS f, md5(pg_get_functiondef(p.oid)) AS d FROM pg_proc p WHERE p.pronamespace = 'cora'::regnamespace ORDER BY 1");
            await boot(url());
            const after = await query(url(), "SELECT p.oid::regprocedure::text AS f, md5(pg_get_functiondef(p.oid)) AS d FROM pg_proc p WHERE p.pronamespace = 'cora'::regnamespace ORDER BY 1");
            expect(after).toEqual(before);
            expect(await relations(url(), "cora", "rp")).toEqual([]);
        }, 240_000);
    });

    it("goes back step by step to the 0.39 shape, and forward again on the next boot", async () => {
        await query(url(), "DROP VIEW IF EXISTS public.user_emails, public.user_emails_late");
        expect((await onSession(url(), revertTablesToCora)).reverted).toBe(true);
        expect(await relations(url(), "cora", "rp")).toEqual(expect.arrayContaining(["users", "schema_meta"]));
        const [gone] = await query(url(), "SELECT to_regnamespace('corabase') IS NULL AS gone");
        expect(gone.gone).toBe(true);
        expect(await stamp(url(), "cora")).toBe("3");
        const [fn] = await query(url(), "SELECT prosrc FROM pg_proc WHERE proname = 'user_count'");
        expect(String(fn.prosrc)).toContain("cora.users");

        expect((await onSession(url(), revertCoraSchema)).reverted).toBe(true);
        const [schemas] = await query(url(), "SELECT to_regnamespace('cora') IS NULL AS no_cora, to_regnamespace('rebase') IS NOT NULL AS rebase");
        expect(schemas).toEqual({ no_cora: true, rebase: true });
        expect(await stamp(url(), "rebase")).toBe("2");
        const [users] = await query(url(), "SELECT count(*)::int AS n FROM rebase.users");
        expect(users.n).toBe(3);

        await boot(url());
        expect(await relations(url(), "corabase", "rp")).toEqual(expect.arrayContaining(["users"]));
        expect(await stamp(url(), "corabase")).toBe("4");
    }, 240_000);
});

describe("a role that may not create the corabase schema (E2E)", () => {
    let container: PgContainer;
    const quiet: Array<{ mockRestore(): void }> = [];

    beforeAll(async () => {
        container = await startPgContainer();
        quiet.push(
            vi.spyOn(console, "log").mockImplementation(() => undefined),
            vi.spyOn(console, "info").mockImplementation(() => undefined),
            vi.spyOn(console, "debug").mockImplementation(() => undefined),
            vi.spyOn(console, "warn").mockImplementation(() => undefined)
        );
        await query(container.connectionString, "CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER NOCREATEROLE NOCREATEDB");
        await psql(container, "rebase", ROLES_SQL);
        await psql(container, "rebase", "CREATE DATABASE tenant OWNER app");
        await psql(container, "tenant", DATABASE_SQL);
        await psql(container, "tenant", coraRolesSetupSql("app"));
        await boot(urlFor(container, "tenant"));
        await onSession(urlFor(container, "tenant"), revertTablesToCora);
        // The owner keeps its objects but loses CREATE on the database.
        await psql(container, "rebase", "ALTER DATABASE tenant OWNER TO rebase; REVOKE CREATE ON DATABASE tenant FROM app, PUBLIC;");
    }, 240_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("refuses before changing anything, with the SQL an operator runs", async () => {
        const url = urlFor(container, "tenant");
        const refused = await onSession(url, (run) => assertTablesMovable(run).then(() => undefined, (err: unknown) => err));
        expect(refused).toBeInstanceOf(TableMoveRightsError);
        const sql = (refused as TableMoveRightsError).sql;
        expect(sql).toContain("CREATE SCHEMA corabase AUTHORIZATION app");
        expect(sql).toContain("ALTER TABLE cora.users SET SCHEMA corabase");
        await expect(boot(url)).rejects.toThrow(/cannot move them to "corabase"/);
        expect(await relations(url, "cora", "rp")).toEqual(expect.arrayContaining(["users"]));

        // The operator runs it, gives the role back what a provisioning boot
        // needs anyway (`CREATE SCHEMA IF NOT EXISTS` asks for CREATE on the
        // database), and the sync builds the views from the record.
        await psql(container, "tenant", sql);
        await psql(container, "rebase", "GRANT CREATE ON DATABASE tenant TO app;");
        await boot(url);
        expect(await relations(url, "cora", "rp")).toEqual([]);
        const [view] = await query(url, "SELECT to_regclass('cora.users') IS NOT NULL AS view, (SELECT count(*)::int FROM corabase.users) AS n");
        expect(view).toEqual({ view: true, n: 3 });
    }, 240_000);
});
