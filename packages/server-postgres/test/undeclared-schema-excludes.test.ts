/**
 * A schema no declared table lives in is excluded from `db push` whole.
 *
 * The exclude list named each undeclared table (`legacy.payroll`) but not the
 * schema around it, except for `rebase` and `auth`. Atlas then planned
 * `DROP SCHEMA "legacy" CASCADE` beside the user's real change — CASCADE takes
 * the excluded tables with it — for another application's schema, a Supabase
 * database's `storage` / `realtime` / `extensions`, an analytics `raw`. The
 * destructive gate refused every non-interactive push over a change nobody
 * made, and a push confirmed for a column the user did mean to drop dropped the
 * other schema and its data too. Proven against Postgres 18 + Atlas 1.2.3 in
 * the sweep's proof; here, the list that decides it.
 */
import { ExcludeIntrospectionError, getTableExcludes } from "../src/cli-helpers";

describe("getTableExcludes over schemas the project does not declare", () => {
    const excludesFor = (tables: string[], schemas: string[], includes: string[]) =>
        getTableExcludes("postgres://x/db", "/schema", {
            getIncludes: async () => includes,
            queryExistingTables: async () => tables.map((name) => {
                const [schema, table] = name.split(".");
                return { schema, table };
            }),
            queryExistingSchemas: async () => schemas
        });

    it("excludes a schema holding only tables nobody declares, object and contents", async () => {
        const excludes = await excludesFor(
            ["public.posts", "public.other_app", "legacy.payroll"],
            ["public", "legacy"],
            ["public.posts"]
        );
        expect(excludes).toEqual(expect.arrayContaining(["legacy", "legacy.*"]));
        // A declared schema keeps its per-table excludes, and is never excluded whole.
        expect(excludes).toContain("public.other_app");
        expect(excludes).not.toContain("public");
        expect(excludes).not.toContain("public.*");
        expect(excludes).not.toContain("public.posts");
    });

    it("excludes a schema that holds no table at all (extensions, functions)", async () => {
        const excludes = await excludesFor(["public.posts"], ["public", "extensions", "graphql"], ["public.posts"]);
        expect(excludes).toEqual(expect.arrayContaining(["extensions", "extensions.*", "graphql", "graphql.*"]));
    });

    it("treats a schema a declared table lives in as declared, even with none of its tables created yet", async () => {
        const excludes = await excludesFor(
            ["public.posts", "sales.legacy_orders"],
            ["public", "sales"],
            ["public.posts", "sales.orders"]
        );
        expect(excludes).toContain("sales.legacy_orders");
        expect(excludes).not.toContain("sales");
        expect(excludes).not.toContain("sales.*");
    });

    it("excludes an enum an excluded table uses, unless a managed table uses it too", async () => {
        const excludes = await getTableExcludes("postgres://x/db", "/schema", {
            getIncludes: async () => ["public.posts"],
            queryExistingTables: async () => [
                { schema: "public", table: "posts", types: [{ schema: "public", name: "status" }] },
                { schema: "public", table: "other_app", types: [{ schema: "public", name: "mood" }, { schema: "public", name: "status" }] },
                { schema: "legacy", table: "payroll", types: [{ schema: "public", name: "currency" }, { schema: "legacy", name: "grade" }] }
            ],
            queryExistingSchemas: async () => ["public", "legacy"]
        });
        // Another application's enum in a declared schema: Atlas would plan DROP TYPE.
        expect(excludes).toContain("public.mood");
        // Used from a schema excluded whole, but living in a declared one.
        expect(excludes).toContain("public.currency");
        // A type a managed table is of stays Atlas's, to create and extend.
        expect(excludes).not.toContain("public.status");
        // `legacy.*` already covers it.
        expect(excludes).not.toContain("legacy.grade");
    });

    it("fails closed when the schemas cannot be read", async () => {
        await expect(getTableExcludes("postgres://x/db", "/schema", {
            getIncludes: async () => ["public.posts"],
            queryExistingTables: async () => [],
            queryExistingSchemas: async () => {
                throw new Error("connection terminated unexpectedly");
            }
        })).rejects.toBeInstanceOf(ExcludeIntrospectionError);
    });
});
