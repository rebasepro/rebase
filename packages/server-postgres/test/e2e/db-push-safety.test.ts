/**
 * E2E test for `rebase db push`'s destructive-change safety gate.
 *
 * The highest silent-data-loss risk in the product was `db push` running
 * `atlas schema apply --auto-approve` with no confirmation — a removed field
 * compiles to `DROP COLUMN` and the column (and its data) vanish. This proves
 * the gate end-to-end against a real Postgres:
 *
 *   1. push a table WITH a `note` column             → column created
 *   2. remove the field, push non-interactively      → REFUSED, column survives
 *   3. push again with --allow-destructive            → column dropped
 *
 * Requires Docker. Spins up a throwaway Postgres container and tears it down.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import pg from "pg";
import { fileURLToPath } from "url";
import { execa } from "execa";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, "../..");     // packages/server-postgres
const monorepoRoot = path.resolve(pkgRoot, "../..");  // repo root

/** The `tasks` table; `withNote` toggles the destructive column. */
function tasksTableTs(withNote: boolean): string {
    const note = withNote ? "        note: col.text(),\n" : "";
    return `import { col, defineTable } from "@rebasepro/types";

export const tasks = defineTable("tasks", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        title: col.text().notNull(),
${note}        done: col.boolean()
    },
    rls: "admin-only"
});
`;
}

/** `backend/schema/index.ts` exporting the named tables. */
function schemaIndex(...names: string[]): string {
    return names.map(n => `export { ${n} } from "./${n}";`).join("\n") + "\n";
}

/**
 * A table whose column TYPES move between pushes. `rating` is
 * `numeric(precision, scale)`; `nickname` is a `varchar(max)` that a search
 * block reads, so retyping it collides with the generated search column.
 */
function pricesTableTs(opts: { precision: number; scale: number; nicknameMax: number; ratingRequired?: boolean }): string {
    return `import { col, defineTable } from "@rebasepro/types";

export const prices = defineTable("prices", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        nickname: col.varchar({ length: ${opts.nicknameMax} }),
        rating: col.numeric({ precision: ${opts.precision}, scale: ${opts.scale} })${opts.ratingRequired ? ".notNull()" : ""}
    },
    rls: "admin-only",
    search: { fields: [{ path: "nickname", weight: "A" }] }
});
`;
}

/**
 * A table whose policy reads `owner_id`, so retyping `owner_id` is refused by
 * Postgres ("cannot alter type of a column used in a policy definition")
 * unless the policy is out of the way for the length of the ALTER.
 */
function notesTableTs(ownerType: "varchar" | "text" | "integer"): string {
    const owner = ownerType === "varchar" ? "col.varchar({ length: 64 })" : ownerType === "text" ? "col.text()" : "col.integer()";
    return `import { col, defineTable } from "@rebasepro/types";

export const notes = defineTable("notes", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        owner_id: ${owner}.notNull(),
        body: col.text()
    },
    rls: [
        {
            name: "notes_owner",
            operation: "all",
            mode: "permissive",
            using: "(owner_id::text = current_setting('app.uid', true))",
            withCheck: "(owner_id::text = current_setting('app.uid', true))"
        }
    ]
});
`;
}

function cleanEnv(connectionString: string): Record<string, string> {
    const env = { ...process.env } as Record<string, string>;
    for (const key of Object.keys(env)) {
        if (/^(npm_|PNPM_|pnpm_|NPM_)/i.test(key)) delete env[key];
    }
    env.DATABASE_URL = connectionString;
    // The schema modules import `@rebasepro/types` from outside the workspace;
    // the typecheck config maps every `@rebasepro/*` onto source, so the driver
    // and the modules share one copy of the builders.
    env.TSX_TSCONFIG_PATH = path.join(monorepoRoot, "tsconfig.typecheck.json");
    return env;
}

