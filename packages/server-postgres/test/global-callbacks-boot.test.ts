/**
 * Global hooks run on a booted Postgres server.
 *
 * `initializeCorabaseBackend({ hooks })` (`backend/hooks.ts`) — `callbacks`
 * before tables were the front door — stored them on the backend's own
 * collection registry, and `PostgresBootstrapper.initializeDriver` builds a
 * registry of its own for the driver — which is where the driver looks for
 * global callbacks. So a global `afterRead` masking a field across every
 * collection was accepted and documented, and the field went out unmasked.
 *
 * The driver's own tests mock `getGlobalCallbacks` on the registry they hand
 * it, which is exactly the step boot skipped. This boots the backend over a
 * real `PostgresBackendDriver` on PGlite, returned the way the bootstrapper
 * returns it — with its own registry — and reads through it.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { createServer } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import { pgTable, varchar } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import type { BackendBootstrapper, InitializedDriver, TableHooks } from "@corabase/types";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";
import { initializeCorabaseBackend, _resetCorabaseMock } from "@corabase/server";

import { PostgresBackendDriver } from "../src/PostgresBackendDriver";
import { PostgresTableRegistry } from "../src/model/PostgresTableRegistry";
import { FixtureTableRegistry } from "./helpers/tables";
import { RealtimeService } from "../src/services/realtimeService";
import { pgliteNodePg } from "./helpers/spg-b-pglite-node-pg";
import { tablesFrom } from "./helpers/tables";

const notesTable = pgTable("notes", {
    id: varchar("id").primaryKey(),
    body: varchar("body"),
    tenant: varchar("tenant")
});

function notes(): LegacyCollectionConfig {
    return {
        name: "Notes",
        slug: "notes",
        table: "notes",
        properties: {
            id: { name: "ID", type: "string", isId: true },
            body: { name: "Body", type: "string" },
            tenant: { name: "Tenant", type: "string" }
        }
    };
}

let db: PGlite;
/**
 * The booted backend's shutdown. Boot starts the metrics sampler, whose
 * one-minute tick otherwise outlived this file and wrote through a driver
 * whose module registry jest had already torn down.
 */
let shutdown: (() => Promise<void>) | undefined;

/** A driver over PGlite, returned with its own registry, as the bootstrapper returns one. */
function bootstrapperOver(pglite: PGlite): { bootstrapper: BackendBootstrapper; driver: PostgresBackendDriver } {
    const registry = new FixtureTableRegistry();
    registry.registerMultiple([notes()]);
    registry.registerPgTable(notesTable, "notes");
    const orm = pgliteNodePg(pglite);
    const driver = new PostgresBackendDriver(orm, new RealtimeService(orm, registry), registry);
    const bootstrapper: BackendBootstrapper = {
        type: "postgres",
        isDefault: true,
        async initializeDriver(): Promise<InitializedDriver> {
            return { driver, tableRegistry: registry, internals: { driver } };
        }
    };
    return { bootstrapper, driver };
}

async function boot(hooks: TableHooks): Promise<PostgresBackendDriver> {
    const { bootstrapper, driver } = bootstrapperOver(db);
    const backend = await initializeCorabaseBackend({
        app: new Hono(),
        // Never listening: its `close` is all the shutdown needs.
        server: createServer(),
        ...tablesFrom([notes()]),
        bootstrappers: [bootstrapper],
        hooks
    });
    shutdown = () => backend.shutdown(1_000);
    return driver;
}

const originalNodeEnv = process.env.NODE_ENV;

beforeEach(async () => {
    process.env.NODE_ENV = "test";
    db = new PGlite();
    await db.waitReady;
    await db.exec(`
        CREATE TABLE notes (id varchar PRIMARY KEY, body varchar, tenant varchar);
        INSERT INTO notes VALUES ('n1', 'secret one', 'a'), ('n2', 'secret two', 'b');
    `);
});

afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
    _resetCorabaseMock();
    process.env.NODE_ENV = originalNodeEnv;
    await db.close();
});

describe("global hooks on a booted Postgres server", () => {
    it("run a global `afterRead` on the rows a read returns", async () => {
        const driver = await boot({
            afterRead: ({ values }) => ({ ...values, body: "[masked]" })
        });

        const rows = await driver.fetchCollection({ path: "notes" });

        expect(rows.map(r => r.body)).toEqual(["[masked]", "[masked]"]);
    });

    it("narrow every read with a global `beforeQuery`", async () => {
        const driver = await boot({
            beforeQuery: () => ({ filter: { tenant: ["==", "a"] } })
        });

        const rows = await driver.fetchCollection({ path: "notes" });

        expect(rows.map(r => r.id)).toEqual(["n1"]);
        expect(await driver.count({ path: "notes" })).toBe(1);
    });
});
