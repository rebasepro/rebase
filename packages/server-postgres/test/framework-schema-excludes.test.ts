/**
 * `db push` and the framework's table schema: an app table declared in
 * `corabase` (or in `cora` or `rebase`, read as `corabase`) is Atlas's to
 * manage, and nothing else there is.
 *
 * The table schema used to be excluded whole, so a retype, a dropped column or
 * a changed default on such a table was skipped while the push said "Schema is
 * synced". `cora` (the SQL helper functions and the compatibility views) and
 * `rebase` stay excluded whole. The list that decides it, here; the real Atlas
 * plan, in `e2e/push-framework-schema-tables-e2e.test.ts`.
 */
import { getTableExcludes, frameworkSchemaExcludes, type SchemaObjects } from "../src/cli-helpers";
import { authTableNotes } from "../src/schema/push-auth-table-note";
import type { ColumnPlan } from "../src/schema/plan/types";

const NO_OBJECTS: SchemaObjects = { relations: [],
types: [] };

function excludesFor(options: {
    includes: string[];
    schemas: string[];
    tables?: string[];
    objects?: Record<string, SchemaObjects>;
    authTables?: string[];
}): Promise<string[]> {
    return getTableExcludes("postgres://x/db", "/schema", {
        getIncludes: async () => options.includes,
        queryExistingTables: async () => (options.tables ?? []).map((name) => {
            const [schema, table] = name.split(".");
            return { schema,
table };
        }),
        queryExistingSchemas: async () => options.schemas,
        querySchemaObjects: async (_url, schema) => options.objects?.[schema] ?? NO_OBJECTS,
        getAuthTables: async () => options.authTables ?? []
    });
}

