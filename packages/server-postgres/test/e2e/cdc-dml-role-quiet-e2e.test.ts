/**
 * E2E: a DML-only role booting against a database moved to `cora`, with
 * change capture switched off, and no capture trigger or function anywhere.
 *
 * It logged "[CDC] … the change-capture triggers an earlier boot attached
 * could not be removed" all the same: the probe for something to remove
 * failed for a role that may not change the schema, and the failure was
 * reported as a failed removal. There was nothing to remove, so nothing may
 * be said. A database that does carry the triggers, booted by the same role,
 * still gets the warning.
 *
 * Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer } from "node:http";
import pg from "pg";
import { Hono } from "hono";
import { logger } from "@corabase/server";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { createPostgresAdapter, createPostgresDatabaseConnection } from "../../src/index.js";
import { initializeCorabaseBackend, _resetCorabaseMock } from "../../../server/src/index.js";
import { buildCdcFunctionSql, settleInstalledCapture } from "../../src/services/cdc/trigger-cdc.js";

function urlAs(container: PgContainer, user: string, password: string): string {
    const url = new URL(container.connectionString);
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

/** The whole boot as `url`'s role, with capture off; the CDC lines it logged. */
async function bootCdcLines(url: string): Promise<string[]> {
    _resetCorabaseMock?.();
    const lines: string[] = [];
    const record = (message: unknown) => { if (typeof message === "string" && /\[CDC\]/i.test(message)) lines.push(message); };
    const spies = [
        vi.spyOn(logger, "warn").mockImplementation(record),
        vi.spyOn(logger, "info").mockImplementation(record),
        vi.spyOn(logger, "error").mockImplementation(record)
    ];
    const connection = createPostgresDatabaseConnection(url);
    try {
        const backend = await initializeCorabaseBackend({
            app: new Hono(),
            server: createServer(),
            tables: [],
            database: createPostgresAdapter({ connection: connection.db,
connectionString: url,
realtime: { cdc: "off" } }),
            auth: { jwtSecret: "cdc-quiet-e2e-jwt-secret-cdc-quiet-e2e-jwt",
serviceKey: "cdc-quiet-e2e-service-key-cdc-quiet-e2e" },
            cronPersistence: false
        });
        await backend.shutdown(1_000).catch(() => undefined);
    } finally {
        await connection.pool.end().catch(() => undefined);
        for (const spy of spies) spy.mockRestore();
    }
    return lines;
}

describe("a DML-only role, capture off, on a moved database (E2E)", () => {
    let container: PgContainer;
    let owner: string;
    let app: string;
    const quiet: Array<{ mockRestore(): void }> = [];

    beforeAll(async () => {
        container = await startPgContainer();
        owner = container.connectionString;
        quiet.push(
            vi.spyOn(console, "log").mockImplementation(() => undefined),
            vi.spyOn(console, "info").mockImplementation(() => undefined),
            vi.spyOn(console, "debug").mockImplementation(() => undefined),
            vi.spyOn(console, "warn").mockImplementation(() => undefined)
        );
        // A pre-0.40 schema, moved by the owner's boot.
        await query(owner, "CREATE SCHEMA rebase; CREATE TABLE rebase.api_keys(id int)");
        await bootCdcLines(owner);
        // The application role: data only, switching into the request role.
        await query(owner, `
            CREATE ROLE app LOGIN PASSWORD 'pw' NOSUPERUSER NOCREATEROLE NOCREATEDB;
            GRANT cora_user TO app;
            GRANT CREATE ON DATABASE rebase TO app;
            GRANT USAGE ON SCHEMA cora, corabase, public TO app;
            GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA cora, corabase, public TO app;
            GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA cora, corabase, public TO app;
        `);
        app = urlAs(container, "app", "pw");
    }, 240_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("says nothing about removing capture triggers when there are none", async () => {
        const [state] = await query(owner, "SELECT to_regprocedure('cora.cora_cdc_notify()') IS NULL AND to_regprocedure('cora.cora_cdc_notify_statement()') IS NULL AS none");
        expect(state.none).toBe(true);

        const lines = await bootCdcLines(app);

        expect(lines.filter((line) => /could not be\s+removed|could not be brought up to date/.test(line))).toEqual([]);
    }, 120_000);

    it("finds nothing to remove, without an error, for a role that may not even look inside cora", async () => {
        // `to_regprocedure('cora.…')` raises "permission denied for schema
        // cora" for such a role, and the boot reported that as a failed removal.
        await query(owner, "CREATE ROLE outsider LOGIN PASSWORD 'pw' NOSUPERUSER NOINHERIT");
        const client = new pg.Client({ connectionString: urlAs(container, "outsider", "pw") });
        await client.connect();
        try {
            const run = async (text: string) => (await client.query(text)).rows as Record<string, unknown>[];
            await expect(settleInstalledCapture(run, { capture: "off" })).resolves.toEqual({ removed: 0 });
            await expect(settleInstalledCapture(run, { capture: "not-provisioned" })).resolves.toEqual({ refreshed: false });
        } finally {
            await client.end();
        }
    }, 60_000);

    it("still warns when an earlier boot's capture is there and this role cannot remove it", async () => {
        await query(owner, buildCdcFunctionSql());
        try {
            const lines = await bootCdcLines(app);
            expect(lines.some((line) => /could not be\s+removed/.test(line))).toBe(true);
        } finally {
            await query(owner, "DROP FUNCTION IF EXISTS cora.cora_cdc_notify() CASCADE; DROP FUNCTION IF EXISTS cora.cora_cdc_notify_statement() CASCADE;");
        }
    }, 120_000);
});
