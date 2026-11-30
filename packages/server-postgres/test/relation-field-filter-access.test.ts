/**
 * A filter on a related table's field is judged by that table's column rules
 * (sweep 2026-11-29, PGDATA-1).
 *
 * `posts?author.ssn=like.123%` reads `staff.ssn` one predicate at a time, as
 * `staff?ssn=like.123%` would — and the direct filter was refused while the
 * relation path was answered: 1 row for the right prefix, 0 for the wrong one.
 * The driver-door check returned early because `posts` itself restricts
 * nothing, and the driver resolved any column of the target.
 *
 * Now a `.private()` target column is answered as a field the target does not
 * have (`UNKNOWN_FILTER_FIELD`) and an `access.read`-closed one is refused
 * (`FIELD_NOT_READABLE`), on the socket's check and on the driver itself.
 * On a real Postgres (PGlite), the driver every door reaches.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { PGlite } from "@electric-sql/pglite";
import { CorabaseApiError, col, defineTable, rel } from "@corabase/types";
import { compileSchema } from "@corabase/common";

import { planSchema } from "../src/schema/plan/plan-schema";
import { renderPostgresDdl } from "../src/schema/plan/render-ddl";
import { readCatalogueSchema } from "../src/schema/catalogue-schema";
import { PostgresBackendDriver } from "../src/PostgresBackendDriver";
import { RealtimeService } from "../src/services/realtimeService";
import { PostgresTableRegistry } from "../src/model/PostgresTableRegistry";
import { withFieldViewer } from "../src/services/field-viewer";
import { assertReadRequestReadable } from "../src/services/read-field-access";
import { pgliteNodePg } from "./helpers/spg-b-pglite-node-pg";

const staff = defineTable("staff", {
    columns: {
        id: col.integer().primaryKey(),
        name: col.text(),
        deptId: col.integer(),
        ssn: col.text().private(),
        salary: col.integer().access({ read: ["hr"] })
    },
    rls: "admin-only"
});
// Neither parent restricts a column of its own: the shape the early return let through.
const posts = defineTable("posts", {
    columns: { id: col.integer().primaryKey(), title: col.text() },
    relations: { author: rel.belongsTo(() => staff) },
    rls: "admin-only"
});
const depts = defineTable("depts", {
    columns: { id: col.integer().primaryKey(), name: col.text() },
    relations: { staff: rel.hasMany(() => staff, { foreignKey: "deptId" }) },
    rls: "admin-only"
});

const COMPILED = compileSchema([staff, posts, depts]);
const queryable = (db: PGlite) => ({ query: async <T = unknown>(s: string, v?: unknown[]) => ({ rows: (await db.query<T>(s, v)).rows }) });

let db: PGlite;
let driver: PostgresBackendDriver;
let registry: PostgresTableRegistry;

beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
    await db.exec(renderPostgresDdl(planSchema(COMPILED, { databaseExtensions: [] }), { includePolicies: false, includeSearch: false, includeVector: false }));
    const catalogue = await readCatalogueSchema({ client: queryable(db), tables: COMPILED.map(t => t.descriptor), defaultSchema: "public" });
    registry = new PostgresTableRegistry();
    registry.registerTables(COMPILED);
    for (const [name, table] of Object.entries(catalogue.tables)) registry.registerPgTable(table, name);
    const orm = pgliteNodePg(db, { schema: catalogue.tables });
    driver = new PostgresBackendDriver(orm, new RealtimeService(orm, registry), registry);
    await db.exec(`
        INSERT INTO depts (id, name) VALUES (1, 'a'), (2, 'b');
        INSERT INTO staff (id, name, dept_id, ssn, salary) VALUES (1, 's1', 1, '123-45-6789', 250000), (2, 's2', 2, '999-00-0000', 90000);
        INSERT INTO posts (id, title, author_id) VALUES (1, 'p1', 1);
    `);
});

afterAll(async () => {
    await db.close();
});

const editor = { roles: ["editor"] };
const hr = { roles: ["hr"] };
type Read = Parameters<PostgresBackendDriver["fetchCollection"]>[0];

async function outcome(work: () => Promise<unknown[] | number>): Promise<string> {
    try {
        const result = await work();
        return `served ${typeof result === "number" ? result : result.length}`;
    } catch (error) {
        if (error instanceof CorabaseApiError) return String(error.code);
        return typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error);
    }
}

const read = (viewer: { roles: string[] } | undefined, request: Read) => outcome(() =>
    viewer ? withFieldViewer(viewer, () => driver.fetchCollection(request)) : driver.fetchCollection(request));
const count = (viewer: { roles: string[] }, request: Read) => outcome(() =>
    withFieldViewer(viewer, () => driver.count(request)));
const socketCheck = (slug: string, request: Parameters<typeof assertReadRequestReadable>[0]) => {
    try {
        assertReadRequestReadable(request, { slug }, editor, registry);
        return "served";
    } catch (error) {
        return typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error);
    }
};

describe("a filter on a related table's private column", () => {
    it("is answered as a field the target does not have, the prefix right or wrong", async () => {
        expect(await read(editor, { path: "posts", filter: { "author.ssn": ["like", "123%"] } })).toBe("UNKNOWN_FILTER_FIELD");
        expect(await read(editor, { path: "posts", filter: { "author.ssn": ["like", "999%"] } })).toBe("UNKNOWN_FILTER_FIELD");
        expect(await count(editor, { path: "posts", filter: { "author.ssn": ["like", "123%"] } })).toBe("UNKNOWN_FILTER_FIELD");
    });

    it("is refused through a to-many relation and inside a logical group", async () => {
        expect(await read(editor, { path: "depts", filter: { "staff.ssn": ["==", "999-00-0000"] } })).toBe("UNKNOWN_FILTER_FIELD");
        expect(await read(editor, {
            path: "posts",
            logical: { type: "or", conditions: [{ column: "author.ssn", operator: "like", value: "123%" }] }
        })).toBe("UNKNOWN_FILTER_FIELD");
    });

    it("is refused by the socket's check, before the driver", () => {
        expect(socketCheck("posts", { filter: { "author.ssn": ["like", "123%"] } })).toBe("UNKNOWN_FILTER_FIELD");
    });

    it("is refused by the filter compiler itself, for any door that skips the check", () => {
        const table = registry.getPgTable("posts");
        if (!table) throw new Error("posts is not registered");
        const compile = () => driver.dataService.getFetchService()
            .buildFilterConditions({ "author.ssn": ["like", "123%"] }, table, "posts");
        expect(() => withFieldViewer(editor, compile)).toThrow(expect.objectContaining({ code: "UNKNOWN_FILTER_FIELD" }));
        // The trusted plane resolves it.
        expect(compile()).toHaveLength(1);
    });

    it("still filters on the trusted server plane, which declares no viewer", async () => {
        expect(await read(undefined, { path: "posts", filter: { "author.ssn": ["like", "123%"] } })).toBe("served 1");
        expect(await read(undefined, { path: "posts", filter: { "author.ssn": ["like", "999%"] } })).toBe("served 0");
    });
});

describe("a filter on a related table's role-restricted column", () => {
    it("is refused for a caller without the role", async () => {
        expect(await read(editor, { path: "posts", filter: { "author.salary": [">", 200000] } })).toBe("FIELD_NOT_READABLE");
        expect(await count(editor, { path: "posts", filter: { "author.salary": [">", 200000] } })).toBe("FIELD_NOT_READABLE");
        expect(await read(editor, { path: "depts", filter: { "staff.salary": [">", 200000] } })).toBe("FIELD_NOT_READABLE");
        expect(socketCheck("posts", { filter: { "author.salary": [">", 200000] } })).toBe("FIELD_NOT_READABLE");
    });

    it("is refused in a filtered write, whose matched-row count answers the same question", async () => {
        const update = await outcome(() => withFieldViewer(editor, () =>
            driver.updateWhere({ path: "posts", filter: { "author.salary": [">", 200000] }, values: { title: "p1" } })));
        expect(update).toBe("FIELD_NOT_READABLE");
        // A filter on the table's own restricted column, on the single-statement
        // delete (no history, no hook): the same door. Matches nothing either way.
        const removed = await outcome(() => withFieldViewer(editor, () =>
            driver.deleteWhere({ path: "staff", filter: { salary: [">", 1_000_000_000] } })));
        expect(removed).toBe("FIELD_NOT_READABLE");
    });

    it("is refused as an aggregate sort over the relation", async () => {
        expect(await read(editor, { path: "depts", orderBy: [["max(staff.salary)", "desc"]] })).toBe("FIELD_NOT_READABLE");
    });

    it("is answered for a caller who holds the role", async () => {
        expect(await read(hr, { path: "posts", filter: { "author.salary": [">", 200000] } })).toBe("served 1");
        expect(await read(hr, { path: "posts", filter: { "author.salary": [">", 300000] } })).toBe("served 0");
        expect(await read(hr, { path: "depts", orderBy: [["max(staff.salary)", "desc"]] })).toBe("served 2");
    });
});

describe("a filter on a related table's readable column", () => {
    it("is answered as before", async () => {
        expect(await read(editor, { path: "posts", filter: { "author.name": ["==", "s1"] } })).toBe("served 1");
        expect(await read(editor, { path: "depts", filter: { "staff.name": ["==", "s2"] } })).toBe("served 1");
    });
});
