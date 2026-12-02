/**
 * The same tables give a backend the same rules, whichever way they reach it.
 *
 * `backend/schema/index.ts` may export `defaultRls` — the rules every
 * `rls: "inherit"` table takes. Under the collection model the directory
 * loader applied the directory's defaults and nothing else did, so a backend
 * built from the exported array (`createCorabaseBackend({ collections })`) saw
 * those collections with no rules, provisioned them locked, and dropped their
 * generated policies from the database for every server sharing it.
 *
 * Now the compiler resolves `"inherit"`, for every door: a backend given the
 * definitions and `defaultRls` as values provisions exactly what one pointed
 * at the directory provisions — and a table that inherits without a
 * `defaultRls` refuses the boot instead of being locked in silence.
 */
import { afterAll, afterEach, describe, expect, it } from "@jest/globals";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BackendBootstrapper, CompiledTable, DataDriver, InitializedDriver } from "@corabase/types";
import { createCorabaseBackend, loadBackendSchema, type CorabaseBackend } from "../src/index";
import { _resetCorabaseMock } from "../src/singleton";
import { inertRealtimeProvider } from "./helpers/server-a-g3-realtime";

const DEFAULT_RLS = [
    { operation: "select", access: "authenticated" },
    { operations: ["insert", "update", "delete"], roles: ["admin"] }
];

const roots: string[] = [];
afterAll(() => {
    while (roots.length) rmSync(roots.pop() ?? "", { recursive: true, force: true });
});

/** A fresh `backend/schema`: two inheriting tables, one with its own rules. */
function schemaDir(): string {
    const root = mkdtempSync(path.join(tmpdir(), "corabase-default-rls-"));
    roots.push(root);
    const dir = path.join(root, "backend", "schema");
    mkdirSync(dir, { recursive: true });
    const table = (name: string, rls: string) => `
import { defineTable, col } from "@corabase/types";
export const ${name} = defineTable("${name}", {
    columns: { id: col.uuid().primaryKey().defaultRandom(), title: col.text() },
    rls: ${rls}
});
`;
    writeFileSync(path.join(dir, "authors.ts"), table("authors", `"inherit"`));
    writeFileSync(path.join(dir, "tags.ts"), table("tags", `"inherit"`));
    writeFileSync(path.join(dir, "posts.ts"), table("posts", `[{ operation: "select", access: "public", condition: { title: "x" } }]`));
    writeFileSync(path.join(dir, "index.ts"), `
export { authors } from "./authors";
export { tags } from "./tags";
export { posts } from "./posts";
export const defaultRls = ${JSON.stringify(DEFAULT_RLS)};
`);
    return dir;
}

/** Each table's rules, by slug, as plain data. */
const rulesBySlug = (tables: readonly CompiledTable[]): Record<string, unknown> =>
    Object.fromEntries(tables.map(t => [t.descriptor.slug, JSON.parse(JSON.stringify(t.descriptor.rls.rules))]));

/** A driver with no rows, whose RLS scoping hands back another like it. */
interface EmptyDriver extends DataDriver {
    countCollection: () => Promise<number>;
}

function driver(): EmptyDriver & { withAuth: () => Promise<EmptyDriver> } {
    const scoped = (): EmptyDriver => ({
        fetchCollection: async () => [],
        fetchOne: async () => undefined,
        save: async () => ({}),
        delete: async () => undefined,
        checkUniqueField: async () => true,
        countCollection: async () => 0
    });
    return { ...scoped(), withAuth: async () => scoped() };
}

/** A bootstrapper that records the tables it is asked to provision policies for. */
function recordingBootstrapper(provisioned: (readonly CompiledTable[])[]): BackendBootstrapper {
    return {
        type: "postgres",
        isDefault: true,
        async initializeDriver(): Promise<InitializedDriver> {
            return { driver: driver(), tables: undefined, internals: {}, realtimeProvider: inertRealtimeProvider() };
        },
        async ensureTableSchema() {
            return { applied: 0 };
        },
        async ensureTablePolicies(tables: readonly CompiledTable[]) {
            provisioned.push(tables);
            return { applied: 0 };
        }
    };
}

const built: CorabaseBackend[] = [];
afterEach(async () => {
    while (built.length) await built.pop()?.shutdown(0);
    _resetCorabaseMock();
});

async function provisionedRules(source: Partial<Parameters<typeof createCorabaseBackend>[0]>): Promise<Record<string, unknown>> {
    const provisioned: (readonly CompiledTable[])[] = [];
    const backend = await createCorabaseBackend({
        ...source,
        bootstrappers: [recordingBootstrapper(provisioned)],
        cronPersistence: false,
        provision: true
    });
    built.push(backend);
    expect(provisioned).toHaveLength(1);
    return rulesBySlug(provisioned[0]);
}

describe("a backend provisioning tables that inherit defaultRls", () => {
    it("provisions the same rules from the definitions as values as from the directory", async () => {
        const dir = schemaDir();
        const loaded = await loadBackendSchema(dir);
        const fromValues = await provisionedRules({ tables: loaded.defs, defaultRls: loaded.defaultRls });
        const fromDirectory = await provisionedRules({ schemaDir: dir });

        expect(fromValues).toEqual(fromDirectory);
        expect(fromValues.authors).toEqual(DEFAULT_RLS);
        expect(fromValues.tags).toEqual(DEFAULT_RLS);
        // Its own rules, untouched.
        expect(fromValues.posts).not.toEqual(DEFAULT_RLS);
    });

    it("refuses the boot when the tables inherit and no defaultRls is given", async () => {
        const loaded = await loadBackendSchema(schemaDir());

        await expect(provisionedRules({ tables: loaded.defs })).rejects.toThrow(/defaultRls/);
    });
});
