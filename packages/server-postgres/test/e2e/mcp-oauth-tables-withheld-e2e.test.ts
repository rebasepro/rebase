/**
 * E2E: the OAuth server's tables in front of `/mcp` — client secrets, live
 * authorization codes, refresh tokens, consents, pending confirmations — stay
 * out of the request role's reach on every boot, MCP on or off.
 *
 * The MCP store revokes them when it creates them, on a boot with MCP on. A
 * later boot with MCP off ran the schema-wide grant pass, which handed
 * `cora_user` read and write on all five, with RLS off, and `rls-check` then
 * reported five critical findings. Every assertion reads the catalogue.
 *
 * Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer } from "node:http";
import pg from "pg";
import { Hono } from "hono";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { createPostgresAdapter, createPostgresDatabaseConnection } from "../../src/index.js";
import { initializeCorabaseBackend, _resetCorabaseMock } from "../../../server/src/index.js";
import { scan } from "../../../rls-check/src/index.js";

const OAUTH_TABLES = ["oauth_clients", "oauth_authorization_codes", "oauth_refresh_tokens", "oauth_consents", "mcp_confirmations"];

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return (await client.query(text)).rows;
    } finally {
        await client.end();
    }
}

async function boot(url: string, mcp: boolean): Promise<void> {
    _resetCorabaseMock?.();
    // The surface mounts only with a public origin to name in its documents.
    vi.stubEnv("CORABASE_PUBLIC_URL", mcp ? "https://mcp-e2e.example.com" : "");
    const connection = createPostgresDatabaseConnection(url);
    try {
        const backend = await initializeCorabaseBackend({
            app: new Hono(),
            server: createServer(),
            tables: [],
            database: createPostgresAdapter({ connection: connection.db,
connectionString: url }),
            auth: { jwtSecret: "mcp-oauth-e2e-jwt-secret-mcp-oauth-e2e",
serviceKey: "mcp-oauth-e2e-service-key-mcp-oauth-e2e" },
            surfaces: { mcp },
            cronPersistence: false
        });
        await backend.shutdown(1_000).catch(() => undefined);
    } finally {
        await connection.pool.end().catch(() => undefined);
        vi.unstubAllEnvs();
    }
}

/** Each OAuth table that exists, with whatever `cora_user` may do to it. */
async function requestRoleAccess(url: string): Promise<Record<string, string[]>> {
    const rows = await query(url, `
        SELECT c.relname AS name,
               ARRAY(SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
                     WHERE has_table_privilege('cora_user', c.oid, p)) AS privileges
        FROM pg_class c
        WHERE c.relnamespace = 'corabase'::regnamespace AND c.relname = ANY(ARRAY[${OAUTH_TABLES.map((t) => `'${t}'`).join(", ")}])
        ORDER BY 1
    `);
    return Object.fromEntries(rows.map((row) => [String(row.name), row.privileges as string[]]));
}

describe("the MCP OAuth tables, MCP on then off (E2E)", () => {
    let container: PgContainer;
    let url: string;
    const quiet: Array<{ mockRestore(): void }> = [];

    beforeAll(async () => {
        container = await startPgContainer();
        url = container.connectionString;
        quiet.push(
            vi.spyOn(console, "log").mockImplementation(() => undefined),
            vi.spyOn(console, "info").mockImplementation(() => undefined),
            vi.spyOn(console, "debug").mockImplementation(() => undefined),
            vi.spyOn(console, "warn").mockImplementation(() => undefined)
        );
    }, 120_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("creates them withheld with MCP on", async () => {
        await boot(url, true);
        const access = await requestRoleAccess(url);
        expect(Object.keys(access).sort()).toEqual([...OAUTH_TABLES].sort());
        for (const table of OAUTH_TABLES) expect({ table,
privileges: access[table] }).toEqual({ table,
privileges: [] });
    }, 120_000);

    it("keeps them withheld on a boot with MCP off", async () => {
        await boot(url, false);
        const access = await requestRoleAccess(url);
        expect(Object.keys(access).sort()).toEqual([...OAUTH_TABLES].sort());
        for (const table of OAUTH_TABLES) expect({ table,
privileges: access[table] }).toEqual({ table,
privileges: [] });
    }, 120_000);

    it("takes back a grant someone made by hand, on the next boot with MCP off", async () => {
        await query(url, `GRANT SELECT, INSERT, UPDATE, DELETE ON ${OAUTH_TABLES.map((t) => `corabase.${t}`).join(", ")} TO cora_user`);
        await boot(url, false);
        const access = await requestRoleAccess(url);
        for (const table of OAUTH_TABLES) expect({ table,
privileges: access[table] }).toEqual({ table,
privileges: [] });
    }, 120_000);

    it("leaves rls-check nothing to report on them", async () => {
        const result = await scan({ connectionString: url,
schemas: ["corabase"] });
        const onOauth = result.findings.filter((f) => OAUTH_TABLES.some((table) => JSON.stringify(f.target).includes(table)));
        expect(onOauth.map((f) => `${f.id}: ${f.title}`)).toEqual([]);
    }, 120_000);
});
