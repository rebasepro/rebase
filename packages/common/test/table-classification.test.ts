import fs from "fs";
import path from "path";
import {
    classifyTable,
    isCorabaseInternalTable,
    detectJunctionTables,
    JUNCTION_TABLES_SQL
} from "../src/table-classification";

describe("table-classification", () => {
    describe("classifyTable", () => {
        it("classifies the whole `auth` schema as corabase-internal", () => {
            expect(classifyTable("any_table", "auth")).toBe("corabase-internal");
        });

        it("decides the `corabase` schema by NAME, because the tenant lives there too", () => {
            // Corabase creates a tenant's collection tables in `cora`, beside
            // its own plumbing. Claiming the schema wholesale — which this used
            // to do — filed every customer table as a platform internal, and
            // the Policies screen showed a customer everything except their own
            // data, dimmed under a lock icon next to `refresh_tokens`.
            expect(classifyTable("refresh_tokens", "corabase")).toBe("corabase-internal");
            expect(classifyTable("mfa_factors", "corabase")).toBe("corabase-internal");
            expect(classifyTable("schema_meta", "corabase")).toBe("corabase-internal");

            expect(classifyTable("documents", "corabase")).toBe("user");
            expect(classifyTable("teams", "corabase")).toBe("user");
            expect(classifyTable("budget_files", "corabase")).toBe("user");
        });

        it("classifies every table the framework creates in `corabase` as internal", () => {
            // Studio's "Import an existing table" lists every `cora` table
            // this does not call internal. The catalog tables, the OAuth and
            // device-login stores, saved apps and SQL snippets were missing,
            // so a fresh project was offered `webhooks` and `roles` as tables
            // of its own.
            for (const table of [
                "webhooks",
                "table_meta",
                "storage_policies",
                "cron_jobs",
                "roles",
                "push_subscriptions",
                "auth_device_logins",
                "saved_apps",
                "sql_snippets",
                "sql_files",
                "oauth_clients",
                "oauth_authorization_codes",
                "oauth_refresh_tokens",
                "oauth_consents",
                "mcp_confirmations",
                "staged_changes",
                "user_roles"
            ]) {
                expect([table, classifyTable(table, "corabase")]).toEqual([table, "corabase-internal"]);
            }
        });

        it("keeps those catalog names the customer's outside `corabase`", () => {
            // `roles` or `webhooks` in a project's own schema are its data.
            expect(classifyTable("roles", "public")).toBe("user");
            expect(classifyTable("webhooks", "public")).toBe("user");
        });

        it("classifies every `corabase` table a framework source creates as internal", () => {
            // The guard behind the list above: a store that creates a new
            // `corabase.<name>` table without classifying it would put it back in
            // Studio's import picker. Read the sources, the way the tables are
            // actually spelled: a `CREATE TABLE … corabase.<name>` statement, or a
            // `const …table = () => "corabase.<name>"` the statement interpolates —
            // a whole name, so a brand such as `"corabase.table-customization"`
            // is not read as a table.
            const packagesDir = path.resolve(__dirname, "../..");
            const created = new Set<string>();
            // The schema is `corabase`, or read where the driver keeps the
            // tables: `${frameworkTableSchema()}`.
            const schema = String.raw`(?:corabase|\$\{frameworkTableSchema\(\)\})`;
            const createRe = new RegExp(String.raw`CREATE TABLE (?:IF NOT EXISTS )?\\?"?${schema}\\?"?\.\\?"?([a-z_]+)`, "g");
            const constRe = new RegExp(String.raw`const [A-Za-z_]*(?:TABLE|Table|table|CLIENTS|CODES|REFRESH|CONSENTS|CONFIRMATIONS)[A-Za-z_]* *(?::[^=]+)?= *(?:\(\): string => )?["'` + "`" + String.raw`]\\?"?${schema}\\?"?\.\\?"?([a-z_]+)(?![-a-z_])`, "g");
            const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "dist" ? [] : walk(full);
                return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
            });
            for (const pkg of fs.readdirSync(packagesDir)) {
                const src = path.join(packagesDir, pkg, "src");
                if (!fs.existsSync(src)) continue;
                for (const file of walk(src)) {
                    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
                        if (/^\s*(\*|\/\/)/.test(line)) continue;
                        for (const re of [createRe, constRe]) {
                            for (const match of line.matchAll(re)) created.add(match[1]);
                        }
                    }
                }
            }
            created.delete("users");
            // The scan finds the stores it is meant to: if it found nothing,
            // it is the regexes that broke, not the classification.
            expect(created.has("webhooks")).toBe(true);
            expect(created.has("api_keys")).toBe(true);
            const unclassified = [...created].filter((table) => classifyTable(table, "corabase") !== "corabase-internal");
            expect(unclassified).toEqual([]);
        });

        it("treats `users` in the corabase schema as the customer's", () => {
            // It is Corabase's auth table AND the customer's users collection —
            // the same rows they write policies against. Listing it as internal
            // would hide the one table almost every policy references.
            expect(classifyTable("users", "corabase")).toBe("user");
        });

        it("classifies the whole `rebase` compatibility schema as internal", () => {
            // From 0.40 `rebase` holds only views and wrappers over `cora`:
            // listing them would show every table twice.
            expect(classifyTable("users", "rebase")).toBe("corabase-internal");
            expect(classifyTable("documents", "rebase")).toBe("corabase-internal");
        });

        it("should classify tables with internal prefixes as corabase-internal", () => {
            expect(classifyTable("_rebase_logs", "public")).toBe("corabase-internal");
            expect(classifyTable("_auth_sessions", "public")).toBe("corabase-internal");
            expect(classifyTable("drizzle_migrations", "public")).toBe("corabase-internal");
        });

        it("should classify normal tables as user", () => {
            expect(classifyTable("users", "public")).toBe("user");
            expect(classifyTable("posts", "custom_schema")).toBe("user");
        });
    });

    describe("isCorabaseInternalTable", () => {
        it("should return true for internal tables", () => {
            expect(isCorabaseInternalTable("_rebase_config", "public")).toBe(true);
            expect(isCorabaseInternalTable("users", "auth")).toBe(true);
        });

        it("should return false for user tables", () => {
            expect(isCorabaseInternalTable("orders", "public")).toBe(false);
        });
    });

    describe("detectJunctionTables", () => {
        it("should return a set of junction table names", async () => {
            const mockExecuteSql = jest.fn().mockResolvedValue([
                { table_name: "posts_tags" },
                { table_name: "users_roles" }
            ]);

            const result = await detectJunctionTables(mockExecuteSql);

            expect(result).toBeInstanceOf(Set);
            expect(result.has("posts_tags")).toBe(true);
            expect(result.has("users_roles")).toBe(true);
            expect(result.size).toBe(2);
            // The rows are a fixture, so `toHaveBeenCalled()` only proved the
            // mock was reached. The query is the part that decides what a
            // junction table is, so assert it is the one that was sent.
            expect(mockExecuteSql).toHaveBeenCalledTimes(1);
            expect(mockExecuteSql).toHaveBeenCalledWith(JUNCTION_TABLES_SQL);
        });

        it("should ignore rows without a string table_name", async () => {
            const mockExecuteSql = jest.fn().mockResolvedValue([
                { table_name: "posts_tags" },
                { table_name: null },
                { table_name: 42 },
                {}
            ]);
            const result = await detectJunctionTables(mockExecuteSql);
            expect([...result]).toEqual(["posts_tags"]);
        });

        it("should handle empty results", async () => {
            const mockExecuteSql = jest.fn().mockResolvedValue([]);
            const result = await detectJunctionTables(mockExecuteSql);
            expect(result.size).toBe(0);
        });
    });

    describe("JUNCTION_TABLES_SQL", () => {
        it("asks for base tables in the public schema whose every column is a foreign key", () => {
            // The definition of a junction table lives in this string and nowhere
            // else, so a silent edit to it is a silent change of meaning.
            const sql = JUNCTION_TABLES_SQL.replace(/\s+/g, " ").trim();
            expect(sql).toContain("FROM information_schema.tables t");
            expect(sql).toContain("t.table_schema = 'public'");
            expect(sql).toContain("t.table_type = 'BASE TABLE'");
            // "no column that is not a foreign-key column" — the double negative
            // is the whole test: dropping the NOT would return every table.
            expect(sql).toContain("AND NOT EXISTS");
            expect(sql).toContain("c.column_name NOT IN");
            expect(sql).toContain("tc.constraint_type = 'FOREIGN KEY'");
            expect(sql).toContain("SELECT t.table_name");
        });
    });
});
