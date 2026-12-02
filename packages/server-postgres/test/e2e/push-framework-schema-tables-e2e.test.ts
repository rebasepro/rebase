/**
 * E2E: `cora db push` manages the app's tables in the framework schema.
 *
 * An app table declared `schema: "rebase"` or `schema: "cora"` (both read as
 * `corabase`) lives beside the framework's own tables. Atlas used to be told
 * to leave the framework schema alone wholesale, so a changed column type, a
 * dropped column or a changed default on such a table was skipped while the
 * push reported "Schema is synced". Asserted here, with the real Atlas binary
 * on a real Postgres:
 *
 * - a fresh database: the push creates the table in `corabase`; a retype, a
 *   dropped column and a changed default are applied; a second push is synced;
 * - every framework object in `corabase` (tables and their rows, columns,
 *   types, triggers, sequences, views) and in `cora` (functions, compatibility
 *   views) is exactly what it was;
 * - a database moved from `rebase` (the compatibility views around the
 *   table), and one the push itself moves: the change lands, the views come
 *   back over the new shape, and nothing else in the compatibility schema
 *   moves;
 * - the auth users table stays the framework's: the push leaves it alone and
 *   says what it did not apply.
 *
 * Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import pg from "pg";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { moveLegacySchema } from "../../src/schema/legacy-schema.js";
import type { RawSqlRunner } from "../../src/security/rls-enforcement.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "../..");
const monorepoRoot = path.resolve(pkgRoot, "../..");
const cliScript = path.join(pkgRoot, "src", "cli.ts");

/** The app table before the change: in the framework's schema by its old name. */
const NOTES_V1 = `import { col, defineTable } from "@corabase/server/schema";

export const notes = defineTable("notes", {
    schema: "rebase",
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        title: col.varchar({ length: 50 }),
        gone: col.text(),
        status: col.text().default("draft")
    },
    rls: "admin-only"
});
`;

/** After: `title` retyped, `gone` dropped, `status`'s default changed. */
const NOTES_V2 = `import { col, defineTable } from "@corabase/server/schema";

export const notes = defineTable("notes", {
    schema: "rebase",
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        title: col.text(),
        status: col.text().default("open")
    },
    rls: "admin-only"
});
`;

/** A table spelled with the new name, beside the old one. */
const LINKS = `import { col, defineTable } from "@corabase/server/schema";

export const links = defineTable("links", {
    schema: "cora",
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        url: col.text().notNull()
    },
    rls: "admin-only"
});
`;

const INDEX = "export { notes } from \"./notes\";\nexport { links } from \"./links\";\n";

/** A database 0.39 left: the stamp, the users and their tokens, and the app's `notes` in `rebase`. */
const LEGACY = `
    CREATE SCHEMA rebase;
    CREATE TABLE rebase.schema_meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now() NOT NULL);
    INSERT INTO rebase.schema_meta (key, value) VALUES ('auth_schema_version', '2');
    CREATE TABLE rebase.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, display_name varchar(100));
    CREATE TABLE rebase.refresh_tokens (id text PRIMARY KEY, uid uuid REFERENCES rebase.users(id));
    CREATE TABLE rebase.notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title varchar(50), gone text, status text DEFAULT 'draft');
    CREATE TABLE rebase.links (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), url text NOT NULL);
    INSERT INTO rebase.users (email, display_name) VALUES ('ada@example.com', 'Ada');
    INSERT INTO rebase.notes (title, gone) VALUES ('first', 'bye');
`;

/**
 * Framework objects of every kind a push could reach in `corabase` and `cora`,
 * made by hand beside the ones auth makes: a table off the internal list with
 * its own enum and sequence, a table on it with rows, a function (in `cora`,
 * where the functions live), a trigger on a framework table, an enum nothing
 * uses, a view.
 */
