/**
 * E2E: a database the 0.39 boot provisioned, met by this tree — the move from
 * the `rebase` schema and roles to `cora` (0.40) — and the way back.
 *
 * The starting point is `boot-baselines/v0.39.0`: recorded by
 * `tooling/scripts/record-boot-baseline.mts` from a detached worktree of the
 * 0.39.0 release commit, through that release's whole server boot, Cloud-shaped
 * — a non-superuser owner `app` without CREATEROLE, the framework roles created
 * ahead of it by a superuser — with rows, and with what a user writes by hand
 * against the old names: a string-bodied function, a hand-written policy and a
 * trigger on `rebase.set_updated_at()`.
 *
 * Three ways in:
 * - the roles are missing and `app` cannot create them: the boot refuses, and
 *   the database is exactly as it was (the previous release still boots);
 * - the control plane created the cora roles first (`coraRolesSetupSql`);
 * - `app` may create roles, and the boot makes them itself.
 *
 * Every assertion reads the catalogue or the data: a boot that limped through a
 * swallowed error proves nothing. Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import pg from "pg";
import { Hono } from "hono";
import { compileSchema } from "@corabase/common";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { createPostgresAdapter, createPostgresDatabaseConnection, openCorabase } from "../../src/index.js";
import { initializeCorabaseBackend, _resetCorabaseMock } from "../../../server/src/index.js";
import { coraRolesSetupSql } from "../../src/security/legacy-roles.js";
import { revertCoraSchema, revertTablesToCora, COMPAT_SCHEMA_MARKER } from "../../src/schema/legacy-schema.js";
import { prepareCoraSchema } from "../../src/schema/cora-schema-boot.js";
import { ensureAuthTablesExist } from "../../src/auth/ensure-tables.js";
import { drizzle } from "drizzle-orm/node-postgres";

const BASELINE = fileURLToPath(new URL("./boot-baselines/v0.39.0/", import.meta.url));
const ROLES_SQL = readFileSync(`${BASELINE}roles.sql`, "utf8");
const DATABASE_SQL = readFileSync(`${BASELINE}database.sql`, "utf8");
const { BASELINE_TABLES } = await import("../../../../tooling/scripts/boot-baseline-fixture.mts");

const ADA = "00000000-0000-4000-8000-00000000000a";

/** The policy names the 0.39 boot wrote, read from the recorded dump. */
const BASELINE_POLICIES = [...DATABASE_SQL.matchAll(/^CREATE POLICY "([^"]+)" ON "(\w+)"\."(\w+)"/gm)]
    .map(([, name, , table]) => `${table}.${name}`)
    .sort();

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

/** A fresh database restored from the 0.39 baseline. The roles are the cluster's and made once. */
async function restoreBaseline(container: PgContainer, database: string): Promise<void> {
    await psql(container, "rebase", `CREATE DATABASE ${database} OWNER app`);
    await psql(container, database, DATABASE_SQL);
}

/** The whole 0.40 server boot, as `app`, over the baseline project — declared, as it was, in `schema: "rebase"`. */
async function boot(url: string, tables: readonly unknown[] = BASELINE_TABLES): Promise<void> {
    _resetCorabaseMock?.();
    const connection = createPostgresDatabaseConnection(url);
    try {
        const backend = await initializeCorabaseBackend({
            app: new Hono(),
            server: createServer(),
            tables: tables as typeof BASELINE_TABLES,
            database: createPostgresAdapter({ connection: connection.db, connectionString: url }),
            auth: { jwtSecret: "upgrade-e2e-jwt-secret-upgrade-e2e-jwt", serviceKey: "upgrade-e2e-service-key-upgrade-e2e-key" },
            cronPersistence: false
        });
        await backend.shutdown(1_000).catch(() => undefined);
    } finally {
        await connection.pool.end().catch(() => undefined);
    }
}

/** What the database says about the two schemas. */
async function schemas(url: string): Promise<{ cora: boolean; legacy: boolean; compat: boolean }> {
    const [row] = await query(url, `SELECT to_regnamespace('cora') IS NOT NULL AS cora, to_regnamespace('rebase') IS NOT NULL AS legacy,
        COALESCE(obj_description(to_regnamespace('rebase'), 'pg_namespace'), '') LIKE '${COMPAT_SCHEMA_MARKER}%' AS compat`);
    return { cora: row.cora === true, legacy: row.legacy === true, compat: row.compat === true };
}

