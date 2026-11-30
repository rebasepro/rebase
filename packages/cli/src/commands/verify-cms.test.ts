/**
 * `cora verify`, step "CMS customizations": `frontend/src/cms` held to the
 * tables it customizes, read without running the modules.
 *
 * The customization files are written as a project writes them — importing
 * `@corabase/cms`, React components and the table's type — which a temporary
 * directory cannot resolve. That is the point: the step must answer without
 * importing any of it.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { col, defineTable, rel, type AnyTableDef } from "@corabase/types";
import { compileTables } from "@corabase/common";

import { runVerify, type VerifyReport } from "./verify";
import { checkCmsCustomizations, type CmsFinding } from "./verify-cms";
import { TYPES_SOURCE, scaffoldProject, workspaceModuleAliases, writeTableModules } from "../../test/helpers/project";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, "..", "..");
const REPO = path.resolve(PACKAGE_ROOT, "..", "..");
const ALIASES = workspaceModuleAliases();

let root: string;

const RLS = [{ operation: "select", access: "public" }, { operations: ["insert", "update", "delete"], roles: ["admin"] }] as const;

const authors = defineTable("authors", {
    columns: { id: col.uuid().primaryKey().defaultRandom(), name: col.text() },
    rls: RLS
});

const posts = defineTable("posts", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        title: col.text().notNull(),
        slug: col.text().notNull(),
        status: col.text().notNull().default("draft"),
        reviewer: col.text(),
        createdAt: col.timestamp({ withTimezone: true }).onCreateNow(),
        publishDate: col.timestamp({ withTimezone: true })
    },
    relations: { author: rel.belongsTo(() => authors, { notNull: true }) },
    rls: RLS
});

beforeEach(() => {
    root = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-verify-cms-"));
    scaffoldProject({ root, backendDependencies: false });
    // The builders by absolute path: the schema loads with no package resolution.
    writeTableModules(path.join(root, "backend", "schema"), [authors, posts], undefined, TYPES_SOURCE);
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

function cms(file: string, source: string): void {
    const full = path.join(root, "frontend", "src", "cms", file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, source);
}

/** A customization module as a project writes it. */
function customization(slug: string, body: string, name = "postsCms"): string {
    return [
        "import { customizeTable } from \"@corabase/cms\";",
        "import type { posts } from \"../../../backend/schema/posts\";",
        "import { MarkdownField } from \"../components/MarkdownField\";",
        "",
        `export const ${name} = customizeTable<typeof posts>(${JSON.stringify(slug)}, {`,
        body,
        "});",
        ""
    ].join("\n");
}

function verify(): Promise<VerifyReport> {
    return runVerify({ projectRoot: root, schemaDir: path.join(root, "backend", "schema"), backendDir: null, live: false, moduleAliases: ALIASES });
}

const cmsFindings = (report: VerifyReport) => report.findings.filter(f => f.step === "cms");
const cmsStep = (report: VerifyReport) => report.steps.find(s => s.id === "cms");

/** The step alone, against the tables compiled in memory. */
async function check(tables: readonly AnyTableDef[] = [authors, posts]): Promise<CmsFinding[]> {
    return (await checkCmsCustomizations(root, compileTables(tables))).findings;
}

