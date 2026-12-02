/**
 * The 0.40 request-role move (`rebase_user` → `cora_user`) on a database that
 * holds objects another role owns, the guard that keeps `cora` from being
 * created beside a schema that still has to move, and the setup SQL printed
 * for an administrator on PostgreSQL 15. On a real Postgres (PGlite), as a
 * connection that is neither a superuser nor the owner of everything.
 */
import { PGlite } from "@electric-sql/pglite";
import { logger } from "@corabase/server";
import { coraRolesSetupSql, moveLegacyDefaultRequestRole } from "../src/security/legacy-roles";
import { planRequestRoleMigration } from "../src/security/request-role-migration";
import { readRecordedRequestRoles, recordRequestRoles } from "../src/security/rls-enforcement";
import { COMPAT_SCHEMA_MARKER } from "../src/schema/legacy-schema";

const run = (pg: PGlite) => async (text: string) => (await pg.query<Record<string, unknown>>(text)).rows;

/**
 * `app` connects and owns `public.posts`; `other` owns `reporting.daily` and
 * `public.ledger` and gave `rebase_user` a share of them; `rebase_user` is what
 * the previous release ran requests as.
 */
async function sharedDatabase(): Promise<PGlite> {
    const pg = new PGlite();
    await pg.waitReady;
    await pg.exec(`
        CREATE ROLE app NOLOGIN CREATEROLE;
        CREATE ROLE other NOLOGIN;
        CREATE ROLE rebase_user NOLOGIN NOINHERIT;
        CREATE ROLE reporting_reader NOLOGIN;
        GRANT rebase_user TO app;
        ALTER SCHEMA public OWNER TO app;
        DO $$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO app', current_database()); END $$;
        CREATE SCHEMA reporting AUTHORIZATION other;
        GRANT USAGE ON SCHEMA reporting TO rebase_user;
        GRANT reporting_reader TO rebase_user;
        SET ROLE other;
        CREATE TABLE reporting.daily (day date, total int);
        GRANT SELECT ON reporting.daily TO rebase_user;
        GRANT SELECT (day) ON reporting.daily TO rebase_user;
        CREATE FUNCTION reporting.today() RETURNS date LANGUAGE sql AS 'SELECT current_date';
        REVOKE ALL ON FUNCTION reporting.today() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION reporting.today() TO rebase_user;
        RESET ROLE;
        CREATE TABLE public.ledger (id int);
        ALTER TABLE public.ledger OWNER TO other;
        SET ROLE other;
        ALTER TABLE public.ledger ENABLE ROW LEVEL SECURITY;
        CREATE POLICY ledger_read ON public.ledger FOR SELECT TO rebase_user USING (true);
        GRANT SELECT ON public.ledger TO rebase_user;
        RESET ROLE;
        SET ROLE app;
        CREATE TABLE public.posts (id serial PRIMARY KEY, title text);
        ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;
        CREATE POLICY posts_read ON public.posts FOR SELECT TO rebase_user USING (true);
        GRANT SELECT, INSERT ON public.posts TO rebase_user;
    `);
    return pg;
}

