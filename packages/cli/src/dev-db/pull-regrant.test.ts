/**
 * `cora db pull` gives the restored copy back the grants `pg_dump` stripped,
 * through the grant tier boot runs — and, like boot and `cora db push`, with
 * the project's declared tables, so a table named like one of Corabase's own
 * (`public.jobs`, served with `rls: "unmanaged"`) is granted, not withheld.
 * When the declared tables cannot be read (or there are none yet: a pull
 * before `schema introspect`), nothing outside `corabase` is taken back.
 *
 * Real Postgres semantics on PGlite; the schema is read by the CLI's own loader.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { col, defineTable } from "@corabase/types";
import { scaffoldProject, workspaceModuleAliases } from "../../test/helpers/project";
import { declaredTablesFor, regrantRequestRoles } from "./pull";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ALIASES = workspaceModuleAliases();

const jobs = defineTable("jobs", {
    columns: { id: col.uuid().primaryKey().defaultRandom(), title: col.text().notNull() },
    rls: "unmanaged"
});

describe("the pull's re-grant", () => {
    let root: string;
    let pg: PGlite;
    const run = async (text: string) => (await pg.query<Record<string, unknown>>(text)).rows;
    const canSelect = async (qualified: string): Promise<boolean> =>
        (await pg.query<{ ok: boolean }>(`SELECT has_table_privilege('cora_user', '${qualified}', 'SELECT') AS ok`)).rows[0].ok;
    const settings = { roles: ["cora_user"], provisionRole: "auto", grants: "schema" } as const;

    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-pull-regrant-"));
        pg = new PGlite();
        await pg.waitReady;
        // What a restore leaves: the tables, RLS off on the unmanaged one, no grants.
        await pg.exec(`
            CREATE ROLE cora_user NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
            CREATE SCHEMA cora; CREATE SCHEMA IF NOT EXISTS corabase;
            CREATE TABLE public.jobs (id uuid PRIMARY KEY, title text NOT NULL);
            CREATE TABLE corabase.jobs (id serial PRIMARY KEY, payload jsonb);
        `);
    });

    afterEach(async () => {
        await pg.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("reads the project's declared tables", async () => {
        scaffoldProject({ root, backendDependencies: false, tables: [jobs] });
        expect(await declaredTablesFor(root, ALIASES)).toEqual([{ schema: "public", table: "jobs" }]);
    });

    it("grants a declared table named like a Corabase table, and still withholds Corabase's", async () => {
        scaffoldProject({ root, backendDependencies: false, tables: [jobs] });
        await regrantRequestRoles(run, ["public", "corabase", "cora"], settings, await declaredTablesFor(root, ALIASES));
        expect(await canSelect("public.jobs")).toBe(true);
        expect(await canSelect("corabase.jobs")).toBe(false);
    });

    it("takes nothing back outside corabase when the project declares no tables yet", async () => {
        scaffoldProject({ root, backendDependencies: false, tables: [] });
        const declared = await declaredTablesFor(root, ALIASES);
        expect(declared).toBeUndefined();
        await pg.exec("GRANT SELECT ON public.jobs, corabase.jobs TO cora_user");
        await regrantRequestRoles(run, ["public", "corabase", "cora"], settings, declared);
        expect(await canSelect("public.jobs")).toBe(true);
        expect(await canSelect("corabase.jobs")).toBe(false);
    });

    it("reads an unloadable schema as unknown, not as no tables", async () => {
        scaffoldProject({ root, backendDependencies: false, tables: [jobs] });
        fs.writeFileSync(path.join(root, "backend", "schema", "index.ts"), "export { nope } from \"./missing\";\n");
        expect(await declaredTablesFor(root, ALIASES)).toBeUndefined();
    });
});
