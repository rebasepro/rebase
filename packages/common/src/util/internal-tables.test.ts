import {
    AUTH_USERS_TABLE,
    CORABASE_INTERNAL_TABLES,
    withheldTablesIn,
    CORABASE_USER_ROLE,
    revokeInternalTableAccess,
    revokeInternalTableSql
} from "./internal-tables";

/**
 * The privilege boundary around Corabase's own tables.
 *
 * This module is the only thing keeping `cora_user` away from refresh-token
 * hashes, TOTP secrets and API keys, and until now nothing tested it. Its
 * failure mode is the quiet kind: `revokeInternalTableAccess` swallows every
 * error into an `onError` callback, so a revoke that fails on all twenty tables
 * produces a boot that looks completely normal.
 *
 * The list membership assertions matter as much as the SQL ones. A table
 * revoked at creation but missing from `CORABASE_INTERNAL_TABLES` is stranded on
 * every database provisioned before that revoke shipped — the boot-time sweep
 * in `ensureAppRole` iterates this list and nothing else can repair an
 * already-granted table.
 */
describe("internal table access", () => {

    // ─── The list itself ─────────────────────────────────────────────────────

    describe("CORABASE_INTERNAL_TABLES", () => {

        it("covers every table a creator revokes at creation time", () => {
            // Kept in sync by hand with the `revokeInternalTableSql` call sites.
            // A creation-time revoke fires once, on the boot that first makes
            // the table; only the sweep can fix a database that predates it.
            const revokedAtCreation = [
                "api_keys",
                "branches",
                "channel_cursors",
                "channel_messages",
                "channel_presence",
                "cron_claims",
                "cron_job_state",
                "cron_logs",
                "entity_history",
                "idempotency_keys",
                "jobs",
                "rate_limit_hits",
                "ui_preferences"
            ];

            const missing = revokedAtCreation.filter((table) => !CORABASE_INTERNAL_TABLES.includes(table));
            expect(missing).toEqual([]);
        });

        it("holds the auth tables whose rows no end user may ever address", () => {
            for (const table of [
                "refresh_tokens",
                "password_reset_tokens",
                "magic_link_tokens",
                "mfa_factors",
                "mfa_challenges",
                "recovery_codes",
                "user_identities"
            ]) {
                expect(CORABASE_INTERNAL_TABLES).toContain(table);
            }
        });

        it("leaves `users` out, because revoking there breaks sign-in", () => {
            // The auth user table is also a collection: RLS enabled, policies
            // applied, and users read their own row through it.
            expect(CORABASE_INTERNAL_TABLES).not.toContain("users");
        });

        it("has no duplicates", () => {
            expect(new Set(CORABASE_INTERNAL_TABLES).size).toBe(CORABASE_INTERNAL_TABLES.length);
        });
    });

    // ─── The statement ───────────────────────────────────────────────────────

    describe("revokeInternalTableSql", () => {

        it("revokes every privilege from each request role", () => {
            const sql = revokeInternalTableSql("corabase", "refresh_tokens");

            expect(sql).toContain(`format('REVOKE ALL ON "corabase"."refresh_tokens" FROM %I', request_role)`);
            expect(sql).toContain("FOREACH request_role IN ARRAY request_roles");
        });

        it("reads the request roles the database recorded, and falls back to the default", () => {
            // A project may run its requests as another role (rls.requestRole);
            // every store revokes on its own tables without being told which.
            const sql = revokeInternalTableSql("corabase", "refresh_tokens");

            expect(sql).toContain(`WHERE key IN ('request_roles', 'legacy_request_roles')`);
            expect(sql).toContain(`to_regclass('"corabase"."schema_meta"') IS NOT NULL`);
            // Nothing recorded: the default and the pre-0.40 default, which a
            // moved database leaves holding its grants.
            expect(sql).toContain(`COALESCE(request_roles, ARRAY['${CORABASE_USER_ROLE}', 'rebase_user'])`);
        });

        it("guards on the role existing, so an unprivileged install is a no-op", () => {
            // A bare REVOKE naming a missing role is an error, not a no-op, and
            // it would abort the boot it runs in.
            const sql = revokeInternalTableSql("corabase", "api_keys");

            expect(sql).toContain("SELECT 1 FROM pg_roles WHERE rolname = request_role");
        });

        it("tolerates a table that does not exist yet", () => {
            // `cron_logs` never appears in a project with no cron jobs.
            expect(revokeInternalTableSql("corabase", "cron_logs")).toContain("to_regclass");
        });

        it("skips a table with RLS enabled, because that is somebody's collection", () => {
            // The names in the list are unqualified and the boot sweep applies
            // them to every project schema, so `public.jobs` — a job board's
            // vacancies — was being revoked on every boot by the entry meant for
            // `corabase.jobs`, the background queue. RLS is what tells them apart:
            // collections have it, framework tables do not.
            const sql = revokeInternalTableSql("public", "jobs");

            expect(sql).toContain("relrowsecurity");
            expect(sql).toMatch(/OR \(SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass\('"public"\."jobs"'\)\) THEN\s+RETURN;/);
        });

        it("is a single statement, for handles that reject multi-statement strings", () => {
            // The semicolons inside the block are PL/pgSQL's, not the protocol's:
            // what matters is that the whole string is one dollar-quoted DO,
            // opened once and closed at the very end.
            const sql = revokeInternalTableSql("corabase", "jobs");

            expect(sql.startsWith("DO $cora_revoke$")).toBe(true);
            expect(sql.endsWith("$cora_revoke$;")).toBe(true);
            expect(sql.split("$cora_revoke$")).toHaveLength(3);
        });

        it("refuses to interpolate an unsafe identifier", () => {
            expect(() => revokeInternalTableSql("corabase", 'x"; DROP TABLE users; --')).toThrow(/unsafe table name/);
            expect(() => revokeInternalTableSql('pub"lic', "api_keys")).toThrow(/unsafe schema name/);
        });
    });

    // ─── The sweep ───────────────────────────────────────────────────────────

    describe("revokeInternalTableAccess", () => {

        it("withholds the auth user table in `corabase` when nothing guards it, and nowhere else", async () => {
            // Registered, the users collection has RLS, and the revoke skips it.
            // Unregistered, RLS was off and caller SQL read every password hash.
            expect(withheldTablesIn("corabase")).toContain(AUTH_USERS_TABLE.table);
            expect(withheldTablesIn("public")).not.toContain("users");
            expect(CORABASE_INTERNAL_TABLES).not.toContain("users");
            const executed: string[] = [];
            await revokeInternalTableAccess(async (sql) => { executed.push(sql); }, "corabase");
            expect(executed.some(sql => sql.includes('to_regclass(\'"corabase"."users"\') IS NULL'))).toBe(true);
        });

        it("withholds the MCP OAuth tables in `corabase` whether or not MCP is on, and claims no project's table of that name", async () => {
            // The MCP store revoked them only on a boot with MCP on; a boot with
            // it off granted the request role every client secret and token.
            const mcp = ["oauth_clients", "oauth_authorization_codes", "oauth_refresh_tokens", "oauth_consents", "mcp_confirmations"];
            for (const table of mcp) {
                expect(withheldTablesIn("corabase")).toContain(table);
                expect(withheldTablesIn("public")).not.toContain(table);
            }
            const executed: string[] = [];
            await revokeInternalTableAccess(async (sql) => { executed.push(sql); }, "corabase");
            for (const table of mcp) expect(executed.some((sql) => sql.includes(`"corabase"."${table}"`))).toBe(true);
        });

        it("issues one statement per internal table", async () => {
            const executed: string[] = [];

            await revokeInternalTableAccess(async (sql) => { executed.push(sql); }, "corabase");

            expect(executed).toHaveLength(withheldTablesIn("corabase").length);
            for (const table of CORABASE_INTERNAL_TABLES) {
                expect(executed.some((sql) => sql.includes(`"corabase"."${table}"`))).toBe(true);
            }
        });

        it("reports a failure rather than swallowing it", async () => {
            // The whole risk: an onError that no caller wires up turns twenty
            // failed revokes into a silent, apparently-clean boot.
            const seen: string[] = [];

            await revokeInternalTableAccess(
                async (sql) => {
                    if (sql.includes('"corabase"."refresh_tokens"')) throw new Error("permission denied");
                },
                "corabase",
                { onError: (table) => seen.push(table) }
            );

            expect(seen).toEqual(["refresh_tokens"]);
        });

        it("keeps going after one table fails", async () => {
            const executed: string[] = [];

            await revokeInternalTableAccess(
                async (sql) => {
                    executed.push(sql);
                    if (sql.includes("user_identities")) throw new Error("not the owner");
                },
                "corabase",
                { onError: () => undefined }
            );

            // A connection that does not own one table must not strand the rest.
            expect(executed).toHaveLength(withheldTablesIn("corabase").length);
        });

        it("honours an explicit table list", async () => {
            const executed: string[] = [];

            await revokeInternalTableAccess(
                async (sql) => { executed.push(sql); },
                "corabase",
                { tables: ["api_keys"] }
            );

            expect(executed).toHaveLength(1);
            expect(executed[0]).toContain('"corabase"."api_keys"');
        });
    });
});
