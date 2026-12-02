/**
 * Everything in the image that names a framework table reads where the loaded
 * driver keeps them (`frameworkTableSchema`): `corabase`, or `cora` under a
 * `@corabase/server-postgres` of 0.41 or earlier in a bundle not rebuilt. Under
 * the old driver the image must not provision a second, empty set of tables in
 * `corabase`, and must not rewrite the project's `cora.<table>` SQL away from
 * the tables it has.
 */
import { frameworkTableSchema, inCurrentSchema, rewriteLegacySchemaReferences, setFrameworkTableSchema } from "@corabase/types";
import { AUTH_USERS_TABLE, classifyTable, compileSchema, withheldTablesIn } from "@corabase/common";
import { defineAuthTable, col } from "../src/schema";
import { ensureMetricsHistory, metricsHistoryTable } from "../src/metrics/history-store";
import { createPushStore } from "../src/push/push-store";

afterEach(() => setFrameworkTableSchema("corabase"));

const users = defineAuthTable("users", {
    schema: "cora",
    columns: { id: col.text().primaryKey(), email: col.text().notNull() },
    rls: "admin-only"
});

/** The statements a store sends, recorded. */
function recorder() {
    const statements: string[] = [];
    const exec = async (sql: string) => {
        statements.push(sql);
        return [];
    };
    return { statements, exec };
}

describe.each([
    ["corabase", "corabase"],
    ["cora", "cora"]
] as const)("with the driver's tables in %s", (layout, expected) => {
    beforeEach(() => setFrameworkTableSchema(layout));

    it("reads the layout back", () => {
        expect(frameworkTableSchema()).toBe(expected);
    });

    it("compiles a table declared in the framework's schema there", () => {
        const [compiled] = compileSchema([users]);
        expect(compiled.descriptor.schema).toBe(expected);
    });

    it("names the auth users table there, and withholds it there", () => {
        expect(AUTH_USERS_TABLE.schema).toBe(expected);
        expect(withheldTablesIn(expected)).toContain("users");
        expect(classifyTable("refresh_tokens", expected)).toBe("corabase-internal");
        expect(classifyTable("documents", expected)).toBe("user");
    });

    it("provisions the stores' tables there and nowhere else", async () => {
        const metrics = recorder();
        await ensureMetricsHistory(async (sql) => metrics.exec(sql));
        expect(metricsHistoryTable()).toBe(`${expected}.metric_samples`);
        expect(metrics.statements.join("\n")).toContain(`CREATE TABLE IF NOT EXISTS ${expected}.metric_samples`);
        expect(metrics.statements.join("\n")).not.toContain(`${layout === "cora" ? "corabase" : "cora"}.metric_samples`);

        const push = recorder();
        await createPushStore(async (sql) => push.exec(sql)).ensure();
        expect(push.statements.join("\n")).toContain(`${expected}.push_subscriptions`);
    });
});

describe("the SQL rewrite under each layout", () => {
    it("moves cora.<table> to corabase under a current driver", () => {
        expect(rewriteLegacySchemaReferences("SELECT * FROM cora.users WHERE id = cora.uid()"))
            .toBe("SELECT * FROM corabase.users WHERE id = cora.uid()");
    });

    it("leaves cora.<table> where an old driver keeps it, and moves rebase.<table> there", () => {
        setFrameworkTableSchema("cora");
        const sql = "SELECT * FROM cora.users WHERE id = cora.uid()";
        expect(inCurrentSchema(sql)).toBe(sql);
        expect(rewriteLegacySchemaReferences("SELECT rebase.uid() FROM rebase.team_members"))
            .toBe("SELECT cora.uid() FROM cora.team_members");
    });
});
