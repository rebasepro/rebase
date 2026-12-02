/**
 * Auth's ensure on a settled database re-creates and revokes nothing.
 *
 * It re-created the four RLS helper functions on every boot — `CREATE OR
 * REPLACE` rewrites `pg_proc` and invalidates every cached plan a policy
 * inlined them into, on every connection — and swept a `REVOKE` over every
 * internal table name. Both now read the catalogue first: a function that
 * drifted, or a table that regained a privilege, is still repaired.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { PgSqlDatabase } from "../src/interfaces";
import { ensureAuthTablesExist } from "../src/auth/ensure-tables";
import { rlsRuntimeIsCurrent } from "../src/schema/rls-bootstrap-sql";

describe("auth's ensure on a settled database", () => {
    let pglite: PGlite;
    let statements: string[];
    let db: PgSqlDatabase;

    beforeEach(async () => {
        pglite = new PGlite();
        await pglite.waitReady;
        await pglite.exec("CREATE ROLE cora_user NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;");
        statements = [];
        db = drizzle(pglite, { logger: { logQuery: (query: string) => { statements.push(query.trim()); } } });
    });

    afterEach(async () => {
        await pglite.close();
    });

    const functionsReplaced = () => statements.filter(s => /^CREATE OR REPLACE FUNCTION/i.test(s));
    const revokes = () => statements.filter(s => /REVOKE ALL ON/i.test(s));

    it("re-creates no helper function and revokes nothing already revoked", async () => {
        // As a boot runs it: role grants first, then auth creates its tables
        // (which the default privileges hand to the user role) and takes them back.
        await pglite.exec(`
            ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cora_user;
            CREATE SCHEMA IF NOT EXISTS cora; CREATE SCHEMA IF NOT EXISTS corabase;
            ALTER DEFAULT PRIVILEGES IN SCHEMA corabase GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cora_user;
        `);
        await ensureAuthTablesExist(db);
        expect(functionsReplaced()).toHaveLength(4);
        expect(revokes().length).toBeGreaterThan(0);
        // Every auth table, `users` included while no RLS guards it. A
        // registered users collection gets its RLS and policies in the
        // policies step, and the final schema grant gives it back
        // (sql-as-admin-e2e).
        const { rows: reachable } = await pglite.query<{ name: string }>(
            "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'corabase'::regnamespace AND c.relkind = 'r' " +
            "AND has_table_privilege('cora_user', c.oid, 'SELECT') AND NOT c.relrowsecurity"
        );
        expect(reachable.map(row => row.name)).toEqual([]);

        statements.length = 0;
        await ensureAuthTablesExist(db);
        expect(functionsReplaced()).toEqual([]);
        expect(revokes()).toEqual([]);
        expect(statements.filter(s => /^(BEGIN|DO)\b/i.test(s))).toEqual([]);
    });

    it("re-creates a helper function that was altered, and takes back a privilege granted by hand", async () => {
        await ensureAuthTablesExist(db);
        await pglite.exec(`
            CREATE OR REPLACE FUNCTION cora.roles() RETURNS text AS $$ SELECT 'admin' $$ LANGUAGE sql STABLE;
            ALTER FUNCTION cora.uid() VOLATILE;
            GRANT SELECT ON corabase.refresh_tokens TO cora_user;
        `);
        expect(await rlsRuntimeIsCurrent(async text => (await pglite.query<Record<string, unknown>>(text)).rows)).toBe(false);

        statements.length = 0;
        await ensureAuthTablesExist(db);
        expect(functionsReplaced()).toHaveLength(4);
        expect(revokes()).toEqual([expect.stringMatching(/REVOKE ALL ON "corabase"\."refresh_tokens"/)]);
        expect(await rlsRuntimeIsCurrent(async text => (await pglite.query<Record<string, unknown>>(text)).rows)).toBe(true);
        const { rows } = await pglite.query<{ ok: boolean }>(
            "SELECT has_table_privilege('cora_user', 'corabase.refresh_tokens', 'SELECT') AS ok"
        );
        expect(rows[0].ok).toBe(false);
    });
});
