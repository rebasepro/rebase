/**
 * A `batchWrite` operation's `precondition` runs inside the batch's
 * transaction on the row as stored, before the write — so a caller can refuse
 * a write whose row moved on with no gap between its check and the write
 * (plugin-review's approval does). A refusal rolls back the whole batch.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { integer, pgTable, serial, varchar } from "drizzle-orm/pg-core";
import type { LegacyCollectionConfig } from "@rebasepro/common/migrate";

import { PostgresBackendDriver } from "../src/PostgresBackendDriver";
import { PostgresTableRegistry } from "../src/model/PostgresTableRegistry";
import { FixtureTableRegistry } from "./helpers/tables";
import { RealtimeService } from "../src/services/realtimeService";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

const commentsTable = pgTable("comments", { id: serial("id").primaryKey(), body: varchar("body"), parentId: integer("parent_id") });

function comments(): LegacyCollectionConfig {
    return {
        name: "Comments", slug: "comments", table: "comments",
        properties: {
            id: { name: "ID", type: "number", isId: "increment" },
            body: { name: "Body", type: "string" },
            parentId: { name: "Parent", type: "number", columnName: "parent_id" }
        }
    };
}

let db: PGlite;

function driverOver(pglite: PGlite): PostgresBackendDriver {
    const registry = new FixtureTableRegistry();
    registry.registerMultiple([comments()]);
    registry.registerPgTable(commentsTable, "comments");
    const orm = drizzle(pglite, { schema: { comments: commentsTable } });
    return new PostgresBackendDriver(orm, new RealtimeService(orm, registry), registry);
}

beforeEach(async () => {
    db = new PGlite();
    await db.waitReady;
    await db.exec("CREATE TABLE comments (id serial PRIMARY KEY, body varchar, parent_id integer)");
});

afterEach(async () => {
    await db.close();
});

const bodies = async () => (await db.query<{ body: string }>("SELECT body FROM comments ORDER BY id")).rows.map(row => row.body);

/** A refusal the precondition throws, with the status and code a REST error carries. */
const stale = () => Object.assign(new Error("moved on"), { statusCode: 409, code: "STALE_CHANGE" });

describe("a batch operation's precondition", () => {
    beforeEach(async () => {
        await db.exec("INSERT INTO comments (body) VALUES ('one'), ('two')");
    });

    it("judges the stored row of an update, and a refusal rolls the whole batch back", async () => {
        const seen: unknown[] = [];
        await expect(driverOver(db).batchWrite({
            operations: [
                { op: "update", path: "comments", id: 1, values: { body: "edited" } },
                { op: "update", path: "comments", id: 2, values: { body: "edited" }, precondition: { lock: true, check: stored => { seen.push(stored?.body); throw stale(); } } }
            ]
        })).rejects.toMatchObject({ statusCode: 409, code: "STALE_CHANGE" });
        expect(seen).toEqual(["two"]);
        expect(await bodies()).toEqual(["one", "two"]);
    });

    it("judges the stored row of a delete", async () => {
        const seen: unknown[] = [];
        await expect(driverOver(db).batchWrite({
            operations: [{ op: "delete", path: "comments", id: 1, precondition: { check: stored => { seen.push(stored?.body); throw stale(); } } }]
        })).rejects.toMatchObject({ statusCode: 409 });
        expect(seen).toEqual(["one"]);
        expect(await bodies()).toEqual(["one", "two"]);
    });

    it("writes when the check passes, and a missing row is still a 404 after the check saw undefined", async () => {
        const seen: unknown[] = [];
        await driverOver(db).batchWrite({
            operations: [{ op: "update", path: "comments", id: 1, values: { body: "edited" }, precondition: { check: () => undefined } }]
        });
        expect(await bodies()).toEqual(["edited", "two"]);
        await expect(driverOver(db).batchWrite({
            operations: [{ op: "update", path: "comments", id: 99, values: { body: "x" }, precondition: { check: stored => { seen.push(stored); } } }]
        })).rejects.toMatchObject({ statusCode: 404 });
        expect(seen).toEqual([undefined]);
    });
});
