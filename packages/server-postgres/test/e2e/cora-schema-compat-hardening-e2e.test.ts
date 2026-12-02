/**
 * E2E: the move from `rebase` to `cora` (0.40), the table move on to
 * `corabase` after it, and the compatibility names they keep, at the edges
 * the upgrade suite does not reach.
 *
 * - two processes moving the same database at once;
 * - a move run by a superuser (`cora db schema-rename --database-url <admin>`),
 *   then booted as the app role that owns the tables;
 * - an extension installed in `rebase`;
 * - a cora function whose parameter is renamed;
 * - a project whose users table lives in `public`;
 * - a migration that lifted the compatibility views and never put them back.
 *
 * Every assertion reads the catalogue. Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import pg from "pg";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import {
    liftCompatViews,
    moveLegacySchema,
    moveTablesToCorabase,
    revertCoraSchema,
    revertTablesToCora,
    syncCompatSchema
} from "../../src/schema/legacy-schema.js";
import type { RawSqlRunner } from "../../src/security/rls-enforcement.js";

const BASELINE = fileURLToPath(new URL("./boot-baselines/v0.39.0/", import.meta.url));
const ROLES_SQL = readFileSync(`${BASELINE}roles.sql`, "utf8");
const DATABASE_SQL = readFileSync(`${BASELINE}database.sql`, "utf8");

/** The key the move and the sync lock on. */
const LOCK = "hashtext('corabase_schema_rename')";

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

/** Both moves, as a provisioning boot runs them: `rebase` → `cora`, then the tables on to `corabase`. */
async function moveAll(run: RawSqlRunner): Promise<{ renamed: boolean; moved: boolean }> {
    const { renamed } = await moveLegacySchema(run);
    const { moved } = await moveTablesToCorabase(run);
    return { renamed, moved };
}

/** The smallest database 0.39 leaves: the stamp, and a users table. */
const MINIMAL_LEGACY = `
    CREATE SCHEMA rebase;
    CREATE TABLE rebase.schema_meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL);
    INSERT INTO rebase.schema_meta (key, value) VALUES ('auth_schema_version', '2');
    CREATE TABLE rebase.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL);
    CREATE TABLE rebase.refresh_tokens (id text PRIMARY KEY, uid uuid REFERENCES rebase.users(id));
    INSERT INTO rebase.users (email) VALUES ('ada@example.com');
`;

/**
 * Two callers queued behind a third that holds the lock, then let go
 * together: neither can read the database's state before the other has
 * started, which is the window a real race has.
 */
