/**
 * The `auth.*` → `rebase.*` move, from the perspective of a project that was
 * written before it.
 *
 * Corabase's RLS helpers used to live in a schema called `auth` — Supabase's name,
 * borrowed for familiarity, and unusable on any database that already had one:
 * `CREATE OR REPLACE FUNCTION auth.uid() RETURNS text` cannot be applied over
 * Supabase's `RETURNS uuid`, and the failure was swallowed. They live in
 * `rebase` now, the one schema Corabase creates.
 *
 * That is a breaking rename of a string users can write by hand, in the one
 * place where getting it wrong fails *open-ended*: a policy that calls a
 * missing function does not fail loudly at compile time, it denies every row at
 * runtime. So the compiler accepts the old spelling and rewrites it, the parser
 * reads it, and the boot warns once. These pin all three.
 */
import { describe, it, expect } from "@jest/globals";
import { policy, rewriteLegacyRlsFunctions, usesLegacyRlsFunctions, rewriteLegacySchemaReferences,
    requalifySchemaReferences, legacySchemaReferences, inCurrentSchema } from "@corabase/types";
import { policyToPostgres } from "./helpers/legacy-policies";
import { sqlToPolicy, findAnonymousGrants } from "../src/util/policy/sqlToPolicy";
import { policyToSecurityRule } from "../src/util/policy/policyToSecurityRule";

describe("rewriteLegacyRlsFunctions", () => {
    it("rewrites all three helpers, in any case", () => {
        expect(rewriteLegacyRlsFunctions("auth.uid()")).toBe("cora.uid()");
        expect(rewriteLegacyRlsFunctions("AUTH.JWT()")).toBe("cora.jwt()");
        expect(rewriteLegacyRlsFunctions("auth.roles( )")).toBe("cora.roles()");
    });

    it("leaves anything that merely looks like them alone", () => {
        // A column, a table, and another schema's function that happens to sit
        // next to the word. Rewriting any of these would corrupt a policy that
        // was correct.
        for (const sql of ["auth_uid", "my_auth.uid()", "authority.uid()", "t.auth", "\"auth\".\"users\".id"]) {
            expect(rewriteLegacyRlsFunctions(sql)).toBe(sql);
        }
    });

    it("detects without rewriting", () => {
        expect(usesLegacyRlsFunctions("owner = auth.uid()")).toBe(true);
        expect(usesLegacyRlsFunctions("owner = cora.uid()")).toBe(false);
        expect(usesLegacyRlsFunctions("auth_uid = 1")).toBe(false);
    });
});