describe("cora verify: CMS customizations", () => {
    it("skips a headless project (no frontend/src/cms) without a finding", async () => {
        const report = await verify();
        expect(report.findings).toEqual([]);
        expect(cmsStep(report)).toMatchObject({ status: "skipped", detail: "no frontend/src/cms" });
    // The first run imports the server's schema loader cold.
    }, 60_000);

    it("passes customizations that name real tables, columns and relations, without importing them", async () => {
        cms("posts.tsx", customization("posts", [
            "    icon: \"FileText\",",
            "    fields: {",
            "        title: { multiline: true },",
            "        status: { enumLabels: { draft: \"Draft\" } },",
            "        author: { previewAsTag: true },",
            "        createdAt: { readOnly: true },",
            "        \"publishDate\": { hiddenInForm: true },",
            "        slug: { Field: MarkdownField }",
            "    }"
        ].join("\n")));
        cms("lib/display.ts", "export const notACustomization = 1;\n");
        const report = await verify();
        expect(cmsFindings(report)).toEqual([]);
        expect(cmsStep(report)).toMatchObject({ status: "passed" });
        expect(cmsStep(report)?.detail).toContain("1 customization in frontend/src/cms");
    }, 60_000);

    it("reports a customization for a slug no table declares, with its file, line and a guess", async () => {
        cms("posts.tsx", customization("post", "    icon: \"FileText\""));
        const found = await check();
        expect(found.some(f => f.severity === "error")).toBe(true);
        expect(found).toEqual([expect.objectContaining({
            check: "cms-unknown-table",
            severity: "error",
            table: "post",
            file: path.join("frontend", "src", "cms", "posts.tsx"),
            line: 5,
            path: "customizeTable(\"post\")"
        })]);
        expect(found[0].fix).toContain("\"posts\"");
    });

    it("reports a fields key that is neither a column nor a relation, and names the key when the SQL name was used", async () => {
        cms("posts.tsx", customization("posts", [
            "    fields: {",
            "        titel: { multiline: true },",
            "        publish_date: { name: \"Published\" },",
            "        tags: { previewAsTag: true }",
            "    }"
        ].join("\n")));
        const found = await check();
        expect(found.map(f => [f.check, f.path, f.line])).toEqual([
            ["cms-unknown-field", "customizeTable(\"posts\").fields.titel", 7],
            ["cms-unknown-field", "customizeTable(\"posts\").fields.publish_date", 8],
            ["cms-unknown-field", "customizeTable(\"posts\").fields.tags", 9]
        ]);
        expect(found[0].fix).toContain("`title`");
        expect(found[1].message).toContain("SQL name of the column whose key is `publishDate`");
        expect(found.every(f => f.severity === "error")).toBe(true);
    });

    it("reports a required column kept off the form that nothing fills, and its relation's foreign key", async () => {
        cms("posts.tsx", customization("posts", [
            "    fields: {",
            "        slug: { hiddenInForm: true },",
            "        title: { readOnly: true, filledByServer: true },",
            "        author: { disabled: { disabledMessage: \"Set by the import\" } },",
            "        status: { hiddenInForm: true },",
            "        reviewer: { hiddenInForm: true },",
            "        createdAt: { hiddenInForm: true }",
            "    }"
        ].join("\n")));
        const found = await check();
        expect(found.map(f => [f.check, f.severity, f.path])).toEqual([
            ["cms-hidden-required", "error", "customizeTable(\"posts\").fields.slug"],
            ["cms-hidden-required", "error", "customizeTable(\"posts\").fields.author"]
        ]);
        expect(found[0].message).toContain("`hiddenInForm`");
        expect(found[0].message).toContain("creating a \"posts\" record from the panel always fails");
        expect(found[1].message).toContain("its foreign key `author_id`");
    });

    it("does not judge a field whose options it cannot read", async () => {
        cms("posts.tsx", [
            "import { customizeTable } from \"@corabase/cms\";",
            "import { hiddenField } from \"./lib/fields\";",
            "export const postsCms = customizeTable(\"posts\", {",
            "    fields: { slug: hiddenField, title: { ...hiddenField } }",
            "});",
            ""
        ].join("\n"));
        const found = await check();
        expect(found).toEqual([]);
    });

    it("warns, rather than fails, when a beforeSave hook may fill the column", async () => {
        const hooked = defineTable("posts", {
            columns: { id: col.uuid().primaryKey().defaultRandom(), slug: col.text().notNull() },
            rls: "admin-only",
            hooks: { beforeSave: ({ values }) => ({ ...values, slug: "x" }) }
        });
        cms("posts.tsx", customization("posts", "    fields: { slug: { hiddenInForm: true } }"));
        const found = await check([hooked]);
        expect(found.map(f => [f.check, f.severity])).toEqual([["cms-hidden-required", "warning"]]);
        expect(found.every(f => f.severity === "warning")).toBe(true);
        expect(found[0].fix).toContain(".serverDefault()");
    });

    it("judges a column marked .serverDefault() filled", async () => {
        const hooked = defineTable("posts", {
            columns: { id: col.uuid().primaryKey().defaultRandom(), slug: col.text().notNull().serverDefault() },
            rls: "admin-only",
            hooks: { beforeSave: ({ values }) => ({ ...values, slug: "x" }) }
        });
        cms("posts.tsx", customization("posts", "    fields: { slug: { hiddenInForm: true } }"));
        expect(await check([hooked])).toEqual([]);
    });

    it("reports a second customization of one table, naming the first", async () => {
        cms("posts.tsx", customization("posts", "    icon: \"FileText\""));
        cms("posts-extra.tsx", customization("posts", "    group: \"Content\"", "morePostsCms"));
        const found = await check();
        expect(found.map(f => [f.check, f.file])).toEqual([
            ["cms-duplicate-customization", path.join("frontend", "src", "cms", "posts.tsx")]
        ]);
        expect(found[0].message).toContain(`${path.join("frontend", "src", "cms", "posts-extra.tsx")}:5`);
    });

    it("follows an aliased import, a namespace import and same-file consts", async () => {
        cms("a.tsx", [
            "import { customizeTable as customize } from \"@corabase/cms\";",
            "const SLUG = \"posts\";",
            "const FIELDS = { titel: {} };",
            "export const a = customize(SLUG, { fields: FIELDS });",
            ""
        ].join("\n"));
        cms("b.tsx", [
            "import * as cms from \"@corabase/cms\";",
            "export const b = cms.customizeTable(\"autors\", {});",
            ""
        ].join("\n"));
        const found = await check();
        expect(found.map(f => [f.check, f.table])).toEqual([
            ["cms-unknown-field", "posts"],
            ["cms-unknown-table", "autors"]
        ]);
    });

    it("says what it could not read, as a warning", async () => {
        cms("posts.tsx", [
            "import { customizeTable } from \"@corabase/cms\";",
            "import { slugOf, shared } from \"./lib/shared\";",
            "export const a = customizeTable(slugOf(\"posts\"), {});",
            "export const b = customizeTable(\"authors\", { ...shared });",
            ""
        ].join("\n"));
        const found = await check();
        expect(found.map(f => [f.check, f.severity, f.line])).toEqual([
            ["cms-not-static", "warning", 3],
            ["cms-not-static", "warning", 4]
        ]);
        expect(found.every(f => f.severity === "warning")).toBe(true);
        expect(found[1].message).toContain("`...shared`");
    });

    it("leaves a file that does not import customizeTable from @corabase/cms alone", async () => {
        cms("other.tsx", "function customizeTable(a: string, b: object) { return [a, b]; }\nexport const x = customizeTable(\"nope\", {});\n");
        const found = await check();
        expect(found).toEqual([]);
    });

    describe("ui-config.json", () => {
        const app = (mount: string, alias = "CorabaseCMS") => [
            `import { ${alias === "CorabaseCMS" ? "CorabaseCMS" : `CorabaseCMS as ${alias}`} } from "@corabase/cms";`,
            "import { tableCustomizations } from \"./cms\";",
            "export function App() {",
            `    return ${mount};`,
            "}",
            ""
        ].join("\n");
        const writeApp = (source: string) => fs.writeFileSync(path.join(root, "frontend", "src", "App.tsx"), source);

        beforeEach(() => {
            cms("ui-config.json", "{\n  \"tables\": {}\n}\n");
        });

        it("warns when it exists and the only <CorabaseCMS> does not pass uiConfig", async () => {
            writeApp(app("<CorabaseCMS tableCustomizations={tableCustomizations} />"));
            const found = await check();
            expect(found.map(f => [f.check, f.severity, f.file, f.line])).toEqual([
                ["cms-ui-config-not-mounted", "warning", path.join("frontend", "src", "App.tsx"), 4]
            ]);
            expect(found[0].fix).toContain("uiConfig={uiConfig}");
        });

        it("follows an aliased import of CorabaseCMS", async () => {
            writeApp(app("<Cms tableCustomizations={tableCustomizations}></Cms>", "Cms"));
            expect((await check()).map(f => f.check)).toEqual(["cms-ui-config-not-mounted"]);
        });

        it.each([
            ["passes uiConfig", "<CorabaseCMS tableCustomizations={tableCustomizations} uiConfig={uiConfig} />"],
            ["spreads props into the mount", "<CorabaseCMS {...props} />"],
            ["mounts it through a wrapper (undecided)", "<Panel />"]
        ])("is quiet when the frontend %s", async (_what, mount) => {
            writeApp(app(mount));
            expect(await check()).toEqual([]);
        });

        it("is quiet when there is no ui-config.json", async () => {
            fs.rmSync(path.join(root, "frontend", "src", "cms", "ui-config.json"));
            writeApp(app("<CorabaseCMS tableCustomizations={tableCustomizations} />"));
            expect(await check()).toEqual([]);
        });
    });

    it("reads the CMS of a static app corabase.json declares", async () => {
        fs.writeFileSync(path.join(root, "corabase.json"), JSON.stringify({
            corabase: "^1",
            apps: {
                backend: { type: "backend", runtime: "managed" },
                admin: { type: "static", root: "admin", output: "admin/dist" }
            }
        }));
        const file = path.join(root, "admin", "src", "cms", "posts.tsx");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, customization("pots", ""));
        const found = await check();
        expect(found.map(f => [f.check, f.file])).toEqual([["cms-unknown-table", path.join("admin", "src", "cms", "posts.tsx")]]);
    });
});

