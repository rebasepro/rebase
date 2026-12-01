/**
 * E2E: a DML-only application role booting against a database that still
 * holds the pre-0.40 `rebase` schema, which another role owns.
 *
 * The role cannot rename the schema, so the only right answer is one refusal
 * that says so — the owner moves it once — and changes nothing. Two shapes of
 * the cluster around it:
 *
 * - a `rebase_user` exists on the server, but this connection never switched
 *   into it (another project made it). The boot used to say "This database's
 *   requests run as rebase_user" and print grants for a role it does not use;
 * - no `rebase_user` at all. The boot used to die on Postgres's bare
 *   "must be owner of schema rebase".
 *
 * And the other side: a connection that owns the schema but never ran as
 * `rebase_user` is not told about that role; the move goes ahead.
 *
 * Every assertion reads the catalogue. Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer } from "node:http";
import pg from "pg";
import { Hono } from "hono";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { createPostgresAdapter, createPostgresDatabaseConnection } from "../../src/index.js";
import { initializeCorabaseBackend, _resetCorabaseMock } from "../../../server/src/index.js";
import { prepareCoraSchema } from "../../src/schema/cora-schema-boot.js";
import { LegacySchemaOwnerRequiredError } from "../../src/schema/legacy-schema.js";
import { schemaRenameCommand } from "../../src/schema-rename-cli.js";

function urlFor(container: PgContainer, database: string, user: string, password: string): string {
    const url = new URL(container.connectionString);
    url.pathname = `/${database}`;
    url.username = user;
    url.password = password;
    return url.toString();
}

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return (await client.query(text)).rows;
    } finally {
        await client.end();
    }
}

/** The whole server boot, as whoever `url` names, with nothing declared. */
async function boot(url: string): Promise<void> {
    _resetCorabaseMock?.();
    const connection = createPostgresDatabaseConnection(url);
    try {
        const backend = await initializeCorabaseBackend({
            app: new Hono(),
            server: createServer(),
            tables: [],
            database: createPostgresAdapter({ connection: connection.db,
connectionString: url }),
            auth: { jwtSecret: "dml-role-e2e-jwt-secret-dml-role-e2e-jwt",
serviceKey: "dml-role-e2e-service-key-dml-role-e2e" },
            cronPersistence: false
        });
        await backend.shutdown(1_000).catch(() => undefined);
    } finally {
        await connection.pool.end().catch(() => undefined);
    }
}

async function bootError(url: string): Promise<Error> {
    try {
        await boot(url);
    } catch (err) {
        return err instanceof Error ? err : new Error(String(err));
    }
    throw new Error("the boot was expected to refuse, and it did not");
}

async function schemas(url: string): Promise<{ cora: boolean; corabase: boolean; owner: string }> {
    const [row] = await query(url, `SELECT to_regnamespace('cora') IS NOT NULL AS cora, to_regnamespace('rebase') IS NOT NULL AS rebase,
        (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'rebase') AS owner`);
    return { cora: row.cora === true,
corabase: row.corabase === true,
owner: String(row.owner) };
}