describe("getTableExcludes and the framework schema", () => {
    it("excludes corabase whole while no declared table lives there, and cora and rebase always", async () => {
        const excludes = await excludesFor({ includes: ["public.posts"],
schemas: ["public", "cora", "corabase", "rebase"],
tables: ["public.posts", "corabase.jobs"] });
        expect(excludes).toEqual(expect.arrayContaining(["corabase", "corabase.*", "cora", "cora.*", "rebase", "rebase.*"]));
        expect(excludes).not.toContain("corabase.jobs");
    });

    it("manages a declared corabase table, and keeps every framework object there out by name", async () => {
        const excludes = await excludesFor({
            includes: ["corabase.notes", "corabase.users", "public.posts"],
            schemas: ["public", "cora", "corabase", "rebase"],
            tables: ["public.posts", "corabase.notes", "corabase.users", "corabase.jobs"],
            objects: {
                corabase: {
                    relations: ["notes", "users", "jobs", "webhook_deliveries", "recent_deliveries"],
                    types: [
                        { name: "notes_status",
usedBy: ["corabase.notes"] },
                        { name: "delivery_state",
usedBy: ["corabase.webhook_deliveries"] },
                        { name: "retired_kind",
usedBy: [] },
                        { name: "shared_kind",
usedBy: ["corabase.webhook_deliveries", "public.posts"] }
                    ]
                }
            }
        });
        expect(excludes).not.toContain("corabase");
        expect(excludes).not.toContain("corabase.*");
        expect(excludes).not.toContain("corabase.notes");
        expect(excludes).not.toContain("corabase.notes_status");
        expect(excludes).not.toContain("corabase.shared_kind");
        // The function schema and the compatibility schema stay out whole.
        expect(excludes).toEqual(expect.arrayContaining(["cora", "cora.*", "rebase", "rebase.*"]));
        expect(excludes).toEqual(expect.arrayContaining([
            // The users table, though declared: the framework provisions its columns.
            "corabase.users",
            // On the internal list, whether or not they exist yet.
            "corabase.jobs", "corabase.api_keys", "corabase.refresh_tokens", "corabase.schema_meta", "corabase.atlas_schema_revisions",
            // Off the list, found in the catalogue.
            "corabase.webhook_deliveries", "corabase.recent_deliveries",
            // A framework type, and one nothing uses.
            "corabase.delivery_state", "corabase.retired_kind"
        ]));
        expect(new Set(excludes).size).toBe(excludes.length);
    });

    it("keeps a framework table out even when a declared table takes its name, and the declared auth table wherever it is named", async () => {
        const excludes = await excludesFor({
            includes: ["corabase.notes", "corabase.jobs", "corabase.accounts"],
            schemas: ["corabase"],
            objects: { corabase: { relations: ["notes", "jobs", "accounts"],
types: [{ name: "account_kind",
usedBy: ["corabase.accounts"] }] } },
            authTables: ["corabase.accounts"]
        });
        expect(excludes).toEqual(expect.arrayContaining(["corabase.jobs", "corabase.accounts", "corabase.account_kind"]));
        expect(excludes).not.toContain("corabase.notes");
    });

    it("excludes corabase whole on a database still on the rebase schema: a dry run planned before the move", async () => {
        const excludes = await excludesFor({ includes: ["corabase.notes"],
schemas: ["public", "rebase"],
tables: ["rebase.notes"] });
        expect(excludes).toEqual(expect.arrayContaining(["corabase", "corabase.*", "cora", "cora.*", "rebase", "rebase.*"]));
    });

    it("excludes corabase whole on a database whose tables are still in cora: a dry run planned before the table move", async () => {
        const excludes = await excludesFor({ includes: ["corabase.notes"],
schemas: ["public", "cora"],
tables: ["cora.notes"] });
        expect(excludes).toEqual(expect.arrayContaining(["corabase", "corabase.*", "cora", "cora.*"]));
        expect(excludes).not.toContain("cora.notes");
    });

    it("plans a fresh database's corabase tables, with the framework's names out ahead of auth", async () => {
        const excludes = await excludesFor({ includes: ["corabase.notes", "corabase.users"],
schemas: ["public"] });
        expect(excludes).not.toContain("corabase");
        expect(excludes).toEqual(expect.arrayContaining(["corabase.users", "corabase.jobs"]));
        expect(excludes).not.toContain("corabase.notes");
    });

    it("excludes public object by object, never whole, when it holds no declared table beside a schema that does", async () => {
        // Atlas aborts a plan with `public` excluded from both sides: "the
        // planned state does not match the desired state".
        const excludes = await excludesFor({
            includes: ["corabase.notes"],
            schemas: ["public", "corabase"],
            tables: ["public.other_app"],
            objects: {
                public: { relations: ["other_app", "hidden_from_me"],
types: [{ name: "mood",
usedBy: ["public.other_app"] }, { name: "orphan",
usedBy: [] }] },
                corabase: { relations: ["notes"],
types: [] }
            }
        });
        expect(excludes).not.toContain("public");
        expect(excludes).not.toContain("public.*");
        expect(excludes).toEqual(expect.arrayContaining(["public.other_app", "public.hidden_from_me", "public.mood", "public.orphan"]));
        expect(excludes.filter((e) => e === "public.other_app")).toHaveLength(1);
    });

    it("fails closed when corabase's objects cannot be read", async () => {
        await expect(getTableExcludes("postgres://x/db", "/schema", {
            getIncludes: async () => ["corabase.notes"],
            queryExistingTables: async () => [],
            queryExistingSchemas: async () => ["corabase"],
            querySchemaObjects: async () => {
                throw new Error("connection terminated unexpectedly");
            },
            getAuthTables: async () => []
        })).rejects.toThrow(/Failed to introspect the "corabase" schema/);
    });

    it("escapes a framework object's name like every other exclude", () => {
        expect(frameworkSchemaExcludes(["corabase.notes"], { relations: ["odd.name"],
types: [] }, [])).toContain("corabase.odd?name");
    });
});

describe("authTableNotes", () => {
    const column = (name: string, type: ColumnPlan["type"]): ColumnPlan => ({
        key: name,
column: name,
type,
nullable: true,
primaryKey: false,
unique: false,
source: { kind: "property",
propName: name }
    });
    const users = {
        schema: "corabase",
        table: "users",
        columns: [
            column("id", { kind: "text" }),
            column("display_name", { kind: "integer" }),
            column("nickname", { kind: "integer" }),
            column("bio", { kind: "text" }),
            column("kept", { kind: "varchar",
length: 20 })
        ]
    };
    const live = [
        { column: "id",
type: "text" },
        { column: "display_name",
type: "text" },
        { column: "nickname",
type: "text" },
        { column: "kept",
type: "text" }
    ];

    it("names an added column the boot adds and a retype nothing applies, and not auth's own columns", () => {
        const lines = authTableNotes(users, live);
        expect(lines[0]).toMatch(/corabase\.users is the framework's table/);
        expect(lines.join("\n")).toMatch(/corabase\.users\.nickname: declared INTEGER, text in the database/);
        expect(lines.join("\n")).toMatch(/corabase\.users\.bio: declared, not in the database yet/);
        expect(lines.join("\n")).not.toMatch(/display_name|kept|\.id:/);
    });

    it("says nothing for a table outside corabase, a table not created yet, or nothing pending", () => {
        expect(authTableNotes({ ...users,
schema: "public" }, live)).toEqual([]);
        expect(authTableNotes(users, [])).toEqual([]);
        expect(authTableNotes({ ...users,
columns: users.columns.filter((c) => c.column === "kept") }, live)).toEqual([]);
    });
});