describe("db push destructive-change gate E2E", () => {
    let container: PgContainer;
    let dbClient: pg.Client;
    let workDir: string;
    let schemaDir: string;
    let env: Record<string, string>;
    const cliScript = path.join(pkgRoot, "src", "cli.ts");

    beforeAll(async () => {
        container = await startPgContainer();

        let attempts = 0;
        while (attempts < 10) {
            try {
                dbClient = new pg.Client({ connectionString: container.connectionString });
                await dbClient.connect();
                break;
            } catch {
                if (++attempts === 10) throw new Error("Could not connect to Postgres after retries");
                await new Promise((r) => setTimeout(r, 1000));
            }
        }

        const base = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-push-safety-"));
        workDir = path.join(base, "backend");
        schemaDir = path.join(workDir, "schema");
        fs.mkdirSync(schemaDir, { recursive: true });
        fs.writeFileSync(
            path.join(workDir, "package.json"),
            JSON.stringify({ name: "e2e-push-safety-backend", type: "module" }),
            "utf-8"
        );
        fs.writeFileSync(path.join(schemaDir, "index.ts"), schemaIndex("tasks"));

        env = cleanEnv(container.connectionString);
    }, 60_000);

    afterAll(async () => {
        if (dbClient) try { await dbClient.end(); } catch { /* ignore */ }
        if (container) await stopPgContainer(container.containerName);
    }, 30_000);

    /**
     * Run `rebase db push` NON-INTERACTIVELY (stdin ignored ⇒ not a TTY) so
     * the gate's non-interactive branch is exercised. `reject: false` lets us
     * assert on the exit code; `all: true` merges stdout+stderr for message
     * checks.
     */
    function runPush(extra: string[] = []) {
        const tsxBin = path.join(monorepoRoot, "node_modules", ".bin", "tsx");
        return execa(
            tsxBin,
            [cliScript, "db", "push", "--schema-dir", schemaDir, ...extra],
            { cwd: workDir, env, reject: false, stdin: "ignore", all: true }
        );
    }

    /** {@link runPush} against another connection string. */
    function runPushAt(databaseUrl: string, extra: string[] = []) {
        const tsxBin = path.join(monorepoRoot, "node_modules", ".bin", "tsx");
        return execa(
            tsxBin,
            [cliScript, "db", "push", "--schema-dir", schemaDir, ...extra],
            { cwd: workDir, env: cleanEnv(databaseUrl), reject: false, stdin: "ignore", all: true }
        );
    }

    /** Atlas scratch databases (`<db>_dev_diff`) left on the server. */
    async function scratchDatabases(): Promise<string[]> {
        const res = await dbClient.query(`SELECT datname FROM pg_database WHERE datname LIKE '%\\_dev\\_diff' ORDER BY datname`);
        return res.rows.map((row: { datname: string }) => row.datname);
    }

    /** What an earlier test's failed apply kept as its evidence, out of the way. */
    async function dropScratchDatabases(): Promise<void> {
        for (const name of await scratchDatabases()) await dbClient.query(`DROP DATABASE "${name}"`);
    }

    async function noteColumnExists(): Promise<boolean> {
        const res = await dbClient.query(
            `SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'tasks' AND column_name = 'note'`
        );
        return res.rows.length > 0;
    }

    it("refuses to drop a column non-interactively, then drops it with --allow-destructive", async () => {
        // ── 1. Push WITH the note column ─────────────────────────────────
        fs.writeFileSync(path.join(schemaDir, "tasks.ts"), tasksTableTs(true));
        const first = await runPush();
        expect(first.exitCode).toBe(0);
        expect(await noteColumnExists()).toBe(true);

        // ── 2. Remove the field and push non-interactively → MUST refuse ──
        fs.writeFileSync(path.join(schemaDir, "tasks.ts"), tasksTableTs(false));
        const refused = await runPush();

        expect(refused.exitCode).not.toBe(0); // aborted
        expect(refused.all ?? "").toMatch(/destructive/i);
        // The safety net's whole point: the column and its data survive.
        expect(await noteColumnExists()).toBe(true);
        // And the refusal cleans up after itself. It exited from inside the
        // command, past the drop, and a scratch database left once is never
        // dropped again: the next push takes it for one made by hand.
        expect(await scratchDatabases()).toEqual([]);

        // ── 2b. `--allow-destructive=false` keeps the gate shut ───────────
        // `arg` dropped the value and read it as the opt-in: written to keep
        // the gate shut, it opened it and the column went.
        const stillRefused = await runPush(["--allow-destructive=false"]);
        expect(stillRefused.exitCode, stillRefused.all).not.toBe(0);
        expect(stillRefused.all ?? "").toMatch(/destructive/i);
        expect(await noteColumnExists()).toBe(true);
        expect(await scratchDatabases()).toEqual([]);

        // ── 3. Opt in explicitly → the drop is applied ───────────────────
        const allowed = await runPush(["--allow-destructive"]);
        expect(allowed.exitCode).toBe(0);
        expect(await noteColumnExists()).toBe(false);
        // Atlas's report shows the statement it applies once: the plan it
        // prints before applying is the one the push already listed.
        expect(allowed.all?.match(/->\s+ALTER TABLE "public"\."tasks" DROP COLUMN "note"/g) ?? []).toHaveLength(1);
        expect(allowed.all).toMatch(/Applying approved migration/);
    }, 150_000);

    /**
     * The half of the gate that names no DROP. It once read every real Atlas
     * plan as safe: the `Planning migration statements (N in total):` heading
     * Atlas prints above the first statement was glued onto it, and the parse
     * that looks for `ALTER TABLE` found prose instead — so `numeric(5,2)` →
     * `numeric(4,1)` rounded 123.45 to 123.5 with no prompt, off a TTY. The
     * unit tests passed throughout, on a plan somebody typed. This one runs the
     * real binary against a real database.
     */
    it("refuses a narrowing type change non-interactively, and the value survives", async () => {
        for (const file of fs.readdirSync(schemaDir)) fs.rmSync(path.join(schemaDir, file));
        fs.writeFileSync(path.join(schemaDir, "index.ts"), schemaIndex("prices"));
        fs.writeFileSync(path.join(schemaDir, "prices.ts"),
            pricesTableTs({ precision: 5, scale: 2, nicknameMax: 40 }));
        const created = await runPush();
        expect(created.all ?? "").not.toMatch(/UNREADABLE PLAN/);
        expect(created.exitCode).toBe(0);
        await dbClient.query(`INSERT INTO prices (nickname, rating) VALUES ('first', 123.45)`);

        fs.writeFileSync(path.join(schemaDir, "prices.ts"),
            pricesTableTs({ precision: 4, scale: 1, nicknameMax: 40 }));

        // Named once, though Atlas prints every statement twice.
        const dry = await runPush(["--dry-run"]);
        expect(dry.exitCode).toBe(0);
        expect(dry.all ?? "").toMatch(/1 of those need confirming: 1 destroys data/);
        expect(dry.all ?? "").toMatch(/ALTER COLUMN TYPE \("rating" numeric\(5,2\) → numeric\(4,1\)\)/);

        const refused = await runPush();
        expect(refused.exitCode).not.toBe(0);
        expect(refused.all ?? "").toMatch(/This push includes 1 change\(s\) that need confirming: 1 destroys data/);
        expect(refused.all ?? "").not.toMatch(/UNREADABLE PLAN/);

        const row = await dbClient.query(`SELECT rating::text AS rating,
            (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
              WHERE attrelid = 'prices'::regclass AND attname = 'rating') AS type FROM prices`);
        expect(row.rows).toEqual([{ rating: "123.45", type: "numeric(5,2)" }]);
    }, 150_000);

    /**
     * The same blindness, on the path that moves the search column out of the
     * way: Postgres refuses to retype a column a generated column reads, and
     * `db push` drops and rebuilds Corabase's own search column around the apply —
     * but only if it sees the retype in the plan. It did not, and every push
     * after widening a searched `varchar` failed with no hint.
     */
    it("widens a column a search block reads, rebuilding the search column around it", async () => {
        fs.writeFileSync(path.join(schemaDir, "prices.ts"),
            pricesTableTs({ precision: 5, scale: 2, nicknameMax: 100 }));
        const pushed = await runPush();
        expect(pushed.all ?? "").not.toMatch(/cannot alter type of a column used by a generated column/);
        expect(pushed.exitCode).toBe(0);

        const columns = await dbClient.query(`SELECT attname, format_type(atttypid, atttypmod) AS type,
                attgenerated <> '' AS generated
            FROM pg_attribute WHERE attrelid = 'prices'::regclass AND attnum > 0 AND NOT attisdropped
            ORDER BY attname`);
        const byName = Object.fromEntries(columns.rows.map((r: { attname: string; type: string; generated: boolean }) => [r.attname, r]));
        expect(byName.nickname.type).toBe("character varying(100)");
        expect(Object.values(byName).some((c) => (c as { generated: boolean }).generated)).toBe(true);
    }, 150_000);

    /**
     * The push drops the search column before the apply. If the apply then
     * fails for some other reason, the column must come back: Atlas rolled its
     * transaction back, so the old definition still fits. The rebuild was
     * written, and never ran — the failure exited from inside the Atlas runner,
     * past the `catch` that held it — so search was left gone.
     */
    it("puts the search column back when the apply it made room for fails", async () => {
        await dbClient.query(`INSERT INTO prices (nickname, rating) VALUES ('no rating', NULL)`);
        fs.writeFileSync(path.join(schemaDir, "prices.ts"),
            pricesTableTs({ precision: 5, scale: 2, nicknameMax: 200, ratingRequired: true }));
        const failed = await runPush();
        expect(failed.exitCode).not.toBe(0);
        expect(failed.all ?? "").toMatch(/contains null values/);

        const columns = await dbClient.query(`SELECT attname, format_type(atttypid, atttypmod) AS type,
                attgenerated <> '' AS generated
            FROM pg_attribute WHERE attrelid = 'prices'::regclass AND attnum > 0 AND NOT attisdropped`);
        const rows = columns.rows as { attname: string; type: string; generated: boolean }[];
        expect(rows.find(r => r.attname === "nickname")?.type).toBe("character varying(100)");
        expect(rows.some(r => r.generated)).toBe(true);
    }, 150_000);

    /**
     * A primary key is a row's address. Moving `translations` from `(id)` to
     * `(id, locale)` makes Atlas plan `DROP CONSTRAINT "translations_pkey", ADD
     * PRIMARY KEY ("id", "locale")` — no DROP of data in sight — and push
     * applied it unasked, off a TTY, changing the id of every row.
     */
    /**
     * Postgres refuses `ALTER COLUMN … TYPE` on a column a policy reads, and
     * Atlas, which has no model of a policy, plans it anyway. The plan runs in
     * one transaction, so one widened `owner_id` rolled the whole push back:
     * "cannot alter type of a column used in a policy definition", on every
     * push after (reported from a Supabase migration, 2026-11-18). The push
     * now runs that ALTER itself, with the policies dropped and recreated
     * around it in one transaction, and the row-level security is the same
     * after as before.
     */
    it("widens a column a policy reads, keeping the policy", async () => {
        // The index is the table set: the earlier tables are left alone as unmanaged.
        for (const file of fs.readdirSync(schemaDir)) fs.rmSync(path.join(schemaDir, file));
        fs.writeFileSync(path.join(schemaDir, "notes.ts"), notesTableTs("varchar"));
        fs.writeFileSync(path.join(schemaDir, "index.ts"), schemaIndex("notes"));
        const first = await runPush();
        expect(first.exitCode, first.all).toBe(0);
        const policyBefore = await dbClient.query(
            `SELECT policyname, cmd, permissive, roles::text, qual, with_check FROM pg_policies WHERE tablename = 'notes' ORDER BY policyname`
        );
        expect(policyBefore.rows.length).toBeGreaterThan(0);

        fs.writeFileSync(path.join(schemaDir, "notes.ts"), notesTableTs("text"));
        const widened = await runPush();
        expect(widened.all ?? "").not.toMatch(/used in a policy definition/);
        expect(widened.exitCode, widened.all).toBe(0);

        const type = await dbClient.query(
            `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'notes'::regclass AND attname = 'owner_id'`
        );
        expect(type.rows[0].type).toBe("text");
        const policyAfter = await dbClient.query(
            `SELECT policyname, cmd, permissive, roles::text, qual, with_check FROM pg_policies WHERE tablename = 'notes' ORDER BY policyname`
        );
        // The same policies, with the same command, mode and roles. The
        // expressions may print differently: `(owner_id)::text = …` loses its
        // cast once the column is text.
        const shape = (rows: { policyname: string; cmd: string; permissive: string; roles: string }[]) =>
            rows.map(({ policyname, cmd, permissive, roles }) => ({ policyname, cmd, permissive, roles }));
        expect(shape(policyAfter.rows)).toEqual(shape(policyBefore.rows));
    }, 150_000);

    /**
     * The policies are dropped only inside the transaction that runs the
     * retype. When the retype fails, the policies are still there afterwards:
     * dropping them before Atlas and recreating them after would have left the
     * table without them.
     */
    it("keeps a policy when the retype it made room for fails", async () => {
        await dbClient.query(`INSERT INTO notes (owner_id, body) VALUES ('not-a-number', 'x')`);
        const before = await dbClient.query(`SELECT policyname FROM pg_policies WHERE tablename = 'notes' ORDER BY policyname`);
        fs.writeFileSync(path.join(schemaDir, "notes.ts"), notesTableTs("integer"));
        const failed = await runPush(["--allow-destructive"]);
        expect(failed.exitCode).not.toBe(0);
        const type = await dbClient.query(
            `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'notes'::regclass AND attname = 'owner_id'`
        );
        expect(type.rows[0].type).toBe("text");
        const after = await dbClient.query(`SELECT policyname FROM pg_policies WHERE tablename = 'notes' ORDER BY policyname`);
        expect(after.rows).toEqual(before.rows);
        fs.writeFileSync(path.join(schemaDir, "notes.ts"), notesTableTs("text"));
    }, 150_000);

    /**
     * A schema no declared table lives in — another application's, or a
     * Supabase database's `storage` / `extensions` — is left alone. Its tables
     * were excluded one by one but the schema was not, so Atlas planned
     * `DROP SCHEMA … CASCADE` for it beside the user's change: the gate refused
     * every non-interactive push, and `--allow-destructive` for a column the
     * user meant to drop took the other schema and its rows with it. An enum
     * only an excluded table uses was planned `DROP TYPE` the same way.
     */
    it("leaves a schema the project does not declare alone, and pushes past it", async () => {
        await dropScratchDatabases();
        for (const file of fs.readdirSync(schemaDir)) fs.rmSync(path.join(schemaDir, file));
        fs.writeFileSync(path.join(schemaDir, "index.ts"), schemaIndex("tasks"));
        fs.writeFileSync(path.join(schemaDir, "tasks.ts"), tasksTableTs(true));
        await dbClient.query(`
            CREATE SCHEMA legacy;
            CREATE TABLE legacy.payroll (id integer PRIMARY KEY, amount integer);
            INSERT INTO legacy.payroll VALUES (1, 100);
            CREATE SCHEMA other_app_empty;
            CREATE TYPE public.mood AS ENUM ('calm', 'busy');
            CREATE TABLE public.other_app (id integer PRIMARY KEY, mood public.mood);
        `);
        try {
            const pushed = await runPush();
            expect(pushed.exitCode, pushed.all).toBe(0);
            expect(pushed.all ?? "").not.toMatch(/DROP SCHEMA/);
            expect((await dbClient.query("SELECT amount FROM legacy.payroll")).rows).toEqual([{ amount: 100 }]);
            expect((await dbClient.query("SELECT 1 FROM pg_namespace WHERE nspname = 'other_app_empty'")).rows).toHaveLength(1);
            // Another application's enum in `public`, which only its own (excluded) table uses.
            expect(pushed.all ?? "").not.toMatch(/DROP TYPE/);

            // And a push confirmed for a real drop drops only that.
            fs.writeFileSync(path.join(schemaDir, "tasks.ts"), tasksTableTs(false));
            const allowed = await runPush(["--allow-destructive"]);
            expect(allowed.exitCode, allowed.all).toBe(0);
            expect(await noteColumnExists()).toBe(false);
            expect((await dbClient.query("SELECT amount FROM legacy.payroll")).rows).toEqual([{ amount: 100 }]);
        } finally {
            await dbClient.query(
                "DROP SCHEMA IF EXISTS legacy CASCADE; DROP SCHEMA IF EXISTS other_app_empty; " +
                "DROP TABLE IF EXISTS public.other_app; DROP TYPE IF EXISTS public.mood"
            );
        }
    }, 150_000);

    /**
     * A default that calls one of Corabase's own functions. Atlas builds the
     * desired state in an empty scratch database with no `rebase` schema, and
     * refuses both ways of giving it one (a scratch database that is not
     * empty, and CREATE FUNCTION on its free tier), so the push died inside
     * Atlas with "function rebase.uid() does not exist" (reported from a
     * Supabase migration, 2026-11-18). The push now stops before Atlas, names
     * the column and says what to write; `.onCreateUser()` then pushes.
     */
    it("refuses a default that calls rebase.uid() with the column and the remedy, and .onCreateUser() pushes", async () => {
        await dropScratchDatabases();
        for (const file of fs.readdirSync(schemaDir)) fs.rmSync(path.join(schemaDir, file));
        fs.writeFileSync(path.join(schemaDir, "index.ts"), schemaIndex("memos"));
        const memos = (author: string) => `import { col, defineTable, sql } from "@rebasepro/types";

export const memos = defineTable("memos", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        author: ${author},
        body: col.text()
    },
    rls: "admin-only"
});
`;
        fs.writeFileSync(path.join(schemaDir, "memos.ts"), memos("col.text().default(sql\`rebase.uid()\`)"));
        const refused = await runPush();
        expect(refused.exitCode).not.toBe(0);
        expect(refused.all ?? "").toMatch(/public\.memos\.author\s+DEFAULT rebase\.uid\(\)/);
        expect(refused.all ?? "").toMatch(/onCreateUser/);
        expect(refused.all ?? "").not.toMatch(/does not exist/);
        expect(await scratchDatabases()).toEqual([]);

        fs.writeFileSync(path.join(schemaDir, "memos.ts"), memos("col.text().onCreateUser()"));
        const pushed = await runPush();
        expect(pushed.exitCode, pushed.all).toBe(0);
    }, 150_000);

    /**
     * `backend/sql/*.sql` is applied by the push, in name order, recorded by
     * hash in `rebase.sql_files`, and run again only when it changes. Before
     * this, nothing applied it: a migrated project kept a note to run its
     * functions and triggers by hand after every push (2026-11-18).
     */
    it("applies backend/sql once, again when a file changes, and stops on a failing file with only it rolled back", async () => {
        await dropScratchDatabases();
        for (const file of fs.readdirSync(schemaDir)) fs.rmSync(path.join(schemaDir, file));
        fs.writeFileSync(path.join(schemaDir, "index.ts"), schemaIndex("memos"));
        fs.writeFileSync(path.join(schemaDir, "memos.ts"), `import { col, defineTable } from "@rebasepro/types";

export const memos = defineTable("memos", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        author: col.text(),
        body: col.text()
    },
    rls: "admin-only"
});
`);
        const sqlDir = path.join(workDir, "sql");
        fs.mkdirSync(sqlDir, { recursive: true });
        const fn = (suffix: string) => `CREATE OR REPLACE FUNCTION public.shout(t text) RETURNS text AS $$ SELECT upper(t) || '${suffix}' $$ LANGUAGE sql IMMUTABLE;\n`;
        fs.writeFileSync(path.join(sqlDir, "010-functions.sql"), fn("!"));
        fs.writeFileSync(path.join(sqlDir, "020-trigger.sql"), `CREATE OR REPLACE FUNCTION public.memos_shout() RETURNS trigger AS $$ BEGIN NEW.body := public.shout(NEW.body); RETURN NEW; END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS memos_shout ON public.memos;
CREATE TRIGGER memos_shout BEFORE INSERT ON public.memos FOR EACH ROW EXECUTE FUNCTION public.memos_shout();
`);
        const dry = await runPush(["--dry-run"]);
        expect(dry.exitCode, dry.all).toBe(0);
        expect(dry.all ?? "").toMatch(/Would apply 2 file\(s\) from backend\/sql/);

        const first = await runPush();
        expect(first.exitCode, first.all).toBe(0);
        expect(first.all ?? "").toMatch(/Applied 2 file\(s\) from backend\/sql/);
        await dbClient.query(`INSERT INTO memos (body) VALUES ('hi')`);
        expect((await dbClient.query(`SELECT body FROM memos`)).rows[0].body).toBe("HI!");
        const ledger = async () => (await dbClient.query(`SELECT name, hash FROM rebase.sql_files ORDER BY name`)).rows as { name: string; hash: string }[];
        const recorded = await ledger();
        expect(recorded.map((r) => r.name)).toEqual(["010-functions.sql", "020-trigger.sql"]);

        const again = await runPush();
        expect(again.exitCode, again.all).toBe(0);
        expect(again.all ?? "").not.toMatch(/from backend\/sql/);

        fs.writeFileSync(path.join(sqlDir, "010-functions.sql"), fn("?"));
        const changed = await runPush();
        expect(changed.all ?? "").toMatch(/010-functions\.sql \(changed\)/);
        expect((await ledger())[0].hash).not.toBe(recorded[0].hash);
        await dbClient.query(`INSERT INTO memos (body) VALUES ('yo')`);
        expect((await dbClient.query(`SELECT body FROM memos WHERE body LIKE 'YO%'`)).rows[0].body).toBe("YO?");

        fs.writeFileSync(path.join(sqlDir, "030-broken.sql"), "CREATE TABLE public.half_made (id int);\nSELECT no_such_function();\n");
        const failed = await runPush();
        expect(failed.exitCode).not.toBe(0);
        expect(failed.all ?? "").toMatch(/backend\/sql\/030-broken\.sql failed, and was rolled back/);
        expect((await dbClient.query(`SELECT to_regclass('public.half_made') AS t`)).rows[0].t).toBeNull();
        expect((await ledger()).map((r) => r.name)).toEqual(["010-functions.sql", "020-trigger.sql"]);
        fs.rmSync(sqlDir, { recursive: true, force: true });
    }, 200_000);

    it("refuses to re-key a table non-interactively, then re-keys it with --allow-destructive", async () => {
        const translationsTs = (localeIsKey: boolean) => `import { col, defineTable } from "@rebasepro/types";

export const translations = defineTable("translations", {
    columns: {
        id: col.integer().primaryKey(),
        locale: col.text().${localeIsKey ? "primaryKey()" : "notNull()"},
        title: col.text()
    },
    rls: "admin-only"
});
`;
        const primaryKey = async (): Promise<string[]> => {
            const res = await dbClient.query<{ cols: string[] }>(`
                SELECT array_agg(a.attname::text ORDER BY k.ord) AS cols
                  FROM pg_constraint c
                 CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
                 WHERE c.conrelid = 'public.translations'::regclass AND c.contype = 'p'`);
            return res.rows[0]?.cols ?? [];
        };

        // The index is the table set: the earlier tests' tables leave the
        // schema directory, and are left alone in the database as unmanaged.
        for (const file of fs.readdirSync(schemaDir)) fs.rmSync(path.join(schemaDir, file));
        fs.writeFileSync(path.join(schemaDir, "index.ts"), schemaIndex("translations"));
        fs.writeFileSync(path.join(schemaDir, "translations.ts"), translationsTs(false));
        const created = await runPush();
        expect(created.all ?? "").toMatch(/completed successfully/);
        expect(created.exitCode).toBe(0);
        await dbClient.query(`INSERT INTO translations (id, locale, title) VALUES (1, 'en', 'Hello'), (2, 'en', 'Bye')`);
        expect(await primaryKey()).toEqual(["id"]);

        fs.writeFileSync(path.join(schemaDir, "translations.ts"), translationsTs(true));
        const refused = await runPush();
        expect(refused.exitCode).not.toBe(0);
        expect(refused.all ?? "").toMatch(/This push includes 1 change\(s\) that need confirming: 1 destroys data/);
        expect(refused.all ?? "").toMatch(
            /PRIMARY KEY CHANGE \("public"\."translations" is re-keyed on \("id", "locale"\): every row's id changes/
        );
        expect(await primaryKey()).toEqual(["id"]);

        const allowed = await runPush(["--allow-destructive"]);
        expect(allowed.exitCode).toBe(0);
        expect(await primaryKey()).toEqual(["id", "locale"]);
        const rows = await dbClient.query(`SELECT id, locale, title FROM translations ORDER BY id`);
        expect(rows.rows).toEqual([
            { id: 1, locale: "en", title: "Hello" },
            { id: 2, locale: "en", title: "Bye" }
        ]);
    }, 150_000);

    /**
     * Atlas speaks to Postgres through lib/pq, whose default `sslmode` is
     * `require`; node-postgres, which the app and the CLI's own steps use,
     * asks for no SSL. So a hand-written URL with no `sslmode` passed the
     * CLI's connection check, then Atlas failed on `querying system
     * variables: pq: SSL is not enabled on the server` — and the scratch
     * database made for it stayed behind, kept as "evidence" of a run that
     * planned nothing.
     */
    it("drops the scratch database when Atlas fails before planning", async () => {
        // Not loopback, so the URL is handed to Atlas as written.
        const address = Object.values(os.networkInterfaces()).flat()
            .find(net => net !== undefined && !net.internal && net.family === "IPv4")?.address;
        if (!address) throw new Error("This test needs a non-loopback IPv4 address to reach the container by.");
        const url = container.connectionString.replace("localhost", address).replace("?sslmode=disable", "");
        await dropScratchDatabases();
        for (const file of fs.readdirSync(schemaDir)) fs.rmSync(path.join(schemaDir, file));
        fs.writeFileSync(path.join(schemaDir, "index.ts"), schemaIndex("tasks"));
        fs.writeFileSync(path.join(schemaDir, "tasks.ts"), tasksTableTs(true));

        const failed = await runPushAt(url, ["--dry-run"]);
        expect(failed.exitCode, failed.all).toBe(1);
        expect(failed.all).toMatch(/SSL is not enabled on the server/);
        expect(await scratchDatabases()).toEqual([]);
    }, 150_000);

    // The same URL on this machine is the common case — a `.env` written by
    // hand, or by an older `init` — and Atlas is given the app's default.
    it("connects Atlas without SSL to a database on this machine whose URL names no sslmode", async () => {
        const url = container.connectionString.replace("?sslmode=disable", "");
        await dropScratchDatabases();
        for (const file of fs.readdirSync(schemaDir)) fs.rmSync(path.join(schemaDir, file));
        fs.writeFileSync(path.join(schemaDir, "index.ts"), schemaIndex("tasks"));
        fs.writeFileSync(path.join(schemaDir, "tasks.ts"), tasksTableTs(true));

        const planned = await runPushAt(url, ["--dry-run"]);
        expect(planned.exitCode, planned.all).toBe(0);
        expect(planned.all).not.toMatch(/SSL is not enabled/);
        expect(await scratchDatabases()).toEqual([]);
    }, 150_000);
});
