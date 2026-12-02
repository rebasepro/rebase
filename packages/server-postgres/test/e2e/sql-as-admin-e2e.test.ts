/**
 * E2E: `sqlAsAdmin` — one statement as the service identity, under row-level
 * security — against a real Postgres.
 *
 * A function that enforces its own rules over admin-only tables had two kinds
 * of SQL: the caller's (`getSql(c)`), which would need those tables opened to
 * the caller and with them the public data API, and the owner's
 * (`corabase.sql`), which can run DDL and read the auth schema. What must hold
 * for the third:
 *
 * - it reads and writes what the admin policies admit, as `{ uid: "service",
 *   roles: ["admin"] }`, on the request role;
 * - it cannot run DDL, read the auth schema, or change the session
 *   (`SQL_NOT_ALLOWED`), and it is read-only unless `{ write: true }`;
 * - a lone read and a lone write cost one round trip each, as the owner's do.
 *
 * Requires Docker.
 */
import { createServer } from "node:http";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import pg from "pg";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";

import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { createPostgresAdapter, createPostgresBootstrapper, createPostgresDatabaseConnection, openCorabase, type OpenedCorabase } from "../../src/index.js";
import { defineFunction, initializeCorabaseBackend, corabase as serverCorabase, _resetCorabaseMock } from "../../../server/src/index.js";
import type { HonoEnv } from "../../../server/src/api/types.js";
import { Hono } from "hono";
import { tablesFrom, tablesFromCollections } from "../helpers/tables.js";

/** The built-in user store, as 0.30 declared it (`defaultUsersCollection`, deleted with the legacy model). */
const defaultUsersCollection: LegacyCollectionConfig = {
    name: "Users",
    singularName: "User",
    slug: "users",
    auth: true,
    table: "users",
    schema: "rebase",
    securityRules: [
        { operation: "select",
roles: ["admin"] },
        { operations: ["insert", "update", "delete"],
roles: ["admin"] }
    ],
    properties: {
        id: {
            name: "ID",
            type: "string",
            isId: "uuid"
        },
        email: {
            name: "Email",
            type: "string",
            validation: { required: true,
unique: true }
        },
        displayName: {
            name: "Name",
            type: "string",
            columnName: "display_name",
            validation: { required: true }
        },
        photoURL: {
            name: "Photo URL",
            type: "string",
            columnName: "photo_url"
        },
        roles: {
            name: "Roles",
            type: "array",
            columnType: "text[]",
            of: {
                name: "Role",
                type: "string",
                enum: {
                    admin: "Admin",
                    editor: "Editor",
                    viewer: "Viewer"
                }
            }
        },
        passwordHash: {
            name: "Password Hash",
            type: "string",
            columnName: "password_hash",
            excludeFromApi: true
        },
        emailVerified: {
            name: "Email Verified",
            type: "boolean",
            columnName: "email_verified",
            defaultValue: false
        },
        emailVerificationToken: {
            name: "Email Verification Token",
            type: "string",
            columnName: "email_verification_token",
            excludeFromApi: true
        },
        emailVerificationSentAt: {
            name: "Email Verification Sent At",
            type: "date",
            columnName: "email_verification_sent_at"
        },
        metadata: {
            name: "Metadata",
            type: "map",
            keyValue: true,
            properties: {},
            defaultValue: {}
        },
        createdAt: {
            name: "Created At",
            type: "date",
            columnName: "created_at",
            autoValue: "on_create"
        },
        updatedAt: {
            name: "Updated At",
            type: "date",
            columnName: "updated_at",
            autoValue: "on_update"
        }
    }
};

const tickets: LegacyCollectionConfig = {
    name: "Tickets",
    slug: "tickets",
    table: "tickets",
    securityRules: [{ name: "admin_all", operations: ["select", "insert", "update", "delete"], roles: ["admin"] }],
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        device: { name: "Device", type: "string" },
        plays: { name: "Plays", type: "number" }
    }
};

// Every query a pooled client sends while a capture is open; a pipelined
// batch is one round trip (see data-plane-budget-e2e).
let trips: number | undefined;
const originalQuery = pg.Client.prototype.query;
const counted = function (this: pg.Client, ...args: Parameters<pg.Client["query"]>) {
    if (trips !== undefined) trips += 1;
    return Reflect.apply(originalQuery, this, args);
};
Object.defineProperty(pg.Client.prototype, "query", { value: counted, writable: true, configurable: true });

async function roundTrips(run: () => Promise<unknown>): Promise<number> {
    trips = 0;
    try {
        await run();
        return trips;
    } finally {
        trips = undefined;
    }
}

