/**
 * E2E: a database instrumented by 0.41 — change capture under its `rebase_*`
 * names — taken over by this version, while an instance of 0.41 may still be
 * running beside it.
 *
 * 0.41 attached `rebase_cdc_insert|update|delete|truncate` calling
 * `cora.rebase_cdc_notify_statement`, which announced on `rebase_cdc`; WAL
 * capture streamed the publication `rebase_cdc` through slots named
 * `rebase_cdc_…`; the DDL event trigger was `rebase_schema_change_ddl`. This
 * builds that state by hand and proves:
 *  - a boot re-attaches the tables it captures under the `cora_cdc_*` names,
 *    and every change is announced on both channels, so an old instance
 *    still listening on `rebase_cdc` keeps hearing it;
 *  - realtime delivers a raw write through the renamed triggers;
 *  - a second boot changes nothing;
 *  - an old instance that boots again puts its triggers back, both versions
 *    keep hearing, and the next boot takes them off again;
 *  - the old functions are refreshed while a table still calls them and
 *    dropped once none does;
 *  - a process that does not provision listens where the installed functions
 *    announce, and streams the publication the database has;
 *  - the publication is copied to `cora_cdc` and the old one dropped only
 *    once no slot of the old version streams it;
 *  - the event trigger is renamed in place, and a DDL is announced on both
 *    channels.
 *
 * Requires Docker.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, integer, varchar } from "drizzle-orm/pg-core";
import { isSQLAdmin } from "@corabase/types";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { PostgresBackendDriver } from "../../src/PostgresBackendDriver.js";
import { FixtureTableRegistry } from "../helpers/tables";
import { RealtimeService } from "../../src/services/realtimeService.js";
import { installedCdcChannel, provisionTriggerCdc } from "../../src/services/cdc/trigger-cdc.js";
import { installedCdcPublication, provisionWalPublication } from "../../src/services/cdc/wal-cdc.js";
import type { RawSqlRunner } from "../../src/security/rls-enforcement.js";
import { ensureSchemaChangeEventTrigger } from "../../../server/src/baas/catalog-ddl";

/** The 0.41 statement function, in the shape that matters here: it announces on `rebase_cdc` alone. */
const LEGACY_FUNCTIONS_SQL = `
CREATE SCHEMA IF NOT EXISTS cora; CREATE SCHEMA IF NOT EXISTS corabase;
CREATE OR REPLACE FUNCTION cora.rebase_cdc_notify_statement() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
    IF TG_OP = 'TRUNCATE' THEN
        PERFORM pg_notify('rebase_cdc', json_build_object('schema', TG_TABLE_SCHEMA, 'table', TG_TABLE_NAME, 'op', TG_OP)::text);
    ELSIF TG_OP = 'DELETE' THEN
        PERFORM pg_notify('rebase_cdc', json_build_object('schema', TG_TABLE_SCHEMA, 'table', TG_TABLE_NAME, 'op', TG_OP, 'row', json_build_object('id', t.id))::text)
           FROM rebase_cdc_old t;
    ELSE
        PERFORM pg_notify('rebase_cdc', json_build_object('schema', TG_TABLE_SCHEMA, 'table', TG_TABLE_NAME, 'op', TG_OP, 'row', json_build_object('id', t.id))::text)
           FROM rebase_cdc_new t;
    END IF;
    RETURN NULL;
END
$fn$;
CREATE OR REPLACE FUNCTION cora.rebase_cdc_notify() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
    PERFORM pg_notify('rebase_cdc', json_build_object('schema', TG_TABLE_SCHEMA, 'table', TG_TABLE_NAME, 'op', TG_OP)::text);
    RETURN NULL;
END
$fn$;
`;

/** The four statement triggers 0.41 attached to a table. */
const legacyTriggersSql = (table: string) => `
CREATE TRIGGER rebase_cdc_insert AFTER INSERT ON ${table} REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_update AFTER UPDATE ON ${table} REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_delete AFTER DELETE ON ${table} REFERENCING OLD TABLE AS rebase_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_truncate AFTER TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
`;

