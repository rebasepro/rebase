/**
 * E2E: the 0.40 request-role move on PostgreSQL 15 and 16, where it meets the
 * databases people actually have.
 *
 * - The boot's move from `rebase_user` to `cora_user` on a database where
 *   another role owns a table `rebase_user` was given a share of: it completes,
 *   records `cora_user`, copies what the connection may grant, and leaves the
 *   rest to the owner — on 16 the grant used to fail every boot with 42501, on
 *   15 it "copied" nothing while logging success.
 * - `cora db request-role migrate` on a database still on the pre-0.40
 *   `rebase` schema: it moves the schema first, then copies what `rebase_user`
 *   held; it used to read no recorded role, copy nothing, and create `cora`
 *   beside `rebase`, which every boot then refused.
 * - The setup SQL printed for an administrator runs on the server it was
 *   printed for (15 has no per-grant SET / INHERIT options).
 *
 * Each server is its own container, removed afterwards. Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execa } from "execa";
import pg from "pg";
import { logger } from "@corabase/server";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { coraRolesSetupSql, moveLegacyDefaultRequestRole } from "../../src/security/legacy-roles.js";
import { readRecordedRequestRoles } from "../../src/security/rls-enforcement.js";
import { readCoraSchemaState } from "../../src/schema/legacy-schema.js";
import { prepareCoraSchema } from "../../src/schema/cora-schema-boot.js";
import { requestRoleCommand } from "../../src/request-role-cli.js";
import { closeAppClients } from "../../src/cli-helpers.js";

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

async function withClient<T>(url: string, fn: (run: (text: string) => Promise<Record<string, unknown>[]>, client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return await fn(async (text) => (await client.query(text)).rows, client);
    } finally {
        await client.end();
    }
}

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
    return withClient(url, (run) => run(text));
}

/**
 * What a 0.39 boot left, small: `rebase.schema_meta` stamped 2 with no request
 * role recorded, `public.songs` owned by `app` with a policy `TO rebase_user`,
 * and — shared with another application on the same database — `reporting.daily`
 * and `public.ledger`, owned by `other`, which gave `rebase_user` a share.
 */
const LEGACY_DATABASE_SQL = `
    CREATE SCHEMA rebase AUTHORIZATION app;
    CREATE TABLE rebase.schema_meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL);
    INSERT INTO rebase.schema_meta (key, value) VALUES ('auth_schema_version', '2');
    ALTER TABLE rebase.schema_meta OWNER TO app;
    CREATE TABLE public.songs (id serial PRIMARY KEY, title text NOT NULL);
    ALTER TABLE public.songs OWNER TO app;
    ALTER TABLE public.songs ENABLE ROW LEVEL SECURITY;
    INSERT INTO public.songs (title) VALUES ('one'), ('two');
    SET ROLE app;
    CREATE POLICY songs_read ON public.songs FOR SELECT TO rebase_user USING (true);
    GRANT USAGE ON SCHEMA public TO rebase_user;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.songs TO rebase_user;
    RESET ROLE;
    CREATE SCHEMA reporting AUTHORIZATION other;
    GRANT USAGE ON SCHEMA reporting TO rebase_user;
    SET ROLE other;
    CREATE TABLE reporting.daily (day date, total int);
    INSERT INTO reporting.daily VALUES (current_date, 7);
    GRANT SELECT ON reporting.daily TO rebase_user;
    RESET ROLE;
    CREATE TABLE public.ledger (id int);
    INSERT INTO public.ledger VALUES (1);
    ALTER TABLE public.ledger OWNER TO other;
    SET ROLE other;
    ALTER TABLE public.ledger ENABLE ROW LEVEL SECURITY;
    CREATE POLICY ledger_read ON public.ledger FOR SELECT TO rebase_user USING (true);
    GRANT SELECT ON public.ledger TO rebase_user;
    RESET ROLE;
`;

