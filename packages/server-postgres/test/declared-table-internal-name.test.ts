/**
 * A table the project declares is never withheld because it shares a name
 * with one of Corabase's own.
 *
 * The grant tier keeps the request role off every RLS-off table whose bare
 * name is in `CORABASE_INTERNAL_TABLES` (`jobs`, `branches`, `api_keys`, …), in
 * every schema it grants on. Its only guard was `relrowsecurity`, on the
 * premise that every declared table has RLS on. Since `rls: "unmanaged"` and
 * `rlsRequired: false` a declared table is served with RLS off by design, so a
 * job board's `public.jobs` lost `cora_user`'s privileges on every
 * provisioning boot and every request to it answered 42501 — and a manual
 * GRANT was taken back by the next boot.
 *
 * Real Postgres semantics on PGlite: the grant tier as the boot runs it, with
 * the served tables the boot passes.
 */
import { PGlite } from "@electric-sql/pglite";
import { ensureAppRole, ensureAppRoleGrants, findExposedInternalTables, type ManagedTable } from "../src/security/rls-enforcement";

describe("a declared table named like one of Corabase's own", () => {
    let pg: PGlite;
    const run = async (text: string) => (await pg.query<Record<string, unknown>>(text)).rows;
    const canSelect = async (qualified: string): Promise<boolean> =>
        (await pg.query<{ ok: boolean }>(`SELECT has_table_privilege('cora_user', '${qualified}', 'SELECT') AS ok`)).rows[0].ok;

    /** `public.jobs` is the project's (RLS off: `rls: "unmanaged"`); `corabase.jobs` is Corabase's queue. */
    const declared: ManagedTable[] = [{ schema: "public", table: "jobs" }, { schema: "public", table: "notes" }];

    beforeEach(async () => {
        pg = new PGlite();
        await pg.waitReady;
        await pg.exec(`
            CREATE ROLE cora_user NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
            CREATE SCHEMA cora; CREATE SCHEMA IF NOT EXISTS corabase;
            CREATE TABLE public.jobs (id serial PRIMARY KEY, title text);
            CREATE TABLE public.notes (id serial PRIMARY KEY, body text);
            CREATE TABLE public.branches (id serial PRIMARY KEY, name text);
            CREATE TABLE corabase.jobs (id serial PRIMARY KEY, payload jsonb);
        `);
    });

    afterEach(async () => {
        await pg.close();
    });

    it("is granted by the boot's grant tier, and stays granted on the next boot", async () => {
        await ensureAppRole(run, ["public", "corabase"], { managedTables: declared });
        expect(await canSelect("public.jobs")).toBe(true);
        expect(await canSelect("public.notes")).toBe(true);

        await ensureAppRoleGrants(run, ["public", "corabase"], { managedTables: declared });
        expect(await canSelect("public.jobs")).toBe(true);
    });

    it("keeps a grant the operator made", async () => {
        await pg.exec("GRANT SELECT, INSERT, UPDATE, DELETE ON public.jobs TO cora_user");
        await ensureAppRoleGrants(run, ["public", "corabase"], { declaredTables: declared });
        expect(await canSelect("public.jobs")).toBe(true);
    });

    it("still withholds Corabase's own table of that name, and an undeclared one", async () => {
        await pg.exec("GRANT SELECT ON corabase.jobs, public.branches TO cora_user");
        // Even were `corabase.jobs` named as served: Corabase's schema is Corabase's.
        await ensureAppRoleGrants(run, ["public", "corabase"], {
            declaredTables: [...declared, { schema: "rebase", table: "jobs" }]
        });
        expect(await canSelect("corabase.jobs")).toBe(false);
        expect(await canSelect("public.branches")).toBe(false);
        expect(await canSelect("public.jobs")).toBe(true);
    });

    it("is never revoked when the declared tables are unknown (a pulled copy before its schema loads)", async () => {
        await pg.exec("GRANT SELECT ON public.jobs, corabase.jobs TO cora_user");
        await ensureAppRole(run, ["public", "corabase"], { declaredTablesUnknown: true });
        // Maybe the project's: left as the restore found it rather than taken away.
        expect(await canSelect("public.jobs")).toBe(true);
        // Corabase's own schema is Corabase's, known or not.
        expect(await canSelect("corabase.jobs")).toBe(false);
    });

    it("is not reported as an exposed framework table", async () => {
        await pg.exec("GRANT SELECT ON public.jobs, corabase.jobs TO cora_user");
        expect(await findExposedInternalTables(run, ["public", "corabase"], "cora_user", declared)).toEqual(["corabase.jobs"]);
    });
});