const postsTable = pgTable("posts", { id: integer("id").primaryKey(), title: varchar("title") });
const postsCollection: LegacyCollectionConfig = {
    name: "Posts",
    slug: "posts",
    table: "posts",
    properties: {
        id: { name: "ID", type: "number", isId: true },
        title: { name: "Title", type: "string" }
    }
};

/** What boot provisions: `posts`. `audit` is a table no collection maps any more, still carrying 0.41's trigger. */
const CAPTURED = [{ schema: "public", table: "posts", identityColumns: ["id"] }];

class CollectingSocket {
    readyState = 1;
    bufferedAmount = 0;
    messages: string[] = [];
    send(msg: string) { this.messages.push(msg); }
    on() { /* no close or error handling needed */ }
    close() { this.readyState = 3; }
    terminate() { this.readyState = 3; }
    parsed() { return this.messages.map((m) => JSON.parse(m)); }
    clear() { this.messages = []; }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const v = fn();
        if (v !== undefined && v !== null) return v;
        if (Date.now() > deadline) throw new Error("waitFor timed out");
        await sleep(50);
    }
}

describe("A database instrumented under the pre-rename names (E2E)", () => {
    let container: PgContainer;
    let admin: pg.Client;
    let pool: pg.Pool;
    let runSql: RawSqlRunner;
    let realtime: RealtimeService | undefined;
    let driver: PostgresBackendDriver;

    const query = async <T = Record<string, unknown>>(text: string): Promise<T[]> => (await admin.query(text)).rows as T[];

    /** Notifications per channel heard while `work` runs, on a connection of its own. */
    async function heardDuring(channels: string[], work: () => Promise<void>): Promise<Record<string, number>> {
        const spy = new pg.Client({ connectionString: container.connectionString });
        spy.on("error", () => { /* torn down with the container */ });
        await spy.connect();
        const counts: Record<string, number> = Object.fromEntries(channels.map((c) => [c, 0]));
        spy.on("notification", (msg) => { counts[msg.channel] = (counts[msg.channel] ?? 0) + 1; });
        try {
            for (const channel of channels) await spy.query(`LISTEN ${channel}`);
            await work();
            await sleep(300);
            return counts;
        } finally {
            await spy.end().catch(() => {});
        }
    }

    const triggersOn = async (table: string) =>
        (await query<{ name: string }>(
            `SELECT tgname AS name FROM pg_trigger WHERE tgrelid = '${table}'::regclass AND NOT tgisinternal ORDER BY 1`
        )).map((r) => r.name);

    const legacyFunctions = async () =>
        (await query<{ name: string; src: string }>(
            "SELECT proname AS name, prosrc AS src FROM pg_proc WHERE pronamespace = 'cora'::regnamespace AND proname LIKE 'rebase_cdc_notify%' ORDER BY 1"
        ));

    beforeAll(async () => {
        container = await startPgContainer({ args: ["-c", "wal_level=logical"] });
        for (let i = 0; ; i++) {
            try {
                admin = new pg.Client({ connectionString: container.connectionString });
                await admin.connect();
                break;
            } catch (e) {
                if (i >= 10) throw e;
                await sleep(1000);
            }
        }
        await admin.query(`
            CREATE TABLE public.posts (id INTEGER PRIMARY KEY, title VARCHAR(255));
            CREATE TABLE public.audit (id INTEGER PRIMARY KEY, note text);
            INSERT INTO public.posts VALUES (1, 'first');
        `);
        await admin.query(LEGACY_FUNCTIONS_SQL);
        await admin.query(legacyTriggersSql("public.posts"));
        await admin.query(legacyTriggersSql("public.audit"));
        await admin.query("CREATE PUBLICATION rebase_cdc FOR TABLE public.posts, public.audit");

        pool = new pg.Pool({ connectionString: container.connectionString });
        runSql = async (text) => (await pool.query(text)).rows as Record<string, unknown>[];
        const registry = new FixtureTableRegistry();
        registry.registerMultiple([postsCollection]);
        registry.registerPgTable(postsTable, "posts");
        const db = drizzle(pool);
        realtime = new RealtimeService(db, registry);
        driver = new PostgresBackendDriver(db, realtime, registry);
        realtime.setDataDriver(driver);
    }, 180_000);

    afterAll(async () => {
        await realtime?.destroy();
        await pool?.end();
        await admin?.end();
        if (container) await stopPgContainer(container.containerName);
    });

    it("starts from 0.41: a process that does not provision listens on rebase_cdc and would stream rebase_cdc", async () => {
        expect(await installedCdcChannel(runSql)).toBe("rebase_cdc");
        expect(await installedCdcPublication(runSql)).toBe("rebase_cdc");
        const heard = await heardDuring(["cora_cdc", "rebase_cdc"], async () => {
            await admin.query("INSERT INTO public.posts VALUES (2, 'before the boot')");
        });
        expect(heard).toEqual({ cora_cdc: 0, rebase_cdc: 1 });
    });

    it("re-attaches a captured table under the cora_cdc names, and announces its writes on both channels", async () => {
        await provisionTriggerCdc(runSql, CAPTURED);
        expect(await triggersOn("public.posts")).toEqual(["cora_cdc_delete", "cora_cdc_insert", "cora_cdc_truncate", "cora_cdc_update"]);
        // A table no collection maps keeps 0.41's trigger, whose functions now
        // carry this version's bodies: identity only, on both channels.
        expect(await triggersOn("public.audit")).toEqual(["rebase_cdc_delete", "rebase_cdc_insert", "rebase_cdc_truncate", "rebase_cdc_update"]);
        for (const fn of await legacyFunctions()) expect(fn.src, fn.name).toContain("cora_cdc");

        const heard = await heardDuring(["cora_cdc", "rebase_cdc"], async () => {
            await admin.query("INSERT INTO public.posts VALUES (3, 'after the boot')");
            await admin.query("INSERT INTO public.audit VALUES (1, 'unmapped')");
        });
        expect(heard).toEqual({ cora_cdc: 2, rebase_cdc: 2 });
        expect(await installedCdcChannel(runSql)).toBe("cora_cdc");
    });

    it("delivers a raw write to a realtime subscriber through the renamed triggers", async () => {
        await realtime!.enableCdc(container.connectionString);
        const ws = new CollectingSocket();
        realtime!.addClient("client-renamed", ws);
        await realtime!.handleClientMessage("client-renamed", {
            type: "subscribe_collection",
            payload: { path: "posts", subscriptionId: "sub-renamed" }
        });
        await waitFor(() => ws.parsed().find((m) => m.subscriptionId === "sub-renamed"));
        ws.clear();

        await admin.query("UPDATE public.posts SET title = 'edited after the rename' WHERE id = 1");

        const update = await waitFor(() =>
            ws.parsed().find((m) => m.type === "collection_update" && m.subscriptionId === "sub-renamed")
        );
        const titles = (update.rows as Array<{ title?: string; values?: { title?: string } }>).map((r) => r.title ?? r.values?.title);
        expect(titles).toContain("edited after the rename");
    });

    it("changes nothing on a second boot", async () => {
        const state = async () => ({
            triggers: await query("SELECT tgname, oid::text FROM pg_trigger WHERE tgname LIKE '%cdc%' ORDER BY 1, 2"),
            functions: await query("SELECT proname, xmin::text FROM pg_proc WHERE proname LIKE '%cdc_notify%' ORDER BY 1")
        });
        const before = await state();
        await provisionTriggerCdc(runSql, CAPTURED);
        expect(await state()).toEqual(before);
    });

    it("keeps both versions hearing when a 0.41 instance boots again, and takes its triggers off at the next boot", async () => {
        // What a 0.41 boot does: its own function bodies, and its triggers
        // created where it finds none of its names.
        await admin.query(LEGACY_FUNCTIONS_SQL);
        await admin.query(legacyTriggersSql("public.posts"));

        const during = await heardDuring(["cora_cdc", "rebase_cdc"], async () => {
            await admin.query("INSERT INTO public.posts VALUES (4, 'both attached')");
        });
        // This version's trigger on both channels, 0.41's on its own.
        expect(during).toEqual({ cora_cdc: 1, rebase_cdc: 2 });

        await provisionTriggerCdc(runSql, CAPTURED);
        expect(await triggersOn("public.posts")).toEqual(["cora_cdc_delete", "cora_cdc_insert", "cora_cdc_truncate", "cora_cdc_update"]);
        const after = await heardDuring(["cora_cdc", "rebase_cdc"], async () => {
            await admin.query("INSERT INTO public.posts VALUES (5, 'taken back')");
        });
        expect(after).toEqual({ cora_cdc: 1, rebase_cdc: 1 });
    });

    it("drops the pre-rename functions once no table calls them", async () => {
        await admin.query(`
            DROP TRIGGER rebase_cdc_insert ON public.audit; DROP TRIGGER rebase_cdc_update ON public.audit;
            DROP TRIGGER rebase_cdc_delete ON public.audit; DROP TRIGGER rebase_cdc_truncate ON public.audit;`);
        await provisionTriggerCdc(runSql, CAPTURED);
        expect(await legacyFunctions()).toEqual([]);
    });

    it("copies the publication to cora_cdc, and keeps the old one while a slot of the old version streams it", async () => {
        await admin.query("SELECT pg_create_logical_replication_slot('rebase_cdc_0123456789abcdef', 'pgoutput')");
        try {
            await provisionWalPublication(runSql, CAPTURED);
            const published = async (pub: string) => (await query<{ t: string }>(
                `SELECT schemaname || '.' || tablename AS t FROM pg_publication_tables WHERE pubname = '${pub}' ORDER BY 1`
            )).map((r) => r.t);
            // Every table the old publication had, the one this boot does not know of included.
            expect(await published("cora_cdc")).toEqual(["public.audit", "public.posts"]);
            expect(await published("rebase_cdc")).toEqual(["public.audit", "public.posts"]);
            expect(await installedCdcPublication(runSql)).toBe("cora_cdc");
        } finally {
            await admin.query("SELECT pg_drop_replication_slot('rebase_cdc_0123456789abcdef')");
        }
        await provisionWalPublication(runSql, CAPTURED);
        expect(await query("SELECT pubname FROM pg_publication ORDER BY 1")).toEqual([{ pubname: "cora_cdc" }]);
    });

    it("renames the DDL event trigger in place, and announces a DDL on both channels", async () => {
        await admin.query(`
            CREATE OR REPLACE FUNCTION cora.notify_schema_change() RETURNS event_trigger LANGUAGE plpgsql AS $fn$
            BEGIN PERFORM pg_notify('rebase_schema_changed', json_build_object('tag', tg_tag)::text); END $fn$;
            CREATE EVENT TRIGGER rebase_schema_change_ddl ON ddl_command_end
                WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION cora.notify_schema_change();`);
        const sqlAdmin = driver.admin;
        if (!isSQLAdmin(sqlAdmin)) throw new Error("the Postgres driver has a SQL admin");

        expect(await ensureSchemaChangeEventTrigger(sqlAdmin)).toBe(true);
        expect(await ensureSchemaChangeEventTrigger(sqlAdmin)).toBe(true);
        expect(await query("SELECT evtname FROM pg_event_trigger ORDER BY 1")).toEqual([{ evtname: "cora_schema_change_ddl" }]);

        const heard = await heardDuring(["cora_schema_changed", "rebase_schema_changed"], async () => {
            await admin.query("CREATE TABLE public.after_rename (id int)");
        });
        expect(heard).toEqual({ cora_schema_changed: 1, rebase_schema_changed: 1 });
    });
});