describe("rewriteLegacySchemaReferences (rebase → cora / corabase, cora.<table> → corabase)", () => {
    it("moves every name, not only the helpers: tables to corabase, functions to cora, quoted spellings", () => {
        // Dadaki's rules: a policy over documents that names rebase.document_shares,
        // and one over teams that calls a helper of its own. On a fresh database
        // the old spelling named nothing; on a moved one it bound to a view.
        expect(rewriteLegacySchemaReferences(
            "EXISTS (SELECT 1 FROM rebase.document_shares s WHERE s.user_id = rebase.uid()) OR rebase.owns_team(team_id)"
        )).toBe("EXISTS (SELECT 1 FROM corabase.document_shares s WHERE s.user_id = cora.uid()) OR cora.owns_team(team_id)");
        expect(rewriteLegacySchemaReferences('SELECT 1 FROM "rebase"."team_members"')).toBe('SELECT 1 FROM "corabase"."team_members"');
        expect(rewriteLegacySchemaReferences("REBASE.users")).toBe("corabase.users");
    });

    it("moves a table named through cora (0.40, 0.41) to corabase, and leaves every cora call alone", () => {
        expect(rewriteLegacySchemaReferences("SELECT * FROM corabase.users WHERE id = cora.uid()"))
            .toBe("SELECT * FROM corabase.users WHERE id = cora.uid()");
        expect(rewriteLegacySchemaReferences("EXISTS (SELECT 1 FROM cora.team_members m WHERE m.user_id = cora.uid() AND cora.owns_team(m.team_id))"))
            .toBe("EXISTS (SELECT 1 FROM corabase.team_members m WHERE m.user_id = cora.uid() AND cora.owns_team(m.team_id))");
        // `cora.roles()` is the helper; `corabase.roles` the BaaS catalog's table.
        expect(rewriteLegacySchemaReferences("SELECT name FROM corabase.roles WHERE name = ANY(string_to_array(cora.roles(), ','))"))
            .toBe("SELECT name FROM corabase.roles WHERE name = ANY(string_to_array(cora.roles(), ','))");
        expect(rewriteLegacySchemaReferences('SELECT 1 FROM "corabase"."users"')).toBe('SELECT 1 FROM "corabase"."users"');
        expect(rewriteLegacySchemaReferences("SELECT 'x'::cora.status")).toBe("SELECT 'x'::corabase.status");
    });

    it("tells a column list from an argument list by the word before the name", () => {
        expect(rewriteLegacySchemaReferences("INSERT INTO corabase.users (id, email) VALUES ($1, $2)"))
            .toBe("INSERT INTO corabase.users (id, email) VALUES ($1, $2)");
        expect(rewriteLegacySchemaReferences("CREATE TABLE IF NOT EXISTS cora.notes (id int)"))
            .toBe("CREATE TABLE IF NOT EXISTS corabase.notes (id int)");
        expect(rewriteLegacySchemaReferences("CREATE INDEX i ON corabase.users (email)")).toBe("CREATE INDEX i ON corabase.users (email)");
        expect(rewriteLegacySchemaReferences("ALTER TABLE x ADD FOREIGN KEY (u) REFERENCES corabase.users (id)"))
            .toBe("ALTER TABLE x ADD FOREIGN KEY (u) REFERENCES corabase.users (id)");
        // Calls, and routines named without their arguments, stay.
        for (const sql of ["SELECT * FROM cora.search(1)", "CALL cora.tidy(1)", "GRANT EXECUTE ON FUNCTION cora.owns_team TO x", "DROP FUNCTION cora.g"]) {
            expect(rewriteLegacySchemaReferences(sql)).toBe(sql);
        }
    });

    it("never touches corabase itself", () => {
        for (const sql of ["SELECT * FROM corabase.users", 'SELECT * FROM "corabase"."users"', "SELECT corabase.users.id FROM corabase.users"]) {
            expect(rewriteLegacySchemaReferences(sql)).toBe(sql);
        }
    });

    it("rewrites inside a function body, which is code", () => {
        const body = "CREATE FUNCTION cora.owns_team(t text) RETURNS boolean LANGUAGE sql AS $$ SELECT EXISTS (SELECT 1 FROM rebase.teams WHERE owner = rebase.uid()) $$";
        expect(rewriteLegacySchemaReferences(body)).toBe(
            "CREATE FUNCTION cora.owns_team(t text) RETURNS boolean LANGUAGE sql AS $$ SELECT EXISTS (SELECT 1 FROM corabase.teams WHERE owner = cora.uid()) $$"
        );
    });

    it("leaves literals, comments and names that only contain the word alone", () => {
        for (const sql of [
            "host = 'api.rebase.pro'",
            "note = E'it''s rebase.users \\' still a literal'",
            "-- rebase.users is the old name\nSELECT 1",
            "/* rebase.users */ SELECT 1",
            "myrebase.users",
            "x.rebase.users",
            "rebase_user",
            "\"my.rebase.x\"",
            "rebase"
        ]) {
            expect(rewriteLegacySchemaReferences(sql)).toBe(sql);
        }
    });

    it("lists what it rewrites, once each, for the warning", () => {
        expect(legacySchemaReferences("rebase.uid() = owner AND rebase.owns_team(t) AND rebase.uid() IS NOT NULL"))
            .toEqual(["rebase.uid", "rebase.owns_team"]);
        expect(legacySchemaReferences("cora.uid() = owner")).toEqual([]);
        expect(legacySchemaReferences("SELECT * FROM cora.users u JOIN cora.users v ON cora.uid() = u.id")).toEqual(["cora.users"]);
    });

    it("is what the compiler applies to raw rules", () => {
        expect(policyToPostgres(policy.raw("EXISTS (SELECT 1 FROM rebase.team_members m WHERE m.team_id = {id})")))
            .not.toContain("rebase.");
    });
});

describe("requalifySchemaReferences (function bodies the table move rewrites)", () => {
    it("moves only the names it is given, and never a call", () => {
        const def = "CREATE OR REPLACE FUNCTION cora.enqueue(p text) RETURNS void LANGUAGE sql AS $function$ " +
            "INSERT INTO corabase.jobs (payload) VALUES (p); SELECT cora.notify(); SELECT * FROM cora.other $function$";
        expect(requalifySchemaReferences(def, "cora", "corabase", new Set(["jobs"]))).toBe(
            "CREATE OR REPLACE FUNCTION cora.enqueue(p text) RETURNS void LANGUAGE sql AS $function$ " +
            "INSERT INTO corabase.jobs (payload) VALUES (p); SELECT cora.notify(); SELECT * FROM cora.other $function$"
        );
    });

    it("goes back the same way, and matches a quoted name as the catalogue spells it", () => {
        expect(requalifySchemaReferences('SELECT * FROM corabase."Notes", corabase.notes', "corabase", "cora", new Set(["Notes"])))
            .toBe('SELECT * FROM cora."Notes", corabase.notes');
    });

    it("leaves a name inside a string literal, which the view still answers", () => {
        const sql = "SELECT to_regclass('corabase.jobs'), count(*) FROM corabase.jobs";
        expect(requalifySchemaReferences(sql, "cora", "corabase", new Set(["jobs"]))).toBe("SELECT to_regclass('corabase.jobs'), count(*) FROM corabase.jobs");
    });
});