const FRAMEWORK_EXTRAS = `
    CREATE TYPE corabase.delivery_state AS ENUM ('queued', 'sent');
    CREATE TYPE corabase.retired_kind AS ENUM ('a', 'b');
    CREATE SEQUENCE corabase.delivery_numbers START 100;
    CREATE TABLE corabase.webhook_deliveries (
        id bigint PRIMARY KEY DEFAULT nextval('corabase.delivery_numbers'),
        state corabase.delivery_state NOT NULL DEFAULT 'queued',
        body varchar(20)
    );
    CREATE INDEX webhook_deliveries_state ON corabase.webhook_deliveries (state);
    INSERT INTO corabase.webhook_deliveries (body) VALUES ('one'), ('two');
    CREATE TABLE IF NOT EXISTS corabase.cron_logs (id serial PRIMARY KEY, job text, note varchar(10));
    INSERT INTO corabase.cron_logs (job, note) VALUES ('nightly', 'ok');
    CREATE FUNCTION cora.delivery_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.body := lower(NEW.body); RETURN NEW; END $$;
    CREATE TRIGGER webhook_deliveries_touch BEFORE INSERT ON corabase.webhook_deliveries FOR EACH ROW EXECUTE FUNCTION cora.delivery_touch();
    CREATE VIEW corabase.recent_deliveries AS SELECT id, state FROM corabase.webhook_deliveries;
`;

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return (await client.query(text)).rows;
    } finally {
        await client.end();
    }
}

async function onSession<T>(url: string, work: (run: RawSqlRunner) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return await work(async (text) => (await client.query(text)).rows);
    } finally {
        await client.end();
    }
}

/**
 * Everything in `schema` except the named tables (and their columns,
 * constraints, indexes, triggers): every relation with its columns, row count,
 * constraints, indexes and triggers; every type and function; every sequence.
 */
async function schemaSnapshot(url: string, schema: string, except: readonly string[]): Promise<unknown> {
    const skip = `ARRAY[${except.map((name) => `'${name}'`).join(", ") || "''"}]::text[]`;
    const relations = await query(url, `
        SELECT c.relname AS name, c.relkind AS kind,
               (SELECT json_agg(json_build_object('column', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
                       'notnull', a.attnotnull, 'default', pg_get_expr(d.adbin, d.adrelid)) ORDER BY a.attnum)
                FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
               (SELECT json_agg(pg_get_constraintdef(k.oid) ORDER BY k.conname) FROM pg_constraint k WHERE k.conrelid = c.oid) AS constraints,
               (SELECT json_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid::regclass::text) FROM pg_index i WHERE i.indrelid = c.oid) AS indexes,
               (SELECT json_agg(t.tgname || ' ' || pg_get_triggerdef(t.oid) ORDER BY t.tgname) FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AS triggers,
               CASE WHEN c.relkind = 'v' THEN pg_get_viewdef(c.oid) END AS view
        FROM pg_class c
        WHERE c.relnamespace = to_regnamespace('${schema}') AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
          AND NOT (c.relname = ANY(${skip}))
          AND NOT EXISTS (SELECT 1 FROM pg_depend d JOIN pg_class o ON o.oid = d.refobjid
                          WHERE d.objid = c.oid AND d.deptype = 'a' AND c.relkind = 'S' AND o.relname = ANY(${skip}))
        ORDER BY c.relname`);
    const counts: Record<string, unknown> = {};
    for (const relation of relations.filter((r) => r.kind === "r")) {
        const [row] = await query(url, `SELECT count(*)::int AS n FROM "${schema}"."${String(relation.name)}"`);
        counts[String(relation.name)] = row.n;
    }
    const types = await query(url, `
        SELECT t.typname AS name, t.typtype AS kind,
               (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) AS labels
        FROM pg_type t
        WHERE t.typnamespace = to_regnamespace('${schema}') AND t.typtype IN ('e', 'd', 'r')
        ORDER BY t.typname`);
    const functions = await query(url, `
        SELECT p.proname AS name, pg_get_functiondef(p.oid) AS definition
        FROM pg_proc p WHERE p.pronamespace = to_regnamespace('${schema}') ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)`);
    return { relations,
counts,
types,
functions };
}

/** The framework's two schemas, the app's own tables aside: `corabase` (the tables) and `cora` (the functions and compatibility views). */
async function frameworkSnapshot(url: string): Promise<unknown> {
    return {
        corabase: await schemaSnapshot(url, "corabase", ["notes", "links"]),
        cora: await schemaSnapshot(url, "cora", ["notes", "links"])
    };
}

async function notesShape(url: string): Promise<Record<string, unknown>> {
    const rows = await query(url, `
        SELECT a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type, pg_get_expr(d.adbin, d.adrelid) AS "default"
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = 'corabase.notes'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`);
    return Object.fromEntries(rows.map((row) => [String(row.column), { type: row.type,
default: row.default }]));
}

const NOTES_AFTER = {
    id: { type: "uuid",
default: "gen_random_uuid()" },
    title: { type: "text",
default: null },
    status: { type: "text",
default: "'open'::text" }
};