describe("a DML-only role meets a database still on the rebase schema (E2E)", () => {
    let container: PgContainer;
    let superuser: string;
    const quiet: Array<{ mockRestore(): void }> = [];

    beforeAll(async () => {
        container = await startPgContainer();
        superuser = container.connectionString;
        quiet.push(
            vi.spyOn(console, "log").mockImplementation(() => undefined),
            vi.spyOn(console, "info").mockImplementation(() => undefined),
            vi.spyOn(console, "debug").mockImplementation(() => undefined),
            vi.spyOn(console, "warn").mockImplementation(() => undefined)
        );
        await query(superuser, "CREATE ROLE app LOGIN PASSWORD 'pw' NOSUPERUSER NOCREATEROLE NOCREATEDB");
        await query(superuser, "CREATE ROLE owner LOGIN PASSWORD 'pw' NOSUPERUSER NOCREATEROLE NOCREATEDB");
        for (const database of ["shared", "bare", "owned"]) await query(superuser, `CREATE DATABASE ${database}`);
        // The repro: the schema is the superuser's, `app` may read `public` and nothing else.
        for (const database of ["shared", "bare"]) {
            const url = urlFor(container, database, "rebase", "rebase");
            await query(url, "CREATE SCHEMA rebase; CREATE TABLE rebase.api_keys(id int); GRANT USAGE ON SCHEMA public TO app;");
        }
        // `owner` owns the database and the schema, and never switched into `rebase_user`.
        await query(superuser, "ALTER DATABASE owned OWNER TO owner");
        await query(urlFor(container, "owned", "rebase", "rebase"),
            "CREATE SCHEMA rebase AUTHORIZATION owner; CREATE TABLE rebase.api_keys(id int); ALTER TABLE rebase.api_keys OWNER TO owner;");
    }, 180_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("refuses once, naming the owner and schema-rename, when a rebase_user exists that this connection never used", async () => {
        await query(superuser, "CREATE ROLE rebase_user NOLOGIN");
        try {
            const url = urlFor(container, "shared", "app", "pw");
            const err = await bootError(url);

            expect(err).toBeInstanceOf(LegacySchemaOwnerRequiredError);
            expect(err.message).toMatch(/still has the pre-0\.40 "rebase" schema/);
            expect(err.message).toMatch(/the schema belongs to "rebase"/);
            expect(err.message).toMatch(/cora db schema-rename --database-url/);
            expect(err.message).toMatch(/Nothing was changed/);
            // Not the story of a role this database never ran as.
            expect(err.message).not.toMatch(/requests run as/);
            expect(err.message).not.toMatch(/GRANT /);
            expect(await schemas(url)).toEqual({ cora: false,
corabase: true,
owner: "rebase" });
        } finally {
            await query(superuser, "DROP ROLE rebase_user");
        }
    }, 120_000);

    it("refuses the same way, not with a bare 'must be owner', when there is no rebase_user", async () => {
        const url = urlFor(container, "bare", "app", "pw");
        const err = await bootError(url);

        expect(err).toBeInstanceOf(LegacySchemaOwnerRequiredError);
        expect(err.message).not.toMatch(/must be owner of schema/);
        expect(err.message).toMatch(/cora db schema-rename --database-url/);
        expect(await schemas(url)).toEqual({ cora: false,
corabase: true,
owner: "rebase" });
    }, 120_000);

    it("has `cora db schema-rename` run as that role say the same, exit 1, and change nothing", async () => {
        const url = urlFor(container, "bare", "app", "pw");
        const printed: string[] = [];
        const errors = vi.spyOn(console, "error").mockImplementation((line: unknown) => { printed.push(String(line)); });
        const exitCode = process.exitCode;
        try {
            await schemaRenameCommand(["db", "schema-rename", "--database-url", url]);
            expect(process.exitCode).toBe(1);
        } finally {
            errors.mockRestore();
            process.exitCode = exitCode;
        }
        const text = printed.join("\n");
        expect(text).toMatch(/cannot move it to "cora": the schema belongs to "rebase"/);
        expect(text).toMatch(/cora db schema-rename --database-url/);
        expect(await schemas(url)).toEqual({ cora: false,
corabase: true,
owner: "rebase" });
    }, 120_000);

    it("moves a schema this connection owns without advice about a rebase_user it never switched into", async () => {
        await query(superuser, "CREATE ROLE rebase_user NOLOGIN");
        try {
            const url = urlFor(container, "owned", "owner", "pw");
            const pool = new pg.Pool({ connectionString: url,
max: 1 });
            try {
                await prepareCoraSchema(pool, { provision: true,
rls: { roles: ["cora_user"],
provisionRole: "auto" } });
            } finally {
                await pool.end();
            }
            const after = await schemas(url);
            expect(after.cora).toBe(true);
            expect(after.corabase).toBe(true); // the compatibility schema
        } finally {
            await query(superuser, "DROP ROLE rebase_user");
        }
    }, 120_000);
});