describe("a 0.39 database meets the 0.40 boot (E2E)", () => {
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
        await query(superuser, "CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER NOCREATEROLE NOCREATEDB");
        await psql(container, "rebase", ROLES_SQL);
        await restoreBaseline(container, "refused");
        await restoreBaseline(container, "tenant");
    }, 180_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("refuses before the rename when cora_user does not exist and app cannot create it, and changes nothing", async () => {
        const url = urlFor(container, "refused");
        await expect(boot(url)).rejects.toThrow(/cora_user[\s\S]*CREATE ROLE cora_user/);
        expect(await schemas(url)).toEqual({ cora: false, legacy: true, compat: false });
        const [stamp] = await query(url, "SELECT value FROM rebase.schema_meta WHERE key = 'auth_schema_version'");
        expect(stamp.value).toBe("2");
        const [users] = await query(url, "SELECT count(*)::int AS n FROM rebase.users");
        expect(users.n).toBe(3);
    }, 120_000);

    describe("once the control plane created the cora roles", () => {
        const url = () => urlFor(container, "tenant");

        beforeAll(async () => {
            await psql(container, "tenant", coraRolesSetupSql("app"));
            await boot(url());
        }, 180_000);

        it("renamed the schema, kept every row, and built the compatibility schema", async () => {
            expect(await schemas(url())).toEqual({ cora: true, legacy: true, compat: true });
            const [users] = await query(url(), "SELECT count(*)::int AS n FROM corabase.users");
            expect(users.n).toBe(3);
            const [token] = await query(url(), "SELECT count(*)::int AS n FROM corabase.refresh_tokens WHERE token_hash = 'baseline-token-hash'");
            expect(token.n).toBe(1);
            const views = await query(url(), "SELECT relname FROM pg_class WHERE relnamespace = 'rebase'::regnamespace AND relkind = 'v' ORDER BY 1");
            expect(views.map(v => v.relname)).toEqual(expect.arrayContaining(["users", "refresh_tokens", "schema_meta", "api_keys"]));
            const tables = await query(url(), "SELECT relname FROM pg_class WHERE relnamespace = 'rebase'::regnamespace AND relkind IN ('r', 'p')");
            expect(tables).toEqual([]);
        });

        it("stamps 4 where a 0.39 runtime reads it, and records cora_user, so that runtime refuses", async () => {
            // Through the compatibility view, as 0.39's `readAuthSchemaVersion("rebase")` reads it.
            const meta = await query(url(), "SELECT key, value FROM rebase.schema_meta WHERE key IN ('auth_schema_version', 'request_roles', 'legacy_request_roles') ORDER BY key");
            expect(Object.fromEntries(meta.map(r => [r.key, r.value]))).toEqual({
                auth_schema_version: "4",
                legacy_request_roles: "rebase_user",
                request_roles: "cora_user"
            });
        });

        it("renamed no policy, and every policy reads the cora helpers and roles", async () => {
            const live = await query(url(), `SELECT tablename, policyname, qual, with_check, roles::text[] AS roles FROM pg_policies
                WHERE schemaname IN ('public', 'corabase') ORDER BY tablename, policyname`);
            const names = live.map(p => `${p.tablename}.${p.policyname}`).sort();
            expect(names).toEqual(BASELINE_POLICIES);
            for (const p of live) {
                expect(`${p.qual ?? ""} ${p.with_check ?? ""}`).not.toMatch(/\brebase\./);
                expect(p.roles as string[]).not.toContain("rebase_admin");
            }
            const admin = live.find(p => p.policyname === "songs_default_admin_read");
            expect(admin?.roles).toEqual(["cora_admin"]);
            expect(String(admin?.qual)).toContain("cora.uid()");
        });

        it("keeps what the user wrote against the old names working", async () => {
            // A string-bodied function: Postgres recorded nothing, so it reaches the wrapper.
            const [mine] = await query(url(), "SELECT set_config('app.uid', $1, false), public.my_uid() AS uid", [ADA]);
            expect(mine.uid).toBe(ADA);
            // A hand-written policy: stored by OID, it now reads the cora helper.
            const [handwritten] = await query(url(), "SELECT qual FROM pg_policies WHERE policyname = 'notes_handwritten_admin'");
            expect(String(handwritten.qual)).toContain("cora.uid()");
            // A trigger on the old set_updated_at(): it followed the rename.
            const [trigger] = await query(url(), "SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgname = 'notes_touch'");
            expect(String(trigger.def)).toContain("cora.set_updated_at('updated_at')");
            await query(url(), "UPDATE public.notes SET body = body || '!' WHERE body = 'hello'");
            const [touched] = await query(url(), "SELECT updated_at IS NOT NULL AS touched FROM public.notes WHERE body = 'hello!'");
            expect(touched.touched).toBe(true);
            // And the old helpers, by their old names, through the wrappers.
            const [wrapped] = await query(url(), "SELECT set_config('app.uid', 'x', false), rebase.uid() AS uid, cora.uid() AS current");
            expect(wrapped).toMatchObject({ uid: "x", current: "x" });
        });

        it("serves a signed-in request as cora_user under the moved policies", async () => {
            const opened = await openCorabase({ databaseUrl: url(), tables: compileSchema(BASELINE_TABLES) });
            try {
                const ada = await opened.withAuth({ uid: ADA, roles: ["user"] });
                const rows = await ada.sql("SELECT title FROM public.songs ORDER BY title");
                expect(rows.map(r => r.title)).toEqual(["Ada one", "Ada two"]);
                const [who] = await ada.sql("SELECT current_user AS role");
                expect(who.role).toBe("cora_user");
            } finally {
                await opened.close();
            }
        });

        it("keeps a process of the previous release working: rebase_user, its admin role and the old table names", async () => {
            const client = new pg.Client({ connectionString: url() });
            await client.connect();
            try {
                await client.query("BEGIN");
                await client.query("SET LOCAL ROLE rebase_user");
                await client.query("SELECT set_config('app.uid', $1, true), set_config('app.user_roles', 'user', true)", [ADA]);
                const songs = await client.query("SELECT count(*)::int AS n FROM public.songs");
                expect(songs.rows[0].n).toBe(2);
                // `rebase.users` is a view now, security_invoker: the table's own policies decide.
                const self = await client.query("SELECT email FROM rebase.users");
                expect(self.rows.map(r => r.email)).toEqual(["ada@example.com"]);
                await client.query("ROLLBACK");

                await client.query("BEGIN");
                await client.query("SET LOCAL ROLE rebase_user_admin");
                await client.query("SELECT set_config('app.uid', 'root', true), set_config('app.user_roles', 'admin', true)");
                // The admin baseline is written TO cora_admin; rebase_admin inherits it through the bridge.
                const all = await client.query("SELECT count(*)::int AS n FROM public.songs");
                expect(all.rows[0].n).toBe(3);
                await client.query("ROLLBACK");
            } finally {
                await client.end();
            }
        });

        it("keeps the internal tables off both request roles", async () => {
            for (const role of ["cora_user", "rebase_user"]) {
                const [row] = await query(url(), `SELECT has_table_privilege('${role}', 'corabase.refresh_tokens', 'SELECT') AS t,
                    has_table_privilege('${role}', 'rebase.refresh_tokens', 'SELECT') AS v`);
                expect(row).toEqual({ t: false, v: false });
            }
        });

        it("boots again without changing anything", async () => {
            const before = await query(url(), `SELECT p.proname, obj_description(p.oid, 'pg_proc') AS note FROM pg_proc p
                WHERE p.pronamespace = 'rebase'::regnamespace ORDER BY 1, 2`);
            await boot(url());
            const after = await query(url(), `SELECT p.proname, obj_description(p.oid, 'pg_proc') AS note FROM pg_proc p
                WHERE p.pronamespace = 'rebase'::regnamespace ORDER BY 1, 2`);
            expect(after).toEqual(before);
            expect(await schemas(url())).toEqual({ cora: true, legacy: true, compat: true });
        }, 180_000);

        it("moves back to rebase for a rollback, in the shape 0.39 provisioned", async () => {
            const client = new pg.Client({ connectionString: url() });
            await client.connect();
            try {
                const run = async (text: string) => (await client.query(text)).rows;
                expect((await revertTablesToCora(run)).reverted).toBe(true);
                const result = await revertCoraSchema(run);
                expect(result.reverted).toBe(true);
            } finally {
                await client.end();
            }
            expect(await schemas(url())).toEqual({ cora: false, legacy: true, compat: false });
            const meta = await query(url(), "SELECT key, value FROM rebase.schema_meta WHERE key IN ('auth_schema_version', 'request_roles', 'legacy_request_roles') ORDER BY key");
            expect(Object.fromEntries(meta.map(r => [r.key, r.value]))).toEqual({ auth_schema_version: "2", request_roles: "rebase_user" });
            const [users] = await query(url(), "SELECT count(*)::int AS n FROM rebase.users");
            expect(users.n).toBe(3);
            const [helper] = await query(url(), "SELECT set_config('app.uid', 'y', false), rebase.uid() AS uid, public.my_uid() AS mine");
            expect(helper).toMatchObject({ uid: "y", mine: "y" });
            // rebase_user still holds what it held: the previous release can serve at once.
            const [grant] = await query(url(), "SELECT has_table_privilege('rebase_user', 'public.songs', 'SELECT') AS ok");
            expect(grant.ok).toBe(true);
        });

        it("moves forward again on the next 0.40 boot", async () => {
            await boot(url());
            expect(await schemas(url())).toEqual({ cora: true, legacy: true, compat: true });
            const [users] = await query(url(), "SELECT count(*)::int AS n FROM corabase.users");
            expect(users.n).toBe(3);
        }, 180_000);
    });
});