describe("cora db push and the app's tables in the framework schema (E2E)", () => {
    let container: PgContainer;
    let base: string;

    beforeAll(async () => {
        container = await startPgContainer();
        base = fs.mkdtempSync(path.join(os.tmpdir(), "cora-push-framework-schema-"));
    }, 120_000);

    afterAll(async () => {
        if (container) await stopPgContainer(container.containerName);
        if (base) fs.rmSync(base, { recursive: true,
force: true });
    }, 60_000);

    async function database(name: string, sql?: string): Promise<string> {
        await query(container.connectionString, `CREATE DATABASE ${name}`);
        const url = new URL(container.connectionString);
        url.pathname = `/${name}`;
        if (sql) await query(url.toString(), sql);
        return url.toString();
    }

    /** A project's backend/ with these schema files; returns the schema dir. */
    function project(name: string, files: Record<string, string>): string {
        const backendDir = path.join(base, name, "backend");
        const schemaDir = path.join(backendDir, "schema");
        fs.mkdirSync(schemaDir, { recursive: true });
        fs.writeFileSync(path.join(backendDir, "package.json"), JSON.stringify({ name: `e2e-${name}`,
type: "module" }));
        writeSchema(schemaDir, files);
        return schemaDir;
    }

    function writeSchema(schemaDir: string, files: Record<string, string>): void {
        for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(schemaDir, file), text);
    }

    async function push(schemaDir: string, url: string, extra: string[] = []) {
        const env = { ...process.env } as Record<string, string>;
        for (const key of Object.keys(env)) if (/^(npm_|PNPM_|pnpm_|NPM_)/i.test(key)) delete env[key];
        env.DATABASE_URL = url;
        // Workspace packages from source: a worktree has no `dist`.
        env.TSX_TSCONFIG_PATH = path.join(monorepoRoot, "tsconfig.typecheck.json");
        const run = await execa(
            path.join(monorepoRoot, "node_modules", ".bin", "tsx"),
            [cliScript, "db", "push", "--schema-dir", schemaDir, ...extra],
            { cwd: path.dirname(schemaDir),
env,
reject: false,
stdin: "ignore",
all: true }
        );
        expect(run.exitCode, run.all).toBe(0);
        return run.all ?? "";
    }

    it("a fresh database: creates the tables in corabase, applies a retype, a dropped column and a changed default, and leaves every framework object alone", async () => {
        const url = await database("fresh");
        const schemaDir = project("fresh", { "notes.ts": NOTES_V1,
"links.ts": LINKS,
"index.ts": INDEX });

        await push(schemaDir, url);
        expect(Object.keys(await notesShape(url))).toEqual(["id", "title", "gone", "status"]);
        const [links] = await query(url, "SELECT to_regclass('corabase.links') IS NOT NULL AS made");
        expect(links.made).toBe(true);
        await query(url, `INSERT INTO corabase.notes (title, gone) VALUES ('first', 'bye'); ${FRAMEWORK_EXTRAS}`);
        const framework = await frameworkSnapshot(url);

        writeSchema(schemaDir, { "notes.ts": NOTES_V2 });
        const plan = await push(schemaDir, url, ["--dry-run"]);
        expect(plan).toMatch(/ALTER TABLE "corabase"\."notes"/);
        expect(plan).not.toMatch(/"corabase"\."(?!notes)\w+"/);
        expect(plan).not.toMatch(/"cora"\./);

        const applied = await push(schemaDir, url, ["--allow-destructive"]);
        expect(applied).not.toContain("Schema is synced");
        expect(await notesShape(url)).toEqual(NOTES_AFTER);
        const [note] = await query(url, "SELECT title, status FROM corabase.notes");
        expect(note).toEqual({ title: "first",
status: "draft" });
        expect(await frameworkSnapshot(url)).toEqual(framework);

        const again = await push(schemaDir, url);
        expect(again).toContain("Schema is synced");
        expect(await frameworkSnapshot(url)).toEqual(framework);
    }, 300_000);

    it("a moved database: the change lands under the compatibility views, which come back over the new shape, and the compatibility schema is otherwise untouched", async () => {
        const url = await database("moved", LEGACY);
        await onSession(url, (run) => moveLegacySchema(run));
        const schemaDir = project("moved", { "notes.ts": NOTES_V1,
"links.ts": LINKS,
"index.ts": INDEX });
        // The first push brings the database to what this release's push
        // leaves (auth tables, roles, policies); the snapshots are taken after.
        await push(schemaDir, url);
        await query(url, `${FRAMEWORK_EXTRAS}
            CREATE TABLE rebase.kept (id int PRIMARY KEY, note varchar(10));
            INSERT INTO rebase.kept VALUES (1, 'mine');
            CREATE FUNCTION rebase.mine() RETURNS int LANGUAGE sql AS 'SELECT 1';`);
        const framework = await frameworkSnapshot(url);
        const compat = await schemaSnapshot(url, "rebase", ["notes"]);

        writeSchema(schemaDir, { "notes.ts": NOTES_V2 });
        await push(schemaDir, url, ["--allow-destructive"]);
        expect(await notesShape(url)).toEqual(NOTES_AFTER);
        const [view] = await query(url, "SELECT title, status FROM rebase.notes");
        expect(view).toEqual({ title: "first",
status: "draft" });
        for (const schema of ["rebase", "cora"]) {
            const viewColumns = await query(url, `SELECT column_name FROM information_schema.columns
                WHERE table_schema = '${schema}' AND table_name = 'notes' ORDER BY ordinal_position`);
            expect(viewColumns.map((row) => row.column_name), schema).toEqual(["id", "title", "status"]);
        }
        expect(await frameworkSnapshot(url)).toEqual(framework);
        expect(await schemaSnapshot(url, "rebase", ["notes"])).toEqual(compat);

        expect(await push(schemaDir, url)).toContain("Schema is synced");
    }, 300_000);

    it("a database still on rebase: the push moves it first, then applies the change", async () => {
        const url = await database("legacy", LEGACY);
        const schemaDir = project("legacy", { "notes.ts": NOTES_V2,
"links.ts": LINKS,
"index.ts": INDEX });

        // Planned against the database as it is: nothing in the compatibility
        // schema, and the plan for `cora` is the moved database's to show.
        const plan = await push(schemaDir, url, ["--dry-run"]);
        expect(plan).toContain("the real push moves it to cora, and its tables to corabase, first");
        expect(plan).not.toMatch(/DROP (?:TABLE|SCHEMA|TYPE)/);

        await push(schemaDir, url, ["--allow-destructive"]);
        expect(await notesShape(url)).toEqual(NOTES_AFTER);
        const [view] = await query(url, "SELECT title, status FROM rebase.notes");
        expect(view).toEqual({ title: "first",
status: "draft" });
        const [user] = await query(url, "SELECT email FROM corabase.users");
        expect(user.email).toBe("ada@example.com");
        expect(await push(schemaDir, url)).toContain("Schema is synced");
    }, 300_000);

    it("the auth users table stays the framework's: untouched, and the push says what it did not apply", async () => {
        const url = await database("users_table");
        const template = fs.readFileSync(path.join(monorepoRoot, "packages", "cli", "templates", "template", "backend", "schema", "users.ts"), "utf8");
        const withColumns = (extra: string) => template.replace("pendingEmail: col.text(),", `pendingEmail: col.text(),\n        ${extra}`);
        const index = `${INDEX}export { users } from "./users";\n`;
        const schemaDir = project("users-table", { "notes.ts": NOTES_V1,
"links.ts": LINKS,
"users.ts": withColumns("nickname: col.text(),"),
"index.ts": index });

        // A fresh database: auth creates the table after Atlas, so there is
        // nothing to say yet. Then the column the app added, as a boot adds it.
        expect(await push(schemaDir, url)).not.toMatch(/corabase\.users\.nickname/);
        expect(await push(schemaDir, url)).toMatch(/corabase\.users\.nickname: declared, not in the database yet/);
        await query(url, "ALTER TABLE corabase.users ADD COLUMN nickname text");
        expect(await push(schemaDir, url)).not.toMatch(/corabase\.users\.nickname/);
        const before = await frameworkSnapshot(url);

        // Retyped, and another added: neither is the push's to apply.
        writeSchema(schemaDir, { "users.ts": withColumns("nickname: col.integer(),\n        bio: col.text(),") });
        const plan = await push(schemaDir, url, ["--dry-run"]);
        expect(plan).not.toMatch(/"corabase"\."users"/);
        expect(plan).toMatch(/corabase\.users\.nickname: declared INTEGER, text in the database/);
        const output = await push(schemaDir, url);
        expect(output).toMatch(/corabase\.users\.nickname: declared INTEGER, text in the database/);
        expect(output).toMatch(/corabase\.users\.bio: declared, not in the database yet/);
        expect(await frameworkSnapshot(url)).toEqual(before);
    }, 300_000);
});