async function race<T>(url: string, work: (run: RawSqlRunner) => Promise<T>): Promise<PromiseSettledResult<T>[]> {
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    try {
        await holder.query(`SELECT pg_advisory_lock(${LOCK})`);
        const both = [onSession(url, work), onSession(url, work)];
        const deadline = Date.now() + 20_000;
        for (;;) {
            const { rows } = await holder.query(`SELECT count(*)::int AS n FROM pg_locks
                WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
            if (Number(rows[0]?.n) >= 2) break;
            if (Date.now() > deadline) throw new Error("the two callers never queued on the lock");
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await holder.query(`SELECT pg_advisory_unlock(${LOCK})`);
        return await Promise.allSettled(both);
    } finally {
        await holder.end();
    }
}

/** What was written through the logger's warn channel (console.warn) while `work` ran. */
async function warningsOf(work: () => Promise<unknown>): Promise<string[]> {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
        await work();
        return spy.mock.calls.map((call) => call.map(String).join(" "));
    } finally {
        spy.mockRestore();
    }
}

describe("the move to cora at its edges (E2E)", () => {
    let container: PgContainer;
    let superuser: string;
    const quiet: Array<{ mockRestore(): void }> = [];

    beforeAll(async () => {
        container = await startPgContainer();
        superuser = container.connectionString;
        quiet.push(
            vi.spyOn(console, "log").mockImplementation(() => undefined),
            vi.spyOn(console, "info").mockImplementation(() => undefined),
            vi.spyOn(console, "debug").mockImplementation(() => undefined)
        );
        await query(superuser, "CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER NOCREATEROLE NOCREATEDB");
        await psql(container, "rebase", ROLES_SQL);
    }, 180_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    async function legacyDatabase(name: string, extra = ""): Promise<string> {
        await psql(container, "rebase", `CREATE DATABASE ${name} OWNER app`);
        const url = urlFor(container, name);
        await query(url, MINIMAL_LEGACY + extra);
        return url;
    }

    it("two processes moving at once: both finish, exactly one renames", async () => {
        const url = await legacyDatabase("race_move");
        const results = await race(url, (run) => moveAll(run));
        const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => String(r.reason));
        expect(failures).toEqual([]);
        const renamed = results.map((r) => r.status === "fulfilled" && r.value.renamed);
        expect(renamed.filter(Boolean)).toHaveLength(1);
        const moved = results.map((r) => r.status === "fulfilled" && r.value.moved);
        expect(moved.filter(Boolean)).toHaveLength(1);
        const [users] = await query(url, "SELECT count(*)::int AS n FROM corabase.users");
        expect(users.n).toBe(1);
    }, 60_000);

    it("two processes reverting at once: both finish, exactly one reverts", async () => {
        const url = await legacyDatabase("race_revert");
        await onSession(url, (run) => moveAll(run));
        // One step at a time, as `cora db schema-rename --revert` takes them.
        for (const revert of [revertTablesToCora, revertCoraSchema]) {
            const results = await race(url, revert);
            const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => String(r.reason));
            expect(failures, revert.name).toEqual([]);
            const reverted = results.map((r) => r.status === "fulfilled" && r.value.reverted);
            expect(reverted.filter(Boolean), revert.name).toHaveLength(1);
        }
        const [users] = await query(url, "SELECT count(*)::int AS n FROM rebase.users");
        expect(users.n).toBe(1);
    }, 60_000);

    describe("moved by a superuser, then booted as the app role", () => {
        const url = () => urlFor(container, "admin_moved");

        beforeAll(async () => {
            await psql(container, "rebase", "CREATE DATABASE admin_moved OWNER app");
            await psql(container, "admin_moved", DATABASE_SQL);
            await onSession(urlFor(container, "admin_moved", "rebase", "rebase"), (run) => moveAll(run));
        }, 120_000);

        it("gives the compatibility schema and its objects to the owners of what they mirror", async () => {
            const [schema] = await query(url(), "SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = 'rebase'");
            expect(schema.owner).toBe("app");
            const strays = await query(url(), `
                SELECT c.relname AS name, c.relowner::regrole::text AS owner FROM pg_class c
                WHERE c.relnamespace = 'rebase'::regnamespace AND c.relowner <> 'app'::regrole
                UNION ALL
                SELECT p.proname, p.proowner::regrole::text FROM pg_proc p
                WHERE p.pronamespace = 'rebase'::regnamespace AND p.proowner <> 'app'::regrole`);
            expect(strays).toEqual([]);
        });

        it("syncs as the app role, without a warning, and the app reads through the views", async () => {
            const warnings = await warningsOf(() => onSession(url(), syncCompatSchema));
            expect(warnings).toEqual([]);
            const [users] = await query(url(), "SELECT count(*)::int AS n FROM rebase.users");
            expect(users.n).toBe(3);
            const [meta] = await query(url(), "SELECT value FROM rebase.schema_meta WHERE key = 'auth_schema_version'");
            expect(meta.value).toBe("4");
        });

        it("syncs as the app role over a compatibility schema it cannot touch: one warning naming it, no failure", async () => {
            // The shape an earlier 0.40 build left: everything the superuser's.
            await psql(container, "admin_moved", `
                ALTER SCHEMA rebase OWNER TO rebase;
                DO $$ DECLARE r record; BEGIN
                  FOR r IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'rebase'::regnamespace AND c.relkind = 'v' LOOP
                    EXECUTE format('ALTER VIEW rebase.%I OWNER TO rebase', r.relname);
                  END LOOP;
                END $$;
                DO $$ DECLARE r record; BEGIN
                  FOR r IN SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS grantee
                           FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
                           WHERE n.nspname = 'rebase' AND a.grantee <> n.nspowner LOOP
                    EXECUTE format('REVOKE ALL ON SCHEMA rebase FROM %s', r.grantee);
                  END LOOP;
                END $$;
                CREATE OR REPLACE FUNCTION cora.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{}'::jsonb $$;`);
            const warnings = await warningsOf(() => onSession(url(), syncCompatSchema));
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toMatch(/schema rebase/);
        });

        it("hands it over when a superuser syncs once, and the app role keeps it in step afterwards", async () => {
            await onSession(urlFor(container, "admin_moved", "rebase", "rebase"), syncCompatSchema);
            const [schema] = await query(url(), "SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = 'rebase'");
            expect(schema.owner).toBe("app");
            expect(await warningsOf(() => onSession(url(), syncCompatSchema))).toEqual([]);
            const [users] = await query(url(), "SELECT count(*)::int AS n FROM rebase.users");
            expect(users.n).toBe(3);
        });
    });

    it("leaves an extension's functions out of the compatibility schema", async () => {
        const url = await legacyDatabase("with_trgm", "CREATE EXTENSION pg_trgm SCHEMA rebase;");
        const warnings = await warningsOf(() => onSession(url, (run) => moveAll(run)));
        expect(warnings).toEqual([]);
        const [mirrored] = await query(url, `SELECT count(*)::int AS n FROM pg_proc
            WHERE pronamespace = 'rebase'::regnamespace AND proname IN ('similarity', 'gtrgm_in', 'show_trgm')`);
        expect(mirrored.n).toBe(0);
        const [kept] = await query(url, "SELECT count(*)::int AS n FROM pg_proc WHERE pronamespace = 'cora'::regnamespace AND proname = 'similarity'");
        expect(kept.n).toBe(1);
        // A second sync stays quiet too.
        expect(await warningsOf(() => onSession(url, syncCompatSchema))).toEqual([]);
    }, 60_000);

    it("follows a cora function whose parameter was renamed", async () => {
        const url = await legacyDatabase("renamed_param",
            "CREATE FUNCTION rebase.greet(p_name text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ''hi '' || p_name';");
        await onSession(url, (run) => moveAll(run));
        const [before] = await query(url, "SELECT pg_get_function_identity_arguments('rebase.greet'::regproc) AS args");
        expect(before.args).toBe("p_name text");
        await query(url, `DROP FUNCTION cora.greet(text);
            CREATE FUNCTION cora.greet(who text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ''hello '' || who';`);
        const warnings = await warningsOf(() => onSession(url, syncCompatSchema));
        expect(warnings).toEqual([]);
        const [after] = await query(url, "SELECT pg_get_function_identity_arguments('rebase.greet'::regproc) AS args, rebase.greet('ada') AS said");
        expect(after).toEqual({ args: "who text", said: "hello ada" });
    }, 60_000);

    it("raises the auth stamp when the users table lives in public", async () => {
        await psql(container, "rebase", "CREATE DATABASE users_public OWNER app");
        const url = urlFor(container, "users_public");
        await query(url, `
            CREATE SCHEMA rebase;
            CREATE TABLE rebase.schema_meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL);
            INSERT INTO rebase.schema_meta (key, value) VALUES ('auth_schema_version', '2');
            CREATE TABLE rebase.refresh_tokens (id text PRIMARY KEY);
            CREATE TABLE public.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL);`);
        await onSession(url, (run) => moveAll(run));
        const [stamp] = await query(url, "SELECT value FROM corabase.schema_meta WHERE key = 'auth_schema_version'");
        expect(stamp.value).toBe("4");
    }, 60_000);

    it("puts back compatibility views a migration lifted and never restored", async () => {
        const url = await legacyDatabase("lifted");
        await onSession(url, (run) => moveAll(run));
        // Both sets: `rebase.<table>` (the 0.40 move's) and `cora.<table>` (the table move's).
        const views = async () => {
            const rows = await query(url, `SELECT n.nspname AS schema, c.relname AS name FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname IN ('rebase', 'cora') AND c.relkind = 'v' ORDER BY 1, 2`);
            return rows.map((r) => `${String(r.schema)}.${String(r.name)}`);
        };
        expect(await views()).toEqual([
            "cora.refresh_tokens", "cora.schema_meta", "cora.users",
            "rebase.refresh_tokens", "rebase.schema_meta", "rebase.users"
        ]);
        // The migration crashed between the lift and the restore.
        await onSession(url, async (run) => {
            await liftCompatViews(run);
        });
        expect(await views()).toEqual(["cora.schema_meta", "rebase.schema_meta"]);
        // A table dropped since is not brought back as a view.
        await query(url, "DROP TABLE corabase.refresh_tokens");
        await onSession(url, syncCompatSchema);
        expect(await views()).toEqual(["cora.schema_meta", "cora.users", "rebase.schema_meta", "rebase.users"]);
        await onSession(url, syncCompatSchema);
        expect(await views()).toEqual(["cora.schema_meta", "cora.users", "rebase.schema_meta", "rebase.users"]);
        for (const schema of ["rebase", "cora"]) {
            const [users] = await query(url, `SELECT count(*)::int AS n FROM ${schema}.users`);
            expect(users.n, schema).toBe(1);
        }
    }, 60_000);
});