describe("inCurrentSchema (application SQL)", () => {
    it("rewrites a table named through cora, and warns once", () => {
        const warnings: string[] = [];
        const statement = "SELECT count(*) FROM cora.users WHERE id <> cora.uid() AND $1::int > 0";
        expect(inCurrentSchema(statement, m => warnings.push(m))).toBe("SELECT count(*) FROM corabase.users WHERE id <> cora.uid() AND $1::int > 0");
        expect(inCurrentSchema(statement, m => warnings.push(m))).toBe("SELECT count(*) FROM corabase.users WHERE id <> cora.uid() AND $1::int > 0");
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("cora.users");
    });

    it("leaves a query that only calls the helpers alone, and silent", () => {
        const warnings: string[] = [];
        const sql = "SELECT cora.uid(), cora.roles(), cora.jwt() ->> 'sub'";
        expect(inCurrentSchema(sql, m => warnings.push(m))).toBe(sql);
        expect(warnings).toEqual([]);
    });

    it("rewrites app SQL and warns once per statement, naming what it rewrote", () => {
        const warnings: string[] = [];
        const warn = (message: string) => warnings.push(message);
        const statement = "SELECT id, email FROM rebase.users WHERE id = $1";
        expect(inCurrentSchema(statement, warn)).toBe("SELECT id, email FROM corabase.users WHERE id = $1");
        expect(inCurrentSchema(statement, warn)).toBe("SELECT id, email FROM corabase.users WHERE id = $1");
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("rebase.users");
    });

    it("leaves SQL that does not name the old schema untouched, and silent", () => {
        const warnings: string[] = [];
        for (const sql of ["SELECT 1", "SELECT 'rebase.users' AS label", "SELECT * FROM corabase.users"]) {
            expect(inCurrentSchema(sql, m => warnings.push(m))).toBe(sql);
        }
        expect(warnings).toEqual([]);
    });
});

describe("the compiler accepts a pre-1.0 raw rule", () => {
    it("emits the current spelling from raw SQL written against the old one", () => {
        const compiled = policyToPostgres(policy.raw("owner_id = auth.uid()"));
        expect(compiled).toBe("owner_id = cora.uid()");
    });

    it("still substitutes {column} placeholders around it", () => {
        const compiled = policyToPostgres(
            policy.raw("{ownerId} = auth.uid()"),
            { slug: "posts", table: "posts", name: "Posts", properties: { ownerId: { type: "string", columnName: "owner_id" } } }
        );
        expect(compiled).toContain("owner_id");
        expect(compiled).toContain("cora.uid()");
        expect(compiled).not.toContain("auth.uid()");
    });

    it("compiles structured rules to the new spelling regardless", () => {
        // These never carried a schema name — they are the reason the structured
        // helpers exist, and the migration costs their users nothing.
        expect(policyToPostgres(policy.serverContext())).toBe("(SELECT cora.uid() IS NULL)");
        expect(policyToPostgres(policy.rolesOverlap(["admin"])))
            .toBe("(SELECT string_to_array(cora.roles(), ',') && ARRAY['admin'])");
    });
});

describe("the parser reads policies written by an older release", () => {
    it("recognises a legacy roles-overlap body as a structured rule", () => {
        // Read back out of a live database that has not been recompiled yet. If
        // this fell through to `raw`, the Studio would badge Corabase's own
        // policies as hand-written drift.
        const parsed = sqlToPolicy("string_to_array(auth.roles(), ',') && ARRAY['admin']");
        expect(parsed).toEqual(policy.rolesOverlap(["admin"]));
    });

    it("recognises a legacy uid comparison", () => {
        const parsed = sqlToPolicy("owner_id = auth.uid()");
        expect(parsed).toEqual(policy.compare(policy.field("owner_id"), "eq", policy.authUid()));
    });

    it("normalises the spelling even when it falls through to raw", () => {
        // Unparseable as a structured rule, so it is stored verbatim — and
        // "verbatim" has to mean the current spelling, or editing a legacy
        // policy in the Studio would write back a call to a dropped function.
        const parsed = sqlToPolicy("something_unparseable(auth.uid(), x) > 3");
        expect(parsed.kind).toBe("raw");
        expect((parsed as { sql: string }).sql).toContain("cora.uid()");
        expect((parsed as { sql: string }).sql).not.toContain("auth.uid()");
    });

    it("normalises what the table importer copies out of the catalogue", () => {
        // The importer reads `pg_policies` and writes the result into the
        // project's own config. That is the one path where a legacy spelling
        // does not just get read — it gets *authored*, into a file the user then
        // owns, and every boot afterwards warns about a rule they never typed.
        const rule = policyToSecurityRule({
            policyname: "posts_owner_select",
            roles: ["authenticated"],
            cmd: "SELECT",
            qual: "author_id = auth.uid()",
            with_check: "author_id = auth.uid()"
        });
        expect(rule).toMatchObject({ using: "author_id = cora.uid()", withCheck: "author_id = cora.uid()" });
    });

    it("still flags the anonymous tautology in a legacy body", () => {
        // The security check must not stop recognising a dangerous clause just
        // because the framework renamed a function.
        const risks = findAnonymousGrants(policy.raw("auth.uid() IS NOT NULL"));
        expect(risks).toHaveLength(1);
        expect(risks[0].pattern).toBe("uid-not-null");
    });
});