describe.each(["postgres:16-alpine", "postgres:15-alpine"])("the 0.40 request-role move on %s (E2E)", (image) => {
    let container: PgContainer;
    let version: number;
    const quiet: Array<{ mockRestore(): void }> = [];
    const warnings: string[] = [];

    beforeAll(async () => {
        container = await startPgContainer({ image });
        quiet.push(
            vi.spyOn(console, "log").mockImplementation(() => undefined),
            vi.spyOn(console, "info").mockImplementation(() => undefined),
            vi.spyOn(console, "debug").mockImplementation(() => undefined),
            vi.spyOn(console, "warn").mockImplementation(() => undefined),
            vi.spyOn(logger, "warn").mockImplementation((message: unknown) => { warnings.push(String(message)); })
        );
        // Cloud-shaped: `app` owns its tables and may create roles; `rebase_user`
        // is the previous release's request role, made by a superuser.
        await psql(container, "rebase", `
            CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER CREATEROLE NOCREATEDB;
            CREATE ROLE other NOLOGIN;
            CREATE ROLE rebase_user NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
            GRANT rebase_user TO app;
            CREATE DATABASE booted OWNER app;
            CREATE DATABASE migrated OWNER app;
        `);
        await psql(container, "booted", LEGACY_DATABASE_SQL);
        await psql(container, "migrated", LEGACY_DATABASE_SQL);
        const [row] = await query(container.connectionString, "SELECT current_setting('server_version_num')::int AS v");
        version = Number(row.v);
    }, 180_000);

    afterAll(async () => {
        await closeAppClients();
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("moves the boot to cora_user over a table another role owns, and names the grant its owner must run", async () => {
        const url = urlFor(container, "booted");
        const pool = new pg.Pool({ connectionString: url });
        try {
            await prepareCoraSchema(pool, { provision: true, rls: { roles: ["cora_user"], provisionRole: "auto" } });
        } finally {
            await pool.end();
        }
        warnings.length = 0;
        const moved = await withClient(url, (run) =>
            moveLegacyDefaultRequestRole(run, ["public", "cora"], { roles: ["cora_user"], provisionRole: "auto" }));
        expect(moved).toBe(true);
        expect(await withClient(url, (run) => readRecordedRequestRoles(run))).toEqual(["cora_user"]);

        const [grants] = await query(url, `SELECT has_table_privilege('cora_user', 'public.songs', 'SELECT, INSERT, UPDATE, DELETE') AS songs,
            has_table_privilege('cora_user', 'reporting.daily', 'SELECT') AS daily`);
        expect(grants).toEqual({ songs: true, daily: false });
        const [policy] = await query(url, "SELECT roles::text[] AS roles FROM pg_policies WHERE policyname = 'songs_read'");
        expect([...(policy.roles as string[])].sort()).toEqual(["cora_user", "rebase_user"]);

        const warned = warnings.join("\n");
        expect(warned).toContain("\"reporting\".\"daily\" (owner \"other\"): GRANT SELECT ON TABLE \"reporting\".\"daily\" TO \"cora_user\";");
        expect(warned).toContain("(owner \"other\"): ALTER POLICY \"ledger_read\" ON \"public\".\"ledger\" TO \"rebase_user\", \"cora_user\";");

        // The owner runs exactly what it was told, and cora_user reads the shared tables.
        const told = [...warned.matchAll(/\(owner "other"\): (.+;)$/gm)].map(([, statement]) => statement);
        expect(told).toHaveLength(4);
        await psql(container, "booted", `SET ROLE other;\n${told.join("\n")}`);
        const rows = await withClient(url, async (run) => {
            await run("BEGIN");
            await run("SET LOCAL ROLE cora_user");
            const read = await run("SELECT (SELECT count(*)::int FROM reporting.daily) AS daily, (SELECT count(*)::int FROM public.ledger) AS ledger");
            await run("ROLLBACK");
            return read;
        });
        expect(rows[0]).toEqual({ daily: 1, ledger: 1 });
    }, 120_000);

    it("db request-role migrate moves a database still on the rebase schema first, then copies what rebase_user held", async () => {
        const url = urlFor(container, "migrated");
        const before = process.env.DATABASE_URL;
        process.env.DATABASE_URL = url;
        try {
            await requestRoleCommand(["db", "request-role", "migrate", "--to", "acme_user", "--yes"]);
        } finally {
            if (before === undefined) delete process.env.DATABASE_URL;
            else process.env.DATABASE_URL = before;
        }
        expect(process.exitCode ?? 0).toBe(0);

        const facts = await withClient(url, (run) => readCoraSchemaState(run));
        expect(facts).toEqual({ state: "current", compat: true });
        expect(await withClient(url, (run) => readRecordedRequestRoles(run))).toEqual(["acme_user"]);
        const [grants] = await query(url, "SELECT has_table_privilege('acme_user', 'public.songs', 'SELECT, INSERT, UPDATE, DELETE') AS songs");
        expect(grants.songs).toBe(true);
        const [policy] = await query(url, "SELECT roles::text[] AS roles FROM pg_policies WHERE policyname = 'songs_read'");
        expect(policy.roles).toEqual(["acme_user"]);
        // The next boot's first step accepts the database.
        const pool = new pg.Pool({ connectionString: url });
        try {
            await expect(prepareCoraSchema(pool, { provision: false, rls: { roles: ["acme_user"], provisionRole: "auto" } })).resolves.toBeUndefined();
        } finally {
            await pool.end();
        }
    }, 120_000);

    it("prints role setup SQL that runs on this server", async () => {
        await psql(container, "rebase", "CREATE ROLE ops LOGIN PASSWORD 'ops' NOSUPERUSER NOCREATEROLE");
        await psql(container, "rebase", coraRolesSetupSql("ops", version));
        const [held] = await query(container.connectionString, `SELECT pg_has_role('ops', 'cora_user', 'MEMBER') AS user_role,
            pg_has_role('cora_user_admin', 'cora_admin', 'USAGE') AS admin_inherits`);
        expect(held).toEqual({ user_role: true, admin_inherits: true });
        // And again: every statement is safe to re-run.
        await psql(container, "rebase", coraRolesSetupSql("ops", version));
    }, 60_000);
});