describe("cms-backend-guard-missing", () => {
    function viteConfig(text: string): void {
        fs.mkdirSync(path.join(root, "frontend"), { recursive: true });
        fs.writeFileSync(path.join(root, "frontend", "vite.config.ts"), text);
    }

    it("reports a frontend whose Vite config does not use corabaseBackendGuard(), with no src/cms at all", async () => {
        viteConfig("import react from \"@vitejs/plugin-react\";\nexport default {\n    plugins: [react()]\n};");
        const found = await check();
        expect(found.map(f => [f.check, f.severity, f.file, f.line])).toEqual([["cms-backend-guard-missing", "error", path.join("frontend", "vite.config.ts"), 3]]);
        expect(found[0].fix).toContain("import { corabaseBackendGuard } from \"@corabase/app/vitePlugin\"");
    });

    it("is quiet for a guarded config, and for one that imports a local module that may add it", async () => {
        viteConfig("import { corabaseBackendGuard } from \"@corabase/app/vitePlugin\";\nexport default { plugins: [corabaseBackendGuard()] };");
        expect(await check()).toEqual([]);
        viteConfig("import { shared } from \"./vite.shared\";\nexport default shared();");
        expect(await check()).toEqual([]);
    });

    it("reaches `cora verify`'s findings when the project has no src/cms", async () => {
        viteConfig("export default { plugins: [] };");
        const report = await runVerify({ projectRoot: root, schemaDir: path.join(root, "backend", "schema"), backendDir: null, live: false, moduleAliases: ALIASES });
        expect(report.findings.filter(f => f.step === "cms").map(f => f.check)).toEqual(["cms-backend-guard-missing"]);
    }, 60_000);
});

describe("the demo app", () => {
    it("passes the CMS customization step clean", async () => {
        const app = path.join(REPO, "app");
        const report = await runVerify({ projectRoot: app, schemaDir: path.join(app, "backend", "schema"), backendDir: null, live: false, moduleAliases: ALIASES });
        expect(report.findings.filter(f => f.step === "schema" || f.step === "cms")).toEqual([]);
        expect(report.steps.find(s => s.id === "cms")?.status).toBe("passed");
    }, 60_000);
});