describe("sqlAsAdmin (E2E)", () => {
    let container: PgContainer;
    let corabase: OpenedCorabase;
    const quiet: Array<{ mockRestore(): void }> = [];

    beforeAll(async () => {
        container = await startPgContainer();
        quiet.push(vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "info").mockImplementation(() => undefined));
        const conn = createPostgresDatabaseConnection(container.connectionString);
        try {
            const bootstrapper = createPostgresBootstrapper({ connectionString: container.connectionString, connection: conn.db });
            const driverResult = await bootstrapper.initializeDriver({ tables: tablesFromCollections([tickets]).tables, realtime: { subscribe: false, provision: false } });
            await bootstrapper.ensureTableSchema!(tablesFromCollections([tickets]).tables, driverResult);
            await bootstrapper.ensureRlsRuntime!(driverResult);
            await bootstrapper.ensureTablePolicies!(tablesFromCollections([tickets]).tables, driverResult);
            await bootstrapper.finalizeSecurityPosture!(driverResult);
        } finally {
            await conn.pool.end();
        }
        corabase = await openCorabase({ databaseUrl: container.connectionString, tables: tablesFromCollections([tickets]).tables });
        await corabase.sql("INSERT INTO public.tickets (device, plays) VALUES ('d1', 1), ('d2', 2)");
    }, 180_000);

    afterAll(async () => {
        Object.defineProperty(pg.Client.prototype, "query", { value: originalQuery, writable: true, configurable: true });
        for (const spy of quiet) spy.mockRestore();
        await corabase?.close();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("reads what the admin policies admit, as the service identity on the request role", async () => {
        const [who] = await corabase.sqlAsAdmin("SELECT current_user AS role, cora.uid() AS uid, cora.roles() AS roles");
        expect(who.role).not.toBe((await corabase.sql("SELECT current_user AS role"))[0].role);
        expect(who).toMatchObject({ uid: "service", roles: "admin" });
        const rows = await corabase.sqlAsAdmin("SELECT device FROM public.tickets WHERE plays >= $1 ORDER BY device", { params: [1] });
        expect(rows).toEqual([{ device: "d1" }, { device: "d2" }]);
        // A signed-in user without the admin role sees none of it.
        const user = await corabase.withAuth({ uid: "u1", roles: [] });
        expect(await user.sql("SELECT device FROM public.tickets")).toEqual([]);
    });

    it("writes only with { write: true }", async () => {
        // 25006: cannot execute UPDATE in a read-only transaction.
        await expect(corabase.sqlAsAdmin("UPDATE public.tickets SET plays = plays + 1 WHERE device = $1", { params: ["d1"] }))
            .rejects.toMatchObject({ cause: { code: "25006" } });
        const updated = await corabase.sqlAsAdmin(
            "UPDATE public.tickets SET plays = plays + 1 WHERE device = $1 RETURNING plays::int AS plays", { params: ["d1"], write: true });
        expect(updated).toEqual([{ plays: 2 }]);
        expect(await corabase.sql("SELECT plays::int AS plays FROM public.tickets WHERE device = 'd1'")).toEqual([{ plays: 2 }]);
    });

    it("cannot run DDL or change the session", async () => {
        await expect(corabase.sqlAsAdmin("CREATE TABLE public.sneaky (id int)", { write: true })).rejects.toMatchObject({ code: "SQL_NOT_ALLOWED" });
        await expect(corabase.sqlAsAdmin("SET ROLE postgres")).rejects.toMatchObject({ code: "SQL_NOT_ALLOWED" });
        await expect(corabase.sqlAsAdmin("SELECT 1; SELECT 2")).rejects.toMatchObject({ code: "SQL_NOT_ALLOWED" });
    });

    it("costs the owner's round trips for a lone read and a lone write: one each", async () => {
        const read = "SELECT device, plays FROM public.tickets WHERE device = $1";
        const write = "UPDATE public.tickets SET plays = plays + 1 WHERE device = $1 RETURNING plays";
        // Warm the pool and the per-statement caches first.
        await corabase.sqlAsAdmin(read, { params: ["d2"] });
        await corabase.sqlAsAdmin(write, { params: ["d2"], write: true });
        await corabase.sql(read, { params: ["d2"] });

        const owner = { read: await roundTrips(() => corabase.sql(read, { params: ["d2"] })), write: await roundTrips(() => corabase.sql(write, { params: ["d2"] })) };
        const asAdmin = {
            read: await roundTrips(() => corabase.sqlAsAdmin(read, { params: ["d2"] })),
            write: await roundTrips(() => corabase.sqlAsAdmin(write, { params: ["d2"], write: true }))
        };
        expect(owner).toEqual({ read: 1, write: 1 });
        expect(asAdmin).toEqual(owner);
    });
});

describe("rebase.sqlAsAdmin in a function, on a backend with auth (E2E)", () => {
    let container: PgContainer;
    let connection: ReturnType<typeof createPostgresDatabaseConnection>;
    let backend: Awaited<ReturnType<typeof initializeCorabaseBackend>>;
    const app = new Hono<HonoEnv>();
    const SERVICE_KEY = "sql-as-admin-e2e-service-key-0123456789abcdef";

    beforeAll(async () => {
        container = await startPgContainer();
        connection = createPostgresDatabaseConnection(container.connectionString);
        const probe = defineFunction((fn) => {
            fn.get("/", async (c) => {
                const sql = c.req.query("sql") ?? "";
                try {
                    return c.json({ rows: await serverCorabase.sqlAsAdmin(sql) });
                } catch (error) {
                    const cause = (error as { cause?: { code?: string } }).cause;
                    return c.json({ code: (error as { code?: string }).code ?? cause?.code ?? "unknown" });
                }
            });
        });
        backend = await initializeCorabaseBackend({
            app,
            server: createServer(),
            ...tablesFrom([tickets]),
            database: createPostgresAdapter({ connection: connection.db, connectionString: container.connectionString }),
            auth: { jwtSecret: "sql-as-admin-e2e-secret-that-is-long-enough-0123", serviceKey: SERVICE_KEY },
            functions: { probe },
            cronPersistence: false
        });
        const repo = backend.auth?.authRepository as { createUser(data: { email: string; passwordHash: string }): Promise<unknown> } | undefined;
        if (!repo) throw new Error("the boot set up no auth repository");
        await repo.createUser({ email: "someone@sql-as-admin.test", passwordHash: "x" });
    }, 180_000);

    afterAll(async () => {
        await backend?.shutdown(1_000).catch(() => {});
        _resetCorabaseMock();
        await connection?.pool.end().catch(() => {});
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    const run = async (sql: string) => (await app.request(`/api/functions/probe?sql=${encodeURIComponent(sql)}`)).json();

    it("runs as the service identity, and no SQL reads a password hash from the auth store", async () => {
        expect(await run("SELECT cora.uid() AS uid, cora.roles() AS roles")).toEqual({ rows: [{ uid: "service", roles: "admin" }] });
        expect(await run("SELECT count(*)::int AS n FROM public.tickets")).toEqual({ rows: [{ n: 0 }] });
        // Built-in auth always has a users table: with none declared, the
        // server serves `corabase.users` as the auth table, under its admin-only
        // policies — the posture of a declared one (the next describe).
        const opened = await openCorabase({ databaseUrl: container.connectionString, tables: tablesFromCollections([tickets]).tables });
        const plain = await opened.withAuth({ uid: "00000000-0000-4000-8000-000000000001", roles: [] });
        const anon = await opened.withAuth({ uid: "anon", roles: ["anonymous"] });
        const seen = { plain: await plain.sql("SELECT email, password_hash FROM corabase.users"),
            anon: await anon.sql("SELECT email, password_hash FROM corabase.users") };
        await opened.close();
        // Anyone but an admin reads no row of it.
        expect(seen).toEqual({ plain: [], anon: [] });
        // The service identity is an admin, so it reads the rows — and never
        // the hash, which no SQL result carries.
        const asService = await run("SELECT email, password_hash FROM corabase.users") as { rows: Record<string, unknown>[] };
        expect(Array.isArray(asService.rows)).toBe(true);
        for (const row of asService.rows) expect(row).not.toHaveProperty("password_hash");
        expect(await run("RESET ROLE")).toEqual({ code: "SQL_NOT_ALLOWED" });
    });
});

describe("the users collection, registered, keeps its grant and its policies (E2E)", () => {
    let container: PgContainer;
    let connection: ReturnType<typeof createPostgresDatabaseConnection>;
    let backend: Awaited<ReturnType<typeof initializeCorabaseBackend>>;
    const app = new Hono<HonoEnv>();

    beforeAll(async () => {
        container = await startPgContainer();
        connection = createPostgresDatabaseConnection(container.connectionString);
        backend = await initializeCorabaseBackend({
            app,
            server: createServer(),
            ...tablesFrom([tickets, defaultUsersCollection]),
            database: createPostgresAdapter({ connection: connection.db, connectionString: container.connectionString }),
            auth: { jwtSecret: "sql-as-admin-e2e-secret-that-is-long-enough-0123", serviceKey: "sql-as-admin-e2e-service-key-0123456789abcdef" },
            cronPersistence: false
        });
        const repo = backend.auth?.authRepository as { createUser(data: { email: string; passwordHash: string }): Promise<unknown> } | undefined;
        if (!repo) throw new Error("the boot set up no auth repository");
        await repo.createUser({ email: "someone@sql-as-admin.test", passwordHash: "x" });
    }, 180_000);

    afterAll(async () => {
        await backend?.shutdown(1_000).catch(() => {});
        _resetCorabaseMock();
        await connection?.pool.end().catch(() => {});
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("leaves corabase.users granted under RLS: admins read it, others do not, and no hash comes out", async () => {
        const opened = await openCorabase({ databaseUrl: container.connectionString, tables: tablesFromCollections([tickets, defaultUsersCollection]).tables });
        try {
            const [table] = await opened.sql(
                "SELECT c.relrowsecurity AS rls, has_table_privilege('cora_user', c.oid, 'SELECT') AS granted FROM pg_class c WHERE c.oid = 'corabase.users'::regclass"
            );
            expect(table).toEqual({ rls: true, granted: true });
            const rows = await opened.sqlAsAdmin("SELECT * FROM corabase.users");
            expect(rows.map(row => row.email)).toEqual(["someone@sql-as-admin.test"]);
            expect(rows[0]).not.toHaveProperty("password_hash");
            const plain = await opened.withAuth({ uid: "00000000-0000-4000-8000-000000000001", roles: [] });
            expect(await plain.sql("SELECT email FROM corabase.users")).toEqual([]);
        } finally {
            await opened.close();
        }
    });
});