describe("the 0.40 request-role move over objects another role owns", () => {
    let warnings: string[];

    beforeEach(() => {
        warnings = [];
        jest.spyOn(logger, "warn").mockImplementation((message: unknown) => { warnings.push(String(message)); });
        jest.spyOn(logger, "info").mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it("plans only what this connection may grant, and returns the rest for the owner", async () => {
        const pg = await sharedDatabase();
        try {
            const plan = await planRequestRoleMigration(run(pg), ["rebase_user"], ["cora_user"], { keepOldInPolicies: true });
            const planned = plan.statements.join("\n");
            expect(planned).toContain("GRANT SELECT ON TABLE \"public\".\"posts\" TO \"cora_user\"");
            expect(planned).toContain("ALTER POLICY \"posts_read\" ON \"public\".\"posts\" TO \"rebase_user\", \"cora_user\"");
            expect(planned).not.toMatch(/reporting|ledger/);
            const skipped = plan.skipped.map((s) => `${s.owner}: ${s.statement}`);
            expect(skipped).toEqual(expect.arrayContaining([
                "other: GRANT SELECT ON TABLE \"reporting\".\"daily\" TO \"cora_user\"",
                "other: GRANT SELECT (\"day\") ON TABLE \"reporting\".\"daily\" TO \"cora_user\"",
                "other: GRANT USAGE ON SCHEMA \"reporting\" TO \"cora_user\"",
                "other: GRANT EXECUTE ON FUNCTION reporting.today() TO \"cora_user\"",
                "other: GRANT SELECT ON TABLE \"public\".\"ledger\" TO \"cora_user\"",
                "other: ALTER POLICY \"ledger_read\" ON \"public\".\"ledger\" TO \"rebase_user\", \"cora_user\""
            ]));
            // A membership app holds no ADMIN OPTION on is the superuser's to grant.
            expect(plan.skipped.map((s) => s.statement)).toContain("GRANT \"reporting_reader\" TO \"cora_user\"");
            // What was not copied is not offered back as a revoke either.
            expect(plan.revokeOld.join("\n")).not.toMatch(/reporting|ledger/);
        } finally {
            await pg.close();
        }
    });

    it("completes the move, records cora_user, and names each grant the owner must run", async () => {
        const pg = await sharedDatabase();
        try {
            const moved = await moveLegacyDefaultRequestRole(run(pg), ["public"], { roles: ["cora_user"], provisionRole: "auto" });
            expect(moved).toBe(true);
            expect(await readRecordedRequestRoles(run(pg))).toEqual(["cora_user"]);
            const { rows } = await pg.query<{ ok: boolean }>("SELECT has_table_privilege('cora_user', 'public.posts', 'SELECT, INSERT') AS ok");
            expect(rows[0].ok).toBe(true);
            const warned = warnings.join("\n");
            expect(warned).toContain("\"reporting\".\"daily\" (owner \"other\"): GRANT SELECT ON TABLE \"reporting\".\"daily\" TO \"cora_user\";");
            expect(warned).toContain("(owner \"other\"): ALTER POLICY \"ledger_read\" ON \"public\".\"ledger\" TO \"rebase_user\", \"cora_user\";");
        } finally {
            await pg.close();
        }
    });
});

describe("recordRequestRoles on a database still on the rebase schema", () => {
    it("refuses to create corabase beside it, and creates nothing", async () => {
        const pg = new PGlite();
        await pg.waitReady;
        try {
            await pg.exec(`
                CREATE SCHEMA rebase;
                CREATE TABLE rebase.schema_meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL);
            `);
            await expect(recordRequestRoles(run(pg), ["acme_user"])).rejects.toThrow(/still keeps Corabase's tables in the "rebase" or "cora" schema/);
            const { rows } = await pg.query<{ cora: boolean; corabase: boolean }>(
                "SELECT to_regnamespace('cora') IS NOT NULL AS cora, to_regnamespace('corabase') IS NOT NULL AS corabase"
            );
            expect(rows[0]).toEqual({ cora: false, corabase: false });
        } finally {
            await pg.close();
        }
    });

    it("refuses to create corabase beside the tables 0.40 and 0.41 keep in cora, and creates nothing", async () => {
        const pg = new PGlite();
        await pg.waitReady;
        try {
            await pg.exec(`
                CREATE SCHEMA cora;
                CREATE TABLE cora.schema_meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL);
            `);
            await expect(recordRequestRoles(run(pg), ["acme_user"])).rejects.toThrow(/still keeps Corabase's tables in the "rebase" or "cora" schema/);
            const { rows } = await pg.query<{ present: boolean }>("SELECT to_regnamespace('corabase') IS NOT NULL AS present");
            expect(rows[0].present).toBe(false);
        } finally {
            await pg.close();
        }
    });

    it("records beside the compatibility schema a moved database keeps", async () => {
        const pg = new PGlite();
        await pg.waitReady;
        try {
            await pg.exec(`CREATE SCHEMA rebase; COMMENT ON SCHEMA rebase IS '${COMPAT_SCHEMA_MARKER} views over cora'`);
            await recordRequestRoles(run(pg), ["acme_user"]);
            expect(await readRecordedRequestRoles(run(pg))).toEqual(["acme_user"]);
        } finally {
            await pg.close();
        }
    });
});

describe("coraRolesSetupSql", () => {
    it("prints the per-grant options from PostgreSQL 16", () => {
        const sql = coraRolesSetupSql("app", 160004);
        expect(sql).toContain("GRANT cora_user TO \"app\" WITH SET TRUE, INHERIT FALSE;");
        expect(sql).toContain("GRANT cora_admin TO cora_user_admin WITH INHERIT TRUE, SET FALSE;");
        expect(sql).not.toContain("ALTER ROLE");
    });

    it("prints plain grants before 16, the INHERIT attribute where a role must inherit, and no bridges", () => {
        const sql = coraRolesSetupSql("app", 150008);
        expect(sql).not.toMatch(/WITH (SET|INHERIT)/);
        expect(sql).toContain("GRANT cora_user TO \"app\";");
        expect(sql).toContain("ALTER ROLE cora_user_admin INHERIT;");
        expect(sql).toContain("GRANT cora_admin TO cora_user_admin;");
        expect(sql).not.toContain("rebase_admin");
    });
});