describe("a 0.39 database whose owner may create roles (E2E)", () => {
    let container: PgContainer;

    beforeAll(async () => {
        container = await startPgContainer();
        await query(container.connectionString, "CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER CREATEROLE NOCREATEDB");
        await psql(container, "rebase", ROLES_SQL);
        await restoreBaseline(container, "tenant");
    }, 180_000);

    afterAll(async () => {
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("creates the cora roles itself, moves the database, and serves as cora_user", async () => {
        const url = urlFor(container, "tenant");
        await boot(url);
        expect(await schemas(url)).toEqual({ cora: true, legacy: true, compat: true });
        const [roles] = await query(url, "SELECT ARRAY(SELECT rolname::text FROM pg_roles WHERE rolname LIKE 'cora\\_%' ORDER BY 1) AS names");
        expect(roles.names).toEqual(expect.arrayContaining(["cora_user", "cora_admin", "cora_user_admin"]));
        const opened = await openCorabase({ databaseUrl: url, tables: compileSchema(BASELINE_TABLES) });
        try {
            const ada = await opened.withAuth({ uid: ADA, roles: ["user"] });
            const rows = await ada.sql("SELECT count(*)::int AS n FROM public.songs");
            expect(rows[0].n).toBe(2);
        } finally {
            await opened.close();
        }
    }, 180_000);
});

/**
 * Raw rule SQL that names the old schema for something other than a helper —
 * Dadaki's shape: every table declared `schema: "rebase"`, and teams readable
 * through `rebase.team_members`.
 *
 * Only the four helpers used to be rewritten. On a database created by 0.40
 * the policy then named a relation that does not exist, so the table was not
 * served; on a moved one it bound to the compatibility view, so `cora db
 * schema-rename --revert` (and the release that drops the compatibility schema)
 * could not remove it. Every `rebase.<name>` is rewritten to `cora` now.
 */
const { defineTable: defineTableE2e, col: colE2e } = await import("../../../server/src/schema/index.js");
const TEAM_MEMBERS = defineTableE2e("team_members", {
    schema: "rebase",
    columns: {
        id: colE2e.serial().primaryKey(),
        team_id: colE2e.text().notNull(),
        user_id: colE2e.text().notNull()
    },
    rls: [{ name: "team_members_own_read", operation: "select", using: "user_id = rebase.uid()" }]
});
const TEAMS = defineTableE2e("teams", {
    schema: "rebase",
    columns: {
        id: colE2e.text().primaryKey(),
        name: colE2e.text().notNull()
    },
    rls: [{
        name: "teams_member_read",
        operation: "select",
        using: "EXISTS (SELECT 1 FROM rebase.team_members m WHERE m.team_id = {id} AND m.user_id = rebase.uid())"
    }]
});
const WITH_TEAMS = [...BASELINE_TABLES, TEAM_MEMBERS, TEAMS];

/** Policies that depend on anything in the `rebase` schema — a relation or a function. Must be none. */
async function policiesOnTheOldSchema(url: string): Promise<string[]> {
    const rows = await query(url, `
        SELECT DISTINCT pc.relname || '.' || p.polname AS policy
        FROM pg_depend d
        JOIN pg_policy p ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid
        JOIN pg_class pc ON pc.oid = p.polrelid
        LEFT JOIN pg_class rc ON d.refclassid = 'pg_class'::regclass AND rc.oid = d.refobjid
        LEFT JOIN pg_proc rp ON d.refclassid = 'pg_proc'::regclass AND rp.oid = d.refobjid
        JOIN pg_namespace n ON n.oid = COALESCE(rc.relnamespace, rp.pronamespace)
        WHERE n.nspname = 'rebase'
        ORDER BY 1`);
    return rows.map(r => String(r.policy));
}

/** Ada sees the team she belongs to, through the rule that reads team_members. */
async function adaSeesHerTeam(url: string): Promise<void> {
    await query(url.replace("app:app@", "rebase:rebase@"), `
        INSERT INTO corabase.teams (id, name) VALUES ('t-ada', 'Ada''s'), ('t-other', 'Other') ON CONFLICT DO NOTHING;
        INSERT INTO corabase.team_members (team_id, user_id) VALUES ('t-ada', '${ADA}')`);
    const opened = await openCorabase({ databaseUrl: url, tables: compileSchema(WITH_TEAMS as typeof BASELINE_TABLES) });
    try {
        const ada = await opened.withAuth({ uid: ADA, roles: ["user"] });
        const rows = await ada.sql("SELECT id FROM corabase.teams ORDER BY id");
        expect(rows.map(r => r.id)).toEqual(["t-ada"]);
    } finally {
        await opened.close();
    }
}

describe("raw rule SQL naming rebase.<table> (E2E)", () => {
    let container: PgContainer;

    beforeAll(async () => {
        container = await startPgContainer();
        await query(container.connectionString, "CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER CREATEROLE NOCREATEDB");
        await psql(container, "rebase", ROLES_SQL);
        await psql(container, "rebase", "CREATE DATABASE fresh OWNER app");
        await restoreBaseline(container, "moved");
    }, 180_000);

    afterAll(async () => {
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("on a database 0.40 creates, serves the table, its policy reaching cora", async () => {
        const url = urlFor(container, "fresh");
        await boot(url, WITH_TEAMS);
        const [policy] = await query(url, "SELECT pg_get_expr(polqual, polrelid) AS qual FROM pg_policy WHERE polname = 'teams_member_read'");
        expect(String(policy?.qual)).toContain("corabase.team_members");
        expect(await policiesOnTheOldSchema(url)).toEqual([]);
        await adaSeesHerTeam(url);
    }, 180_000);

    it("on a database 0.40 creates, runs application SQL that still says rebase. (owner and caller)", async () => {
        // Functions and crons commonly say `FROM rebase.users`: it reached the
        // compatibility view on a moved database and failed with 42P01 on a new one.
        const url = urlFor(container, "fresh");
        const opened = await openCorabase({ databaseUrl: url, tables: compileSchema(WITH_TEAMS as typeof BASELINE_TABLES) });
        try {
            const owner = await opened.sql("SELECT count(*)::int AS n FROM rebase.team_members");
            expect(owner[0].n).toBe(1);
            const ada = await opened.withAuth({ uid: ADA, roles: ["user"] });
            const caller = await ada.sql("SELECT t.id FROM rebase.teams t ORDER BY t.id");
            expect(caller.map(r => r.id)).toEqual(["t-ada"]);
        } finally {
            await opened.close();
        }
    }, 180_000);

    it("on a moved database, binds no policy to the compatibility schema, so --revert can run", async () => {
        const url = urlFor(container, "moved");
        await boot(url, WITH_TEAMS);
        expect(await schemas(url)).toEqual({ cora: true, legacy: true, compat: true });
        expect(await policiesOnTheOldSchema(url)).toEqual([]);
        await adaSeesHerTeam(url);

        const client = new pg.Client({ connectionString: url });
        await client.connect();
        try {
            const run = async (text: string) => (await client.query(text)).rows;
            expect((await revertTablesToCora(run)).reverted).toBe(true);
            const result = await revertCoraSchema(run);
            expect(result.reverted).toBe(true);
        } finally {
            await client.end();
        }
        expect(await schemas(url)).toEqual({ cora: false, legacy: true, compat: false });
    }, 180_000);
});

/**
 * A database a 0.11 or 0.12 runtime left: auth stamp 2, string columns still
 * VARCHAR(n). The move raises the stamp to 3 and leaves `rebase.users` as a view
 * over `corabase.users`; the auth provisioning lifted the views only for a stamp
 * below 3, so the VARCHAR → TEXT retype hit the view on every boot and every
 * auth migration after it was skipped — no MFA tables, no email fold, so a
 * mixed-case address could never sign in.
 */
describe("a stamp-2 database with VARCHAR columns, moved to cora (E2E)", () => {
    let container: PgContainer;

    beforeAll(async () => {
        container = await startPgContainer();
        await psql(container, "rebase", "CREATE DATABASE stamp2");
    }, 180_000);

    afterAll(async () => {
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("completes every auth migration on the first boot after the move", async () => {
        const url = urlFor(container, "stamp2", "rebase", "rebase");
        await query(url, `
            CREATE SCHEMA rebase;
            CREATE TABLE rebase.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email varchar(255) NOT NULL UNIQUE,
              display_name varchar(255), photo_url varchar(500), password_hash varchar(255), email_verified boolean DEFAULT false NOT NULL,
              email_verification_token varchar(255), roles text[] DEFAULT '{}' NOT NULL, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
            CREATE TABLE rebase.refresh_tokens (id text PRIMARY KEY DEFAULT gen_random_uuid()::text, uid uuid NOT NULL REFERENCES rebase.users(id) ON DELETE CASCADE,
              session_id text NOT NULL DEFAULT gen_random_uuid()::text, token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
              revoked boolean DEFAULT false NOT NULL, rotated_at timestamptz, session_started_at timestamptz DEFAULT now() NOT NULL,
              user_agent text, ip_address text, created_at timestamptz DEFAULT now());
            CREATE TABLE rebase.schema_meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL);
            INSERT INTO rebase.schema_meta VALUES ('auth_schema_version', '2', now());
            INSERT INTO rebase.users (email) VALUES ('Mixed@Example.com');`);

        const pool = new pg.Pool({ connectionString: url });
        try {
            await prepareCoraSchema(pool, { provision: true, rls: { roles: ["cora_user"], provisionRole: "auto" } });
            await ensureAuthTablesExist(drizzle(pool));
        } finally {
            await pool.end();
        }

        const types = await query(url, "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'corabase' AND table_name = 'users' AND column_name IN ('email', 'display_name') ORDER BY 1");
        expect(types.map(r => r.data_type)).toEqual(["text", "text"]);
        const [made] = await query(url, "SELECT to_regclass('corabase.mfa_factors') IS NOT NULL AS mfa, to_regclass('corabase.users_email_lower_key') IS NOT NULL AS fold");
        expect(made).toEqual({ mfa: true, fold: true });
        const [user] = await query(url, "SELECT email FROM corabase.users");
        expect(user.email).toBe("mixed@example.com");
        // And the compatibility view is back for processes of the previous release.
        const [view] = await query(url, "SELECT relkind FROM pg_class WHERE oid = 'rebase.users'::regclass");
        expect(view.relkind).toBe("v");
    }, 180_000);
});
